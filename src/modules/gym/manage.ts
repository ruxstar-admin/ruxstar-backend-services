import { randomUUID } from "node:crypto";
import type { FastifyPluginAsyncTypebox } from "@fastify/type-provider-typebox";
import type { FastifyRequest } from "fastify";
import { ObjectId, type WithId } from "mongodb";
import type { Static } from "typebox";
import { Errors } from "../../contracts/common.js";
import { actorOf, diffOf, writeAudit } from "../../platform/audit.js";
import { requireDatabase } from "../../platform/context.js";
import { stamp, type ApptHours, type BusinessPhoto, type GymDoc, type GymPlan, type GymTrainer } from "../../platform/db.js";
import { ok, page } from "../../platform/envelope.js";
import { AppError } from "../../platform/errors.js";
import { idempotent } from "../../platform/idempotency.js";
import { isModuleLive } from "../../platform/module-switch.js";
import { Done } from "../social/contracts.js";
import { toPostPhoto } from "../social/photos.js";
import { minutesOf } from "../turf/slots.js";
import { ownedBy, photoKeys, requireVendor } from "../vendor/businesses.js";
import { CreateGymBody, IdParams, PhotoParams, UpdateGymBody, VendorGymList, VendorGymOne } from "./contracts.js";
import { gymSettings, isMonthly, MAX_PHOTOS, type GymSettings } from "./rules.js";
import { missingOf, vendorGymView } from "./views.js";

const security: Record<string, string[]>[] = [{ bearer: [] }, { cookie: [] }];
const tags = ["vendor"];
const invalid = (path: string, message: string) => new AppError("VALIDATION_FAILED", message, [{ path, message }]);

type GymFields = Static<typeof CreateGymBody>;

function hoursOf(hours: ApptHours[], path: string): ApptHours[] {
  const days = new Set<number>();
  for (const [i, h] of hours.entries()) {
    if (days.has(h.day)) throw invalid(`${path}/${i}/day`, "Give each weekday once.");
    days.add(h.day);
    if (h.open === "24:00") throw invalid(`${path}/${i}/open`, "Opening can't be midnight at the end of the day.");
    if (minutesOf(h.close) <= minutesOf(h.open)) throw invalid(`${path}/${i}/close`, "Closing must be after opening.");
  }
  return [...hours].sort((a, b) => a.day - b.day);
}

/** Plans as sent, checked against the rules: one of each kind, prices, freeze days on month plans, a trial's length. */
function plansOf(plans: NonNullable<GymFields["plans"]>, rules: GymSettings): GymPlan[] {
  const kinds = new Set<string>();
  return plans.map((p, i) => {
    const path = `body/plans/${i}`;
    if (kinds.has(p.kind)) throw invalid(`${path}/kind`, "Give each plan once.");
    kinds.add(p.kind);
    if (p.price < 100 && !(p.kind === "trial" && p.price === 0)) throw invalid(`${path}/price`, p.kind === "trial" ? "A trial is free (0) or at least ₹1." : "A plan costs at least ₹1.");
    const freezeDays = p.freezeDays ?? 0;
    if (freezeDays && !isMonthly(p.kind)) throw invalid(`${path}/freezeDays`, "Only month plans can be frozen.");
    if (freezeDays > rules.maxFreezeDays) throw invalid(`${path}/freezeDays`, `Members can freeze for up to ${rules.maxFreezeDays} days.`);
    if (p.days !== undefined && p.kind !== "trial") throw invalid(`${path}/days`, "Only a trial's length can be set.");
    const days = p.kind === "trial" ? (p.days ?? 1) : p.kind === "day_pass" ? 1 : 0;
    if (days > rules.maxTrialDays) throw invalid(`${path}/days`, `A trial lasts up to ${rules.maxTrialDays} days.`);
    return { kind: p.kind, price: p.price, enabled: p.enabled ?? true, freezeDays, days };
  });
}

/** Trainers keep their ids across edits when their name stays. */
function trainersOf(trainers: NonNullable<GymFields["trainers"]>, rules: GymSettings, before: GymTrainer[]): GymTrainer[] {
  if (trainers.length > rules.maxTrainers) throw invalid("body/trainers", `List up to ${rules.maxTrainers} trainers.`);
  const taken = new Set<string>();
  return trainers.map((t) => {
    const name = t.name.trim();
    const same = before.find((b) => b.name === name && !taken.has(b.id));
    const id = same?.id ?? randomUUID();
    taken.add(id);
    return { id, name, speciality: t.speciality?.trim() || null, about: t.about?.trim() || null };
  });
}

