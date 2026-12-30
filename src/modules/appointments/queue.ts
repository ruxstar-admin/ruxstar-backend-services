import type { FastifyInstance, FastifyRequest } from "fastify";
import type { FastifyPluginAsyncTypebox } from "@fastify/type-provider-typebox";
import { MongoServerError, ObjectId, type WithId } from "mongodb";
import { Errors } from "../../contracts/common.js";
import { requireAuth, signedInIfPossible } from "../../platform/auth.js";
import { requireDatabase } from "../../platform/context.js";
import { stamp, type ApptModule, type ApptPlaceDoc, type ApptQueueDoc, type ApptQueueRules, type ApptStaffDoc, type ApptTokenDoc, type Database, type TeamPermission } from "../../platform/db.js";
import { ok, page } from "../../platform/envelope.js";
import { AppError } from "../../platform/errors.js";
import { idempotent } from "../../platform/idempotency.js";
import { dayOf } from "../coaching/rules.js";
import { notifyAppointment } from "../notifications/notify.js";
import { IdParams } from "./contracts.js";
import { permissionOf, placeLink } from "./orders.js";
import {
  DeskQueue,
  DeskTokenOne,
  MyTokenList,
  MyTokenOne,
  NextBody,
  PauseBody,
  Queue,
  QueueRules,
  TakeBody,
  TokenActionBody,
  WalkInBody,
  type MyToken,
} from "./queue-contracts.js";
import { WORDS } from "./rules.js";
import { minuteOf, windowOf } from "./times.js";

const security: Record<string, string[]>[] = [{ bearer: [] }, { cookie: [] }];
export const DEFAULT_QUEUE: ApptQueueRules = { online: false, perDay: 30, minutes: 10 };

type Token = WithId<ApptTokenDoc>;
/** Urgent ones first, then by number. */
const inOrder = (a: Pick<ApptTokenDoc, "urgent" | "number">, b: Pick<ApptTokenDoc, "urgent" | "number">) =>
  Number(b.urgent) - Number(a.urgent) || a.number - b.number;

const waitingOf = (tokens: Token[], staffId: ObjectId) => tokens.filter((t) => t.staffId.equals(staffId) && t.status === "waiting").sort(inOrder);
const calledOf = (tokens: Token[], staffId: ObjectId) => tokens.find((t) => t.staffId.equals(staffId) && t.status === "called") ?? null;

async function dayQueues(db: Database, placeId: ObjectId, day: string) {
  const [staff, queues, tokens] = await Promise.all([
    db.apptStaff.find({ placeId, status: "live" }).sort({ order: 1, _id: 1 }).toArray(),
    db.apptQueues.find({ placeId, day }).toArray(),
    db.apptTokens.find({ placeId, day }).sort({ number: 1 }).toArray(),
  ]);
  return { staff, queues, tokens };
}

function headOf(person: WithId<ApptStaffDoc>, queues: ApptQueueDoc[], tokens: Token[], rules: ApptQueueRules) {
  const waiting = waitingOf(tokens, person._id).length;
  const current = calledOf(tokens, person._id);
  return {
    staff: { id: person._id.toHexString(), name: person.name, title: person.title },
    current: current?.number ?? null,
    waiting,
    waitMinutes: (waiting + (current ? 1 : 0)) * rules.minutes,
    paused: queues.find((q) => q.staffId.equals(person._id))?.paused ?? null,
  };
}

/** Why nobody can take a token online with this person now, or null. */
function whyNoToken(place: ApptPlaceDoc, person: ApptStaffDoc, queue: ApptQueueDoc | undefined, now: Date): string | null {
  const rules = place.queue ?? DEFAULT_QUEUE;
  if (!rules.online) return "Tokens are given at the desk.";
  const day = dayOf(now);
  const window = windowOf(place.hours, person.hours, day);
  if (!window) return `${person.name} isn't in today.`;
  if (minuteOf(day, now) >= window.close) return "Closed for today.";
  if ((queue?.online ?? 0) >= rules.perDay) return "Today's online tokens are finished. Ask at the desk.";
  return null;
}

/**
 * Gives the next number in someone's queue and saves the token with it, together. The count is one update, so two people can't
 * get the same number and online tokens never pass the day's limit.
 */
