import type { FastifyPluginAsyncTypebox } from "@fastify/type-provider-typebox";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { ObjectId, type Filter, type WithId } from "mongodb";
import type { Static } from "typebox";
import { Errors } from "../../contracts/common.js";
import { actorOf, writeAudit } from "../../platform/audit.js";
import { requireRuxstar } from "../../platform/auth.js";
import { businessFilter, onlyMine } from "../../platform/staff-scope.js";
import { requireDatabase } from "../../platform/context.js";
import type { BusinessDoc } from "../../platform/db.js";
import { ok, page } from "../../platform/envelope.js";
import { AppError } from "../../platform/errors.js";
import { idempotent } from "../../platform/idempotency.js";
import { findPage } from "../../platform/pagination.js";
import { notifyBusinessChanged, notifyBusinessHold } from "../notifications/notify.js";
import { businessView, gstinModules, liveModules, payoutMethodView, toLocation } from "../vendor/businesses.js";
import { editDetails, editPod } from "../vendor/shop-edits.js";
import { inCity, madeBetween, segmentFilter } from "./trends.js";
import { askSecondPerson, byOf, secondPerson, type By } from "./approvals.js";
import { BusinessParams } from "../vendor/contracts.js";
import { BusinessChange, BusinessChangeBody, BusinessCaseOne, BusinessesQuery, BusinessRows, SuspendBody, type BusinessCase, type BusinessRow } from "./contracts.js";

const security: Record<string, string[]>[] = [{ bearer: [] }, { cookie: [] }];
type Change = Static<typeof BusinessChange>;
const CHANGED: Record<keyof Change, string> = { phone: "Phone", location: "Address", serveAll: "Service area", cities: "Service area" };
const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const OWNER_PROJECTION = { name: 1, username: 1, phone: 1, avatar: 1, status: 1 } as const;

function matching(q: string | undefined): Filter<BusinessDoc> {
  const term = q?.trim() ?? "";
  if (!term) return {};
  if (/^[0-9a-f]{24}$/i.test(term)) return { $or: [{ _id: new ObjectId(term.toLowerCase()) }, { ownerId: new ObjectId(term.toLowerCase()) }] };
  return { name: { $regex: `(^|\\s)${escape(term)}`, $options: "i" } };
}

const stateFilter = (state: "draft" | "live" | "suspended" | undefined): Filter<BusinessDoc> =>
  state === "suspended" ? { suspension: { $exists: true } } : state ? { status: state, suspension: { $exists: false } } : {};

/** Puts a business on hold, or lifts the hold: audited, and its owner is told. The console's freelancer hold is this one too. */
export async function holdBusiness(app: FastifyInstance, request: FastifyRequest, doc: WithId<BusinessDoc>, held: boolean, reason: string | null): Promise<void> {
  const database = requireDatabase(app.db);
  if (held === Boolean(doc.suspension)) throw new AppError("CONFLICT", held ? "This business is already on hold." : "This business isn't on hold.");
  const now = new Date();
  await database.transaction(async (session) => {
    const res = await database.businesses.updateOne(
      { _id: doc._id, suspension: { $exists: !held } },
      held
        ? { $set: { suspension: { by: request.auth!.userId, at: now, reason: reason! }, updatedAt: now } }
        : { $unset: { suspension: "" }, $set: { updatedAt: now } },
      { session },
    );
    if (res.matchedCount === 0) throw new AppError("CONFLICT");
    await writeAudit(
      database,
      {
        actor: actorOf(request),
        scope: { module: doc.module, businessId: doc._id },
        action: held ? "business.suspend" : "business.restore",
        target: { type: "business", id: doc._id },
        diff: held ? { suspended: { from: false, to: true }, reason: { from: null, to: reason } } : { suspended: { from: true, to: false } },
        ip: request.ip,
      },
      session,
    );
  });
  await notifyBusinessHold(database, app.log, { to: doc.ownerId, moderator: request.auth!.userId, businessId: doc._id, name: doc.name, held, reason, freelance: doc.module === "gigs" });
}