/**
 * A gym business's gyms: details, hours, facilities, trainers shown on the page, and the plans it sells. Mounted in the
 * vendor routes under /gym. Only the owner sets them up.
 */
const gymManage: FastifyPluginAsyncTypebox = async (app) => {
  const db = () => requireDatabase(app.db);

  async function business(request: FastifyRequest, id: string | ObjectId) {
    const doc = await db().businesses.findOne(ownedBy(new ObjectId(id), request.auth!.userId));
    if (!doc) throw new AppError("NOT_FOUND", "Business not found.");
    if (doc.module !== "gym") throw new AppError("CONFLICT", "Gyms are for gym and fitness businesses.");
    return doc;
  }
  async function owned(request: FastifyRequest, id: string | ObjectId, { editing = true } = {}) {
    const doc = await db().gyms.findOne({ _id: new ObjectId(id), vendorId: request.auth!.userId });
    if (!doc) throw new AppError("NOT_FOUND", "Gym not found.");
    if (editing) {
      const shop = await db().businesses.findOne({ _id: doc.businessId }, { projection: { suspension: 1 } });
      if (shop?.suspension) throw new AppError("BUSINESS_SUSPENDED");
      if (doc.status === "suspended") throw new AppError("CONFLICT", "Ruxstar suspended this gym.");
    }
    return doc;
  }
  const view = async (gym: WithId<GymDoc>) => vendorGymView(db(), gym, await gymSettings(db()));
  const audit = (request: FastifyRequest, businessId: ObjectId, action: string, target: { type: string; id: ObjectId }, diff: Record<string, { from: unknown; to: unknown }>) =>
    writeAudit(db(), { actor: actorOf(request), scope: { module: "gym", businessId }, action, target, diff, ip: request.ip });

  function shapeGym(body: GymFields, rules: GymSettings, before: GymDoc | null) {
    const venue = { address: body.venue.address.trim(), city: body.venue.city.trim(), pincode: body.venue.pincode ?? null, point: body.venue.point ?? null };
    return {
      name: body.name.trim(),
      description: body.description?.trim() || null,
      venue,
      city: venue.city.toLowerCase(),
      facilities: body.facilities ?? before?.facilities ?? [],
      hours: hoursOf(body.hours, "body/hours"),
      womenOnly: body.womenOnly ?? before?.womenOnly ?? false,
      trainers: body.trainers ? trainersOf(body.trainers, rules, before?.trainers ?? []) : (before?.trainers ?? []),
      plans: body.plans ? plansOf(body.plans, rules) : (before?.plans ?? []),
    };
  }
  const fieldsOf = (doc: GymDoc): GymFields => ({
    name: doc.name,
    description: doc.description,
    venue: doc.venue,
    facilities: doc.facilities,
    hours: doc.hours,
    womenOnly: doc.womenOnly,
  });
  const geoOf = (point: GymDoc["venue"]["point"]) => (point ? { type: "Point" as const, coordinates: [point.lng, point.lat] as [number, number] } : null);

  app.get(
    "/businesses/:id/gyms",
    {
      preHandler: requireVendor,
      schema: { tags, summary: "A business's gyms, oldest first, with their plans", params: IdParams, response: { 200: VendorGymList, ...Errors }, security },
    },
    async (request) => {
      const shop = await business(request, request.params.id);
      const docs = await db().gyms.find({ businessId: shop._id }).sort({ createdAt: 1 }).limit(100).toArray();
      const settings = await gymSettings(db());
      return page(request, await Promise.all(docs.map((g) => vendorGymView(db(), g, settings))), null);
    },
  );

  app.post(
    "/businesses/:id/gyms",
    {
      preHandler: [requireVendor, idempotent],
      config: { rateLimit: { max: 30, timeWindow: 60 * 60_000 } },
      schema: {
        tags,
        summary: "Make a gym as a draft",
        description:
          "Add photos next, then publish it. Plans: at most one of each kind, within GET /v1/gym/rules' limits (freeze days on month plans, a trial's days). " +
          "Trainers are shown on the page; they aren't Ruxstar accounts.",
        params: IdParams,
        body: CreateGymBody,
        response: { 201: VendorGymOne, ...Errors },
        security,
      },
    },
    async (request, reply) => {
      const shop = await business(request, request.params.id);
      if (shop.suspension) throw new AppError("BUSINESS_SUSPENDED");
      if (!(await isModuleLive(db(), "gym"))) throw new AppError("MODULE_OFF");
      const settings = await gymSettings(db());
      if ((await db().gyms.countDocuments({ businessId: shop._id })) >= settings.maxGyms) throw new AppError("CONFLICT", `A business can have up to ${settings.maxGyms} gyms.`);
      const shaped = shapeGym(request.body, settings, null);
      const geo = geoOf(shaped.venue.point);
      const doc: GymDoc = {
        _id: new ObjectId(),
        businessId: shop._id,
        vendorId: shop.ownerId,
        businessName: shop.name,
        ...shaped,
        ...(geo ? { geo } : {}),
        photos: [],
        status: "draft",
        publishedAt: null,
        suspension: null,
        ...stamp(),
      };
      await db().gyms.insertOne(doc);
      await audit(request, shop._id, "gym.create", { type: "gym", id: doc._id }, { name: { from: null, to: doc.name } });
      return reply.status(201).send(ok(request, await view(doc)));
    },
  );

  app.get(
    "/gyms/:id",
    {
      preHandler: requireVendor,
      schema: { tags, summary: "One of your gyms, with what it needs to publish and its member counts", params: IdParams, response: { 200: VendorGymOne, ...Errors }, security },
    },
    async (request) => ok(request, await view(await owned(request, request.params.id, { editing: false }))),
  );

  app.patch(
    "/gyms/:id",
    {
      preHandler: requireVendor,
      config: { rateLimit: { max: 60, timeWindow: 60 * 60_000 } },
      schema: {
        tags,
        summary: "Change a gym's details, hours, facilities, trainers or plans",
        description:
          "`plans` and `trainers` replace the whole list. New prices apply to memberships bought from now; members keep what they paid for. " +
          "Set a plan's `enabled` to false to stop selling it.",
        params: IdParams,
        body: UpdateGymBody,
        response: { 200: VendorGymOne, ...Errors },
        security,
      },
    },
    async (request) => {
      const before = await owned(request, request.params.id);
      const venue = request.body.venue;
      // An address sent without `point` keeps the pin; `point: null` takes it off.
      const body = venue && venue.point === undefined ? { ...request.body, venue: { ...venue, point: before.venue.point } } : request.body;
      const shaped = shapeGym({ ...fieldsOf(before), ...body } as GymFields, await gymSettings(db()), before);
      const diff = diffOf(before as unknown as Record<string, unknown>, shaped as unknown as Record<string, unknown>);
      if (!Object.keys(diff).length) return ok(request, await view(before));
      if (before.status === "live" && diff.plans && !shaped.plans.length) throw invalid("body/plans", "A published gym keeps its plans. Turn them off with `enabled` instead.");
      const geo = geoOf(shaped.venue.point);
      const after = await db().gyms.findOneAndUpdate(
        { _id: before._id },
        geo ? { $set: { ...shaped, geo, updatedAt: new Date() } } : { $set: { ...shaped, updatedAt: new Date() }, $unset: { geo: "" } },
        { returnDocument: "after" },
      );
      await audit(request, before.businessId, "gym.update", { type: "gym", id: before._id }, diff);
      if (after!.name !== before.name) await db().gymMemberships.updateMany({ gymId: before._id, status: { $ne: "cancelled" } }, { $set: { gymName: after!.name } });
      return ok(request, await view(after!));
    },
  );

  app.post(
    "/gyms/:id/photos",
    {
      preHandler: requireVendor,
      config: { rateLimit: { max: 60, timeWindow: 60 * 60_000 } },
      schema: {
        tags,
        summary: "Add a photo to the gym",
        description: `Send the image itself with Content-Type image/jpeg, image/png or image/webp, up to 8 MB. Up to ${MAX_PHOTOS}; the first is the cover.`,
        consumes: ["image/jpeg", "image/png", "image/webp"],
        params: IdParams,
        response: { 200: VendorGymOne, ...Errors },
        security,
      },
    },
    async (request) => {
      const gym = await owned(request, request.params.id);
      const full_ = `A gym has up to ${MAX_PHOTOS} photos. Remove one first.`;
      if (gym.photos.length >= MAX_PHOTOS) throw new AppError("CONFLICT", full_);
      if (!Buffer.isBuffer(request.body) || request.body.length === 0) throw new AppError("PHOTO_INVALID");
      const { full, smaller } = await toPostPhoto(request.body);
      const id = randomUUID();
      const base = `gym-media/${app.config.env}/${gym._id.toHexString()}/${id}`;
      const save = async (file: typeof full, suffix: string) => {
        const key = `${base}${suffix}.webp`;
        return { key, url: await app.media.save(key, file.data), width: file.width, height: file.height };
      };
      const [saved, ...copies] = await Promise.all([save(full, ""), ...smaller.map((file) => save(file, `-${file.width}w`))]);
      const photo: BusinessPhoto = { id, ...saved!, smaller: copies };
      const after = await db().gyms.findOneAndUpdate(
        { _id: gym._id, [`photos.${MAX_PHOTOS - 1}`]: { $exists: false } },
        { $push: { photos: photo }, $set: { updatedAt: new Date() } },
        { returnDocument: "after" },
      );
      if (!after) {
        await Promise.all(photoKeys(photo).map((key) => app.media.remove(key)));
        throw new AppError("CONFLICT", full_);
      }
      return ok(request, await view(after));
    },
  );

  app.delete(
    "/gyms/:id/photos/:photoId",
    {
      preHandler: requireVendor,
      schema: { tags, summary: "Remove a photo from the gym", description: "A published gym keeps at least one.", params: PhotoParams, response: { 200: VendorGymOne, ...Errors }, security },
    },
    async (request) => {
      const gym = await owned(request, request.params.id);
      const photo = gym.photos.find((p) => p.id === request.params.photoId);
      if (!photo) throw new AppError("NOT_FOUND", "Photo not found.");
      if (gym.status === "live" && gym.photos.length === 1) throw new AppError("CONFLICT", "A published gym needs a photo. Add another first.");
      const after = await db().gyms.findOneAndUpdate({ _id: gym._id }, { $pull: { photos: { id: photo.id } }, $set: { updatedAt: new Date() } }, { returnDocument: "after" });
      await Promise.all(photoKeys(photo).map((key) => app.media.remove(key)));
      return ok(request, await view(after!));
    },
  );

  app.post(
    "/gyms/:id/publish",
    {
      preHandler: [requireVendor, idempotent],
      schema: {
        tags,
        summary: "Put a draft gym up for members",
        description: "Needs the business published, a photo, opening hours and a plan on sale. Everything missing comes back at once.",
        params: IdParams,
        response: { 200: VendorGymOne, ...Errors },
        security,
      },
    },
    async (request) => {
      const gym = await owned(request, request.params.id);
      if (gym.status !== "draft") throw new AppError("CONFLICT", "This gym is published already.");
      const shop = await db().businesses.findOne({ _id: gym.businessId });
      const missing = missingOf(gym, shop?.status === "live");
      if (missing.length) throw new AppError("BUSINESS_INCOMPLETE", missing.join(". "), missing.map((message) => ({ path: "body", message })));
      if (!(await isModuleLive(db(), "gym"))) throw new AppError("MODULE_OFF");
      const now = new Date();
      const after = await db().gyms.findOneAndUpdate({ _id: gym._id, status: "draft" }, { $set: { status: "live", publishedAt: now, businessName: shop!.name, updatedAt: now } }, { returnDocument: "after" });
      if (!after) throw new AppError("CONFLICT");
      await audit(request, gym.businessId, "gym.publish", { type: "gym", id: gym._id }, { status: { from: "draft", to: "live" } });
      return ok(request, await view(after));
    },
  );

  app.delete(
    "/gyms/:id",
    {
      preHandler: requireVendor,
      schema: {
        tags,
        summary: "Delete a draft gym and its photos",
        description: "Published gyms stay; turn their plans off instead.",
        params: IdParams,
        response: { 200: Done, ...Errors },
        security,
      },
    },
    async (request) => {
      const gym = await owned(request, request.params.id, { editing: false });
      if (gym.status !== "draft") throw new AppError("CONFLICT", "Only drafts can be deleted. Turn its plans off instead.");
      if (await db().gymMemberships.findOne({ gymId: gym._id }, { projection: { _id: 1 } })) throw new AppError("CONFLICT", "This gym has had members, so it stays.");
      const res = await db().gyms.deleteOne({ _id: gym._id, status: "draft" });
      if (!res.deletedCount) throw new AppError("CONFLICT");
      await Promise.all(gym.photos.flatMap(photoKeys).map((key) => app.media.remove(key)));
      await audit(request, gym.businessId, "gym.delete", { type: "gym", id: gym._id }, { name: { from: gym.name, to: null } });
      return ok(request, { done: true as const });
    },
  );
};

export default gymManage;