async function issue(
  db: Database,
  place: WithId<ApptPlaceDoc>,
  staffId: ObjectId,
  who: Pick<ApptTokenDoc, "customerId" | "name" | "phone" | "urgent">,
  now: Date,
): Promise<Token> {
  const day = dayOf(now);
  const online = who.customerId !== null;
  const rules = place.queue ?? DEFAULT_QUEUE;
  await db.apptQueues
    .updateOne(
      { staffId, day },
      { $setOnInsert: { _id: new ObjectId(), placeId: place._id, issued: 0, online: 0, paused: null, createdAt: now } },
      { upsert: true },
    )
    .catch((err: unknown) => {
      if (!(err instanceof MongoServerError && err.code === 11000)) throw err;
    });
  try {
    return await db.transaction(async (session) => {
      const queue = await db.apptQueues.findOneAndUpdate(
        { staffId, day, ...(online ? { online: { $lt: rules.perDay } } : {}) },
        { $inc: { issued: 1, ...(online ? { online: 1 } : {}) } },
        { session, returnDocument: "after" },
      );
      if (!queue) throw new AppError("CONFLICT", "Today's online tokens are finished. Ask at the desk.");
      const token: Token = {
        _id: new ObjectId(),
        module: place.module,
        placeId: place._id,
        staffId,
        businessId: place.businessId,
        vendorId: place.vendorId,
        day,
        number: queue.issued,
        ...who,
        status: "waiting",
        open: true,
        calledAt: null,
        nearTold: false,
        ...stamp(now),
      };
      await db.apptTokens.insertOne(token, { session });
      return token;
    });
  } catch (err) {
    if (err instanceof MongoServerError && err.code === 11000) throw new AppError("CONFLICT", "You already have a token in this queue.");
    throw err;
  }
}

/** Tells the person whose turn it is, and the next two that theirs is near. Each is told once for each. */
async function tellTurns(app: FastifyInstance, db: Database, place: WithId<ApptPlaceDoc>, staffId: ObjectId, called: Token | null, day: string) {
  const busy = called !== null || (await db.apptTokens.countDocuments({ staffId, day, status: "called" })) > 0;
  const person = await db.apptStaff.findOne({ _id: staffId }, { projection: { name: 1 } });
  const link = placeLink(place.module, place._id);
  if (called?.customerId) {
    await notifyAppointment(db, app.log, {
      actor: called.customerId,
      type: "appointment.updated",
      title: `Token ${called.number}: it's your turn`,
      body: `${person?.name ?? place.name} is ready for you at ${place.name}.`,
      to: [{ userId: called.customerId, link }],
    });
  }
  const waiting = (await db.apptTokens.find({ staffId, day, status: "waiting" }).toArray()).sort(inOrder).slice(0, 2);
  for (const [i, t] of waiting.entries()) {
    if (!t.customerId || t.nearTold) continue;
    const { modifiedCount } = await db.apptTokens.updateOne({ _id: t._id, nearTold: false }, { $set: { nearTold: true } });
    if (!modifiedCount) continue;
    const ahead = i + (busy ? 1 : 0);
    await notifyAppointment(db, app.log, {
      actor: t.customerId,
      type: "appointment.updated",
      title: `Token ${t.number}: your turn is near`,
      body: `${ahead === 0 ? "You're next" : ahead === 1 ? "1 person is ahead of you" : `${ahead} people are ahead of you`} at ${place.name}. Please be there.`,
      to: [{ userId: t.customerId, link }],
    });
  }
}