/** Every vendor's businesses, for the Ruxstar team. Holding one hides it from customers and stops its vendor changing it. */
const businesses: FastifyPluginAsyncTypebox = async (app) => {
  const db = () => requireDatabase(app.db);

  async function rows(docs: WithId<BusinessDoc>[]): Promise<BusinessRow[]> {
    const [owners, live, gstin] = await Promise.all([
      db().users.find({ _id: { $in: docs.map((d) => d.ownerId) } }, { projection: OWNER_PROJECTION }).toArray(),
      liveModules(db()),
      gstinModules(db()),
    ]);
    const byId = new Map(owners.map((u) => [u._id.toHexString(), u]));
    return docs.map((doc) => {
      const owner = byId.get(doc.ownerId.toHexString());
      return {
        business: businessView(doc, live.has(doc.module), gstin.has(doc.module)),
        owner: owner
          ? {
              id: owner._id.toHexString(),
              name: owner.name ?? "",
              username: owner.username ?? "",
              phone: owner.phone,
              avatarUrl: owner.avatar ?? null,
              status: owner.status,
            }
          : null,
      };
    });
  }

  async function detail(doc: WithId<BusinessDoc>): Promise<BusinessCase> {
    const [[row], method, suspender] = await Promise.all([
      rows([doc]),
      db().payoutMethods.findOne({ userId: doc.ownerId }),
      doc.suspension ? db().users.findOne({ _id: doc.suspension.by }, { projection: { name: 1 } }) : Promise.resolve(null),
    ]);
    return {
      ...row!,
      payoutMethod: method ? payoutMethodView(method) : null,
      suspendedBy: suspender ? { id: suspender._id.toHexString(), name: suspender.name ?? "" } : null,
    };
  }

  async function target(id: string) {
    const doc = await db().businesses.findOne({ _id: new ObjectId(id) });
    if (!doc) throw new AppError("NOT_FOUND", "Business not found.");
    return doc;
  }

  async function hold(request: FastifyRequest, id: string, held: boolean, reason: string | null) {
    await holdBusiness(app, request, await target(id), held, reason);
    return ok(request, await detail(await target(id)));
  }

  /** The change as it will be stored, less what already is that way. An address moved without a map point gets one from its text. */
  async function readyChange(doc: WithId<BusinessDoc>, change: Change): Promise<Change> {
    const next: Change = { ...change };
    if ((change.serveAll !== undefined || change.cities !== undefined) && doc.module !== "pod") {
      throw new AppError("VALIDATION_FAILED", "Only print shops have a service area here.", [{ path: "body/change/cities", message: "Print shops only" }]);
    }
    if (change.cities) next.cities = [...new Set(change.cities.map((c) => c.trim().toLowerCase()).filter(Boolean))];
    if (change.location) {
      const to = toLocation(change.location);
      const old = doc.location;
      const moved = !old || (["state", "city", "doorNo", "building", "street", "area", "pincode"] as const).some((k) => (old[k] ?? null) !== to[k]);
      if (!moved) to.point ??= old.point ?? null;
      else if (!to.point) {
        const text = [to.building, to.street, to.area, to.city, to.pincode].filter(Boolean).join(", ");
        to.point = (await app.geocoder.locate(text).catch(() => null)) ?? (to.pincode ? await app.geocoder.locate(to.pincode).catch(() => null) : null);
      }
      next.location = to;
    }
    const now = current(doc, next);
    return Object.fromEntries(Object.entries(next).filter(([key, to]) => JSON.stringify(now[key]) !== JSON.stringify(to))) as Change;
  }

  /** What those fields are now. */
  const current = (doc: WithId<BusinessDoc>, change: Change): Record<string, unknown> => {
    const l = doc.location;
    const all = {
      phone: doc.phone,
      location: l && { state: l.state, city: l.city, doorNo: l.doorNo, building: l.building, street: l.street, area: l.area, pincode: l.pincode, point: l.point ? { lat: l.point.lat, lng: l.point.lng } : null },
      serveAll: doc.pod?.serveAll ?? false,
      cities: doc.pod?.cities ?? [],
    };
    return Object.fromEntries(Object.keys(change).map((key) => [key, all[key as keyof typeof all]]));
  };

  /** Saves the change under the vendor portal's own rules, and tells the vendor why. */
  async function applyChange(id: string, change: Change, by: By, reason: string) {
    const doc = await target(id);
    const { phone, location, ...area } = change;
    const details = { ...(phone !== undefined ? { phone } : {}), ...(location ? { location } : {}) };
    // The service area first: it alone can be refused after the checks above.
    if (Object.keys(area).length) await editPod(db(), doc, area, by);
    if (Object.keys(details).length) await editDetails(app, db(), await target(id), details, by);
    const what = [...new Set((Object.keys(change) as (keyof Change)[]).map((key) => CHANGED[key]))].join(", ").replace(/, ([^,]+)$/, " and $1").toLowerCase();
    await notifyBusinessChanged(db(), app.log, {
      to: doc.ownerId,
      by: by.userId,
      businessId: doc._id,
      name: doc.name,
      what: what.charAt(0).toUpperCase() + what.slice(1),
      reason,
      freelance: doc.module === "gigs",
    });
  }

  secondPerson.business = {
    permission: "businesses.manage",
    async prepare(request, id, change) {
      const doc = await target(id);
      const grant = await db().ruxstarStaff.findOne({ userId: request.auth!.userId, status: "active" }, { projection: { onlyModules: 1, onlyCities: 1 } });
      const limits = { modules: grant?.onlyModules ?? [], cities: grant?.onlyCities ?? [] };
      if (limits.modules.length || limits.cities.length) {
        if (!(await db().businesses.findOne({ _id: doc._id, ...businessFilter(limits) } as Filter<BusinessDoc>, { projection: { _id: 1 } }))) throw new AppError("FORBIDDEN", "This isn't part of your access.");
      }
      return { label: doc.name, module: doc.module, change: await readyChange(doc, change as Change) };
    },
    before: async (id, change) => current(await target(id), change as Change),
    apply: (id, change, by, reason) => applyChange(id, change as Change, by, reason),
  };

  app.patch(
    "/businesses/:id",
    {
      preHandler: [requireRuxstar("businesses.manage", { in: "businesses" }), idempotent],
      schema: {
        tags: ["ruxstar"],
        summary: "Correct a business's phone, address or service area",
        description: "The vendor is told what changed and why. Prices stay with the vendor. Staff who aren't admins get APPROVAL_NEEDED and ask for it at /ruxstar/approvals. Orders already placed keep what they had.",
        params: BusinessParams,
        body: BusinessChangeBody,
        response: { 200: BusinessCaseOne, ...Errors },
        security,
      },
    },
    async (request) => {
      const { id } = request.params;
      const change = await readyChange(await target(id), request.body.change);
      if (Object.keys(change).length) {
        askSecondPerson(request);
        await applyChange(id, change, byOf(request), request.body.reason.trim());
      }
      return ok(request, await detail(await target(id)));
    },
  );

  app.get(
    "/businesses",
    {
      preHandler: requireRuxstar("businesses.view", "list"),
      schema: {
        tags: ["ruxstar"],
        summary: "Vendors' businesses, most recently changed first",
        description: "`state` suspended means on hold, whether draft or live; draft and live leave held ones out.",
        querystring: BusinessesQuery,
        response: { 200: BusinessRows, ...Errors },
        security,
      },
    },
    async (request) => {
      const { q, module, state, city, from, to, segment, cursor, limit } = request.query;
      const added = madeBetween(from, to);
      const kind = segment ? await segmentFilter(db(), segment, module) : {};
      const mine = await onlyMine(request, "_id");
      const { items, nextCursor } = await findPage(db().businesses, {
        filter: {
          ...matching(q),
          ...(module ? { module } : {}),
          ...stateFilter(state),
          ...(city ? { "location.city": inCity(city) } : {}),
          ...(added ? { createdAt: added } : {}),
          $and: [mine, kind],
        },
        sortField: "updatedAt",
        cursor,
        limit,
      });
      return page(request, await rows(items), nextCursor);
    },
  );

  app.get(
    "/businesses/:id",
    {
      preHandler: requireRuxstar("businesses.view", { in: "businesses" }),
      schema: {
        tags: ["ruxstar"],
        summary: "One business, its vendor and where they are paid",
        description: "Bank accounts show only their last 4 digits.",
        params: BusinessParams,
        response: { 200: BusinessCaseOne, ...Errors },
        security,
      },
    },
    async (request) => ok(request, await detail(await target(request.params.id))),
  );

  app.post(
    "/businesses/:id/suspend",
    {
      preHandler: [requireRuxstar("businesses.manage", { in: "businesses" }), idempotent],
      schema: {
        tags: ["ruxstar"],
        summary: "Put a business on hold",
        description: "Customers stop seeing it and its vendor can't change it until it is restored. The vendor is told why.",
        params: BusinessParams,
        body: SuspendBody,
        response: { 200: BusinessCaseOne, ...Errors },
        security,
      },
    },
    async (request) => hold(request, request.params.id, true, request.body.reason.trim()),
  );

  app.post(
    "/businesses/:id/restore",
    {
      preHandler: [requireRuxstar("businesses.manage", { in: "businesses" }), idempotent],
      schema: {
        tags: ["ruxstar"],
        summary: "Lift a hold on a business",
        description: "It comes back as it was: a draft stays a draft, and a live business keeps its open or closed setting.",
        params: BusinessParams,
        response: { 200: BusinessCaseOne, ...Errors },
        security,
      },
    },
    async (request) => hold(request, request.params.id, false, null),
  );
};

export default businesses;