/** The public queue and a customer's own tokens. */
export function queueRoutes(module: ApptModule, bookable: (id: string) => Promise<WithId<ApptPlaceDoc>>): FastifyPluginAsyncTypebox {
  const words = WORDS[module];
  const tags = [module];
  return async (app) => {
    const db = () => requireDatabase(app.db);

    async function mineViews(tokens: Token[]): Promise<MyToken[]> {
      const placeIds = tokens.map((t) => t.placeId);
      const days = tokens.map((t) => t.day);
      const [places, staff, queues, all] = await Promise.all([
        db().apptPlaces.find({ _id: { $in: placeIds } }).toArray(),
        db().apptStaff.find({ _id: { $in: tokens.map((t) => t.staffId) } }).toArray(),
        db().apptQueues.find({ staffId: { $in: tokens.map((t) => t.staffId) }, day: { $in: days } }).toArray(),
        db().apptTokens.find({ staffId: { $in: tokens.map((t) => t.staffId) }, day: { $in: days }, status: { $in: ["waiting", "called"] } }).toArray(),
      ]);
      return tokens.map((t) => {
        const place = places.find((p) => p._id.equals(t.placeId));
        const today = all.filter((x) => x.day === t.day);
        const current = calledOf(today, t.staffId);
        const index = waitingOf(today, t.staffId).findIndex((x) => x._id.equals(t._id));
        const ahead = index < 0 ? 0 : index + (current ? 1 : 0);
        return {
          id: t._id.toHexString(),
          place: { id: t.placeId.toHexString(), name: place?.name ?? "" },
          staff: { id: t.staffId.toHexString(), name: staff.find((p) => p._id.equals(t.staffId))?.name ?? "" },
          number: t.number,
          status: t.status,
          current: current?.number ?? null,
          ahead,
          waitMinutes: ahead * (place?.queue ?? DEFAULT_QUEUE).minutes,
          paused: queues.find((q) => q.staffId.equals(t.staffId) && q.day === t.day)?.paused ?? null,
        };
      });
    }

    app.get(
      "/:id/queue",
      {
        preHandler: signedInIfPossible,
        schema: {
          tags,
          summary: `Today's token queues at a ${words.place}: the number being seen, how many wait and roughly how long`,
          description: "No sign-in needed. Numbers only, never names.",
          params: IdParams,
          response: { 200: Queue, ...Errors },
          security: [{}, ...security],
        },
      },
      async (request, reply) => {
        const place = await bookable(request.params.id);
        const now = new Date();
        const { staff, queues, tokens } = await dayQueues(db(), place._id, dayOf(now));
        const rules = place.queue ?? DEFAULT_QUEUE;
        reply.header("cache-control", "no-store");
        return ok(request, {
          place: { id: place._id.toHexString(), name: place.name },
          day: dayOf(now),
          online: rules.online,
          queues: staff.map((p) => {
            const whyNot = whyNoToken(place, p, queues.find((q) => q.staffId.equals(p._id)), now);
            return { ...headOf(p, queues, tokens, rules), canTake: whyNot === null, whyNot };
          }),
        });
      },
    );

    app.post(
      "/:id/tokens",
      {
        preHandler: [requireAuth, idempotent],
        schema: {
          tags,
          summary: `Take a token for today with one ${words.staff}`,
          description: `Free on Ruxstar: the customer pays at the ${words.place}. One open token for each ${words.staff}.`,
          params: IdParams,
          body: TakeBody,
          response: { 200: MyTokenOne, ...Errors },
          security,
        },
      },
      async (request) => {
        const place = await bookable(request.params.id);
        const userId = request.auth!.userId;
        if (place.vendorId.equals(userId)) throw new AppError("FORBIDDEN", `This is your ${words.place}. Add walk-ins at its desk.`);
        const now = new Date();
        const person = await db().apptStaff.findOne({ _id: new ObjectId(request.body.staffId), placeId: place._id, status: "live" });
        if (!person) throw new AppError("NOT_FOUND", `This ${words.staff} isn't here any more.`);
        const queue = await db().apptQueues.findOne({ staffId: person._id, day: dayOf(now) });
        const whyNot = whyNoToken(place, person, queue ?? undefined, now);
        if (whyNot) throw new AppError("CONFLICT", whyNot);
        const user = await db().users.findOne({ _id: userId }, { projection: { name: 1, phone: 1 } });
        const token = await issue(
          db(),
          place,
          person._id,
          { customerId: userId, name: request.body.name?.trim() || user?.name?.trim() || "Customer", phone: user?.phone ?? null, urgent: false },
          now,
        );
        return ok(request, (await mineViews([token]))[0]!);
      },
    );

    app.get(
      "/tokens",
      {
        preHandler: requireAuth,
        schema: { tags, summary: "Your tokens for today", response: { 200: MyTokenList, ...Errors }, security },
      },
      async (request) => {
        const tokens = await db()
          .apptTokens.find({ customerId: request.auth!.userId, module, day: dayOf(new Date()), open: true })
          .sort({ createdAt: -1 })
          .toArray();
        return page(request, await mineViews(tokens), null);
      },
    );

    app.post(
      "/tokens/:id/cancel",
      {
        preHandler: [requireAuth, idempotent],
        schema: { tags, summary: "Give your token up", params: IdParams, response: { 200: MyTokenOne, ...Errors }, security },
      },
      async (request) => {
        const _id = new ObjectId(request.params.id);
        const token = await db().apptTokens.findOneAndUpdate(
          { _id, module, customerId: request.auth!.userId, status: { $in: ["waiting", "skipped"] } },
          { $set: { status: "cancelled", open: false, updatedAt: new Date() } },
          { returnDocument: "after" },
        );
        if (!token) throw new AppError("CONFLICT", "This token can't be given up now.");
        return ok(request, (await mineViews([token]))[0]!);
      },
    );
  };
}

/** The desk's side: call the next, skip, bring back, walk-ins, breaks and the place's token rules. */
export function queueDesk(
  module: ApptModule,
  access: (request: FastifyRequest, placeId: ObjectId, permission: TeamPermission) => Promise<{ place: WithId<ApptPlaceDoc> }>,
): FastifyPluginAsyncTypebox {
  const words = WORDS[module];
  const tags = [module];
  const see = permissionOf(module, "bookings");
  const run = permissionOf(module, "arrivals");
  const set = permissionOf(module, "block");
  return async (app) => {
    const db = () => requireDatabase(app.db);
    const tokenView = (t: Token) => ({
      id: t._id.toHexString(),
      number: t.number,
      name: t.name,
      phone: t.phone,
      online: t.customerId !== null,
      urgent: t.urgent,
      status: t.status,
    });
    async function staffPlace(request: FastifyRequest, staffId: string, permission: TeamPermission) {
      const person = await db().apptStaff.findOne({ _id: new ObjectId(staffId), module, status: { $ne: "removed" } });
      if (!person) throw new AppError("NOT_FOUND", `This ${words.staff} isn't here any more.`);
      return { person, place: (await access(request, person.placeId, permission)).place };
    }
    async function deskView(place: WithId<ApptPlaceDoc>) {
      const day = dayOf(new Date());
      const { staff, queues, tokens } = await dayQueues(db(), place._id, day);
      const rules = place.queue ?? DEFAULT_QUEUE;
      return {
        place: { id: place._id.toHexString(), name: place.name },
        day,
        rules,
        queues: staff.map((p) => {
          const own = tokens.filter((t) => t.staffId.equals(p._id));
          const called = calledOf(own, p._id);
          return {
            ...headOf(p, queues, tokens, rules),
            tokens: [...(called ? [called] : []), ...waitingOf(own, p._id), ...own.filter((t) => t.status === "skipped"), ...own.filter((t) => t.status === "done")].map(tokenView),
          };
        }),
      };
    }

    app.get(
      "/places/:id/queue",
      {
        preHandler: requireAuth,
        schema: { tags, summary: "Today's queues with names, in the order they'll be seen", description: `Team members need ${see}.`, params: IdParams, response: { 200: DeskQueue, ...Errors }, security },
      },
      async (request) => ok(request, await deskView((await access(request, new ObjectId(request.params.id), see)).place)),
    );

    app.put(
      "/places/:id/queue",
      {
        preHandler: [requireAuth, idempotent],
        schema: { tags, summary: "Set the token rules", description: `Team members need ${set}.`, params: IdParams, body: QueueRules, response: { 200: DeskQueue, ...Errors }, security },
      },
      async (request) => {
        const { place } = await access(request, new ObjectId(request.params.id), set);
        await db().apptPlaces.updateOne({ _id: place._id }, { $set: { queue: request.body, updatedAt: new Date() } });
        return ok(request, await deskView({ ...place, queue: request.body }));
      },
    );

    app.post(
      "/queue/walk-in",
      {
        preHandler: [requireAuth, idempotent],
        schema: { tags, summary: "Add a walk-in to a queue", description: `Team members need ${run}. Not counted in the online limit.`, body: WalkInBody, response: { 200: DeskTokenOne, ...Errors }, security },
      },
      async (request) => {
        const { staffId, name, phone, urgent } = request.body;
        const { person, place } = await staffPlace(request, staffId, run);
        return ok(request, tokenView(await issue(db(), place, person._id, { customerId: null, name: name.trim(), phone: phone ?? null, urgent: urgent ?? false }, new Date())));
      },
    );

    app.post(
      "/queue/next",
      {
        preHandler: [requireAuth, idempotent],
        schema: { tags, summary: "Finish the token being seen and call the next", description: `Team members need ${run}.`, body: NextBody, response: { 200: DeskQueue, ...Errors }, security },
      },
      async (request) => {
        const { person, place } = await staffPlace(request, request.body.staffId, run);
        const day = dayOf(new Date());
        const called = await db().transaction(async (session) => {
          const now = new Date();
          // Every Next writes the queue's one document first, so two at once are done one after the other.
          await db().apptQueues.updateOne({ staffId: person._id, day }, { $inc: { calls: 1 } }, { session });
          const current = await db().apptTokens.findOne({ staffId: person._id, day, status: "called" }, { session });
          if ((current?._id.toHexString() ?? null) !== request.body.current) throw new AppError("CONFLICT", "Someone already moved this queue. Check it again.");
          if (current) await db().apptTokens.updateOne({ _id: current._id }, { $set: { status: "done", open: false, updatedAt: now } }, { session });
          const next = await db().apptTokens.findOneAndUpdate(
            { staffId: person._id, day, status: "waiting" },
            { $set: { status: "called", calledAt: now, updatedAt: now } },
            { session, sort: { urgent: -1, number: 1 }, returnDocument: "after" },
          );
          if (!next && !current) throw new AppError("CONFLICT", "Nobody is waiting.");
          return next;
        });
        await tellTurns(app, db(), place, person._id, called, day);
        return ok(request, await deskView(place));
      },
    );

    app.put(
      "/queue/pause",
      {
        preHandler: [requireAuth, idempotent],
        schema: { tags, summary: "Put a queue on hold with a note customers see, or carry on", description: `Team members need ${run}.`, body: PauseBody, response: { 200: DeskQueue, ...Errors }, security },
      },
      async (request) => {
        const { person, place } = await staffPlace(request, request.body.staffId, run);
        const now = new Date();
        await db().apptQueues.updateOne(
          { staffId: person._id, day: dayOf(now) },
          { $set: { paused: request.body.paused?.trim() || null }, $setOnInsert: { _id: new ObjectId(), placeId: place._id, issued: 0, online: 0, createdAt: now } },
          { upsert: true },
        );
        return ok(request, await deskView(place));
      },
    );

    app.post(
      "/tokens/:id",
      {
        preHandler: [requireAuth, idempotent],
        schema: {
          tags,
          summary: "Skip a token, bring it back, finish it, mark it urgent or cancel it",
          description: `Team members need ${run}. Recalling the token being seen alerts them again; recalling a skipped one puts it back in its place.`,
          params: IdParams,
          body: TokenActionBody,
          response: { 200: DeskQueue, ...Errors },
          security,
        },
      },
      async (request) => {
        const token = await db().apptTokens.findOne({ _id: new ObjectId(request.params.id), module });
        if (!token) throw new AppError("NOT_FOUND", "Token not found.");
        const { place } = await access(request, token.placeId, run);
        const { action } = request.body;
        const now = new Date();
        const from: Record<typeof action, ApptTokenDoc["status"][]> = {
          skip: ["waiting", "called"],
          recall: ["skipped", "called"],
          done: ["called"],
          urgent: ["waiting"],
          cancel: ["waiting", "skipped"],
        };
        const change: Partial<ApptTokenDoc> =
          action === "skip"
            ? { status: "skipped" }
            : action === "recall"
              ? token.status === "called"
                ? { calledAt: now }
                : { status: "waiting" }
              : action === "done"
                ? { status: "done", open: false }
                : action === "urgent"
                  ? { urgent: true }
                  : { status: "cancelled", open: false };
        const after = from[action].includes(token.status)
          ? await db().apptTokens.findOneAndUpdate({ _id: token._id, status: token.status }, { $set: { ...change, updatedAt: now } }, { returnDocument: "after" })
          : null;
        if (!after) throw new AppError("CONFLICT", "This token has moved on. Check the queue again.");
        await tellTurns(app, db(), place, token.staffId, action === "recall" && after.status === "called" ? after : null, token.day);
        return ok(request, await deskView(place));
      },
    );
  };
}
