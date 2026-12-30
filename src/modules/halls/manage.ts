import { randomUUID } from "node:crypto";
import type { FastifyPluginAsyncTypebox } from "@fastify/type-provider-typebox";
import type { FastifyRequest } from "fastify";
import { ObjectId, type WithId } from "mongodb";
import type { Static } from "typebox";
import { Errors } from "../../contracts/common.js";
import { actorOf, diffOf, writeAudit } from "../../platform/audit.js";
import { requireDatabase } from "../../platform/context.js";
import { stamp, type BusinessPhoto, type HallAddOn, type HallDoc, type HallPackage, type HallService, type HallSessionPrice, type HallVenueDoc } from "../../platform/db.js";
import { ok, page } from "../../platform/envelope.js";
import { AppError } from "../../platform/errors.js";
import { idempotent } from "../../platform/idempotency.js";
import { isModuleLive } from "../../platform/module-switch.js";
import { Done } from "../social/contracts.js";
import { toPostPhoto } from "../social/photos.js";
import { ownedBy, photoKeys, requireVendor } from "../vendor/businesses.js";
import {
  AddOnBody,
  CreateVenueBody,
  HallBody,
  IdParams,
  PackageBody,
  PhotoParams,
  UpdateAddOnBody,
  UpdateHallBody,
  UpdatePackageBody,
  UpdateVenueBody,
  VendorVenueList,
  VendorVenueOne,
} from "./contracts.js";
import { refreshVenue, sameName } from "./orders.js";
import { hallsSettings, MAX_PHOTOS, type HallsSettings } from "./rules.js";
import { minutesOf, SESSION_NAMES, SESSIONS } from "./sessions.js";
import { missingOf, vendorVenueView } from "./views.js";

const security: Record<string, string[]>[] = [{ bearer: [] }, { cookie: [] }];
const tags = ["vendor"];
const invalid = (path: string, message: string) => new AppError("VALIDATION_FAILED", message, [{ path, message }]);
const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

type VenueFields = Static<typeof CreateVenueBody>;
type HallFields = Static<typeof HallBody>;
type PackageFields = Static<typeof PackageBody>;
type AddOnFields = Static<typeof AddOnBody>;

function sessionsOf(sessions: HallFields["sessions"]): HallSessionPrice[] {
  const seen = new Set<string>();
  for (const [i, s] of sessions.entries()) {
    if (seen.has(s.session)) throw invalid(`body/sessions/${i}/session`, "Give each session once.");
    seen.add(s.session);
    if (s.start === "24:00") throw invalid(`body/sessions/${i}/start`, "A session can't start at midnight at the end of the day.");
    if (minutesOf(s.end) <= minutesOf(s.start)) throw invalid(`body/sessions/${i}/end`, "A session must end after it starts.");
  }
  return SESSIONS.flatMap((name) => {
    const s = sessions.find((x) => x.session === name);
    return s ? [{ session: s.session, start: s.start, end: s.end, price: s.price, weekendPrice: s.weekendPrice ?? null }] : [];
  });
}

/** A function halls business's venues, with their halls, packages and add-ons. Mounted in the vendor routes under /halls. Only the owner sets them up. */
const hallsManage: FastifyPluginAsyncTypebox = async (app) => {
  const db = () => requireDatabase(app.db);
  const settingsOf = () => hallsSettings(db());

  async function business(request: FastifyRequest, id: string | ObjectId) {
    const doc = await db().businesses.findOne(ownedBy(new ObjectId(id), request.auth!.userId));
    if (!doc) throw new AppError("NOT_FOUND", "Business not found.");
    if (doc.module !== "halls") throw new AppError("CONFLICT", "Venues are for function hall and banquet businesses.");
    return doc;
  }
  async function owned(request: FastifyRequest, filter: { _id: ObjectId } | { "packages.id": ObjectId } | { "addOns.id": ObjectId }, { editing = true } = {}) {
    const doc = await db().hallVenues.findOne({ ...filter, vendorId: request.auth!.userId });
    if (!doc) throw new AppError("NOT_FOUND", "_id" in filter ? "Venue not found." : "packages.id" in filter ? "Package not found." : "Add-on not found.");
    if (editing) {
      const shop = await db().businesses.findOne({ _id: doc.businessId }, { projection: { suspension: 1 } });
      if (shop?.suspension) throw new AppError("BUSINESS_SUSPENDED");
      if (doc.status === "removed") throw new AppError("CONFLICT", "Ruxstar took this venue down.");
    }
    return doc;
  }
  const venueById = (request: FastifyRequest, id: string, opts?: { editing?: boolean }) => owned(request, { _id: new ObjectId(id) }, opts);
  async function ownedHall(request: FastifyRequest, id: string) {
    const hall = await db().halls.findOne({ _id: new ObjectId(id), vendorId: request.auth!.userId, status: { $ne: "removed" } });
    if (!hall) throw new AppError("NOT_FOUND", "Hall not found.");
    return { hall, venue: await owned(request, { _id: hall.venueId }) };
  }
  const view = async (venue: WithId<HallVenueDoc>) => vendorVenueView(db(), venue, await settingsOf());
  const reread = async (id: ObjectId) => view((await db().hallVenues.findOne({ _id: id }))!);
  const audit = (request: FastifyRequest, businessId: ObjectId, action: string, target: { type: string; id: ObjectId }, diff: Record<string, { from: unknown; to: unknown }>) =>
    writeAudit(db(), { actor: actorOf(request), scope: { module: "halls", businessId }, action, target, diff, ip: request.ip });

  function shapeVenue(body: VenueFields, rules: HallsSettings, before: HallVenueDoc | null) {
    const advancePercent = body.advancePercent ?? before?.advancePercent ?? rules.advancePercent;
    if (advancePercent < rules.minAdvancePercent || advancePercent > rules.maxAdvancePercent) {
      throw invalid("body/advancePercent", `The advance must be between ${rules.minAdvancePercent}% and ${rules.maxAdvancePercent}%.`);
    }
    const balanceDueDays = body.balanceDueDays ?? before?.balanceDueDays ?? rules.balanceDueDays;
    if (balanceDueDays < rules.minBalanceDueDays || balanceDueDays > rules.maxBalanceDueDays) {
      throw invalid("body/balanceDueDays", `The balance must be due between ${rules.minBalanceDueDays} and ${rules.maxBalanceDueDays} days before the event.`);
    }
    const refunds = body.refunds ?? before?.refunds ?? { fullDays: rules.refundFullDays, halfDays: rules.refundHalfDays };
    if (refunds.fullDays < rules.minFullDays || refunds.fullDays > rules.maxFullDays) {
      throw invalid("body/refunds/fullDays", `The full refund must start between ${rules.minFullDays} and ${rules.maxFullDays} days before the event.`);
    }
    if (refunds.halfDays > refunds.fullDays) throw invalid("body/refunds/halfDays", "The partial refund must start nearer the event than the full refund.");
    const venue = { address: body.venue.address.trim(), city: body.venue.city.trim(), pincode: body.venue.pincode ?? null, point: body.venue.point ?? null };
    return {
      name: body.name.trim(),
      description: body.description?.trim() || null,
      venue,
      city: venue.city.toLowerCase(),
      amenities: body.amenities ?? before?.amenities ?? [],
      advancePercent,
      balanceDueDays,
      refunds: { fullDays: refunds.fullDays, halfDays: refunds.halfDays },
      ...(body.charges ? { charges: { electricity: body.charges.electricity, cleaning: body.charges.cleaning } } : {}),
      ...(body.deposit !== undefined ? { deposit: body.deposit } : {}),
    };
  }
  const venueFieldsOf = (doc: HallVenueDoc): VenueFields => ({
    name: doc.name,
    description: doc.description,
    venue: doc.venue,
    amenities: doc.amenities,
    advancePercent: doc.advancePercent,
    balanceDueDays: doc.balanceDueDays,
    refunds: doc.refunds,
    ...(doc.charges ? { charges: doc.charges } : {}),
    ...(doc.deposit !== undefined ? { deposit: doc.deposit } : {}),
  });

  function shapeHall(body: HallFields, before: HallDoc | null) {
    if (body.floating < body.seated) throw invalid("body/floating", "Floating capacity is at least the seated capacity.");
    return {
      name: body.name.trim(),
      description: body.description?.trim() || null,
      seated: body.seated,
      floating: body.floating,
      sessions: sessionsOf(body.sessions),
      status: body.status ?? (before?.status === "paused" ? ("paused" as const) : ("live" as const)),
    } satisfies Partial<HallDoc>;
  }
  const hallFieldsOf = (doc: HallDoc): HallFields => ({
    name: doc.name,
    description: doc.description,
    seated: doc.seated,
    floating: doc.floating,
    sessions: doc.sessions,
    status: doc.status === "live" ? "live" : "paused",
  });

  /** The services sent, each checked; ones already there keep their id. */
  function shapeServices(list: NonNullable<PackageFields["services"]>, before: HallService[]): HallService[] {
    return list.map((s, i) => {
      const at = (field: string) => `body/services/${i}/${field}`;
      const name = s.name.trim().replace(/\s+/g, " ");
      if (name.length < 2) throw invalid(at("name"), "Name the service.");
      if (list.findIndex((x) => sameName(x.name, name)) !== i) throw invalid(at("name"), `${name} is in this package already.`);
      if (s.outside === "royalty" && !s.royalty) throw invalid(at("royalty"), `Say what royalty you charge for ${name}.`);
      if (s.outside === "royalty" && !s.basis) throw invalid(at("basis"), "Say whether the royalty is for the event or the session.");
      const kept = s.id ? before.find((x) => x.id.toHexString() === s.id) : undefined;
      return {
        id: kept?.id ?? new ObjectId(),
        name,
        description: s.description?.trim() || null,
        price: s.price ?? null,
        outside: s.outside,
        royalty: s.outside === "royalty" ? s.royalty! : null,
        basis: s.outside === "royalty" ? s.basis! : null,
        status: s.status ?? kept?.status ?? "live",
      };
    });
  }

  function shapePackage(body: PackageFields, before: HallPackage | null): Omit<HallPackage, "id" | "order"> {
    const name = body.name.trim();
    const status = body.status ?? before?.status ?? "live";
    const menu = body.menu?.trim() || null;
    const services = body.services ? shapeServices(body.services, before?.services ?? []) : before?.services;
    const more = services ? { services } : {};
    if (body.kind === "hall_only") return { kind: "hall_only", name, food: null, platePrice: null, minPlates: null, menu, status, ...more };
    if (!body.platePrice) throw invalid("body/platePrice", "Catering needs a price per plate.");
    if (!body.food) throw invalid("body/food", "Say whether the catering is veg, non-veg or both.");
    return { kind: "catering", name, food: body.food, platePrice: body.platePrice, minPlates: body.minPlates ?? null, menu, status, ...more };
  }
  const packageFieldsOf = (p: HallPackage): PackageFields => ({ kind: p.kind, name: p.name, food: p.food, platePrice: p.platePrice, minPlates: p.minPlates, menu: p.menu, status: p.status });
  const shapeAddOn = (body: AddOnFields, before: HallAddOn | null): Omit<HallAddOn, "id" | "order"> => ({
    name: body.name.trim(),
    description: body.description?.trim() || null,
    price: body.price,
    status: body.status ?? before?.status ?? "live",
  });
  const addOnFieldsOf = (a: HallAddOn): AddOnFields => ({ name: a.name, description: a.description, price: a.price, status: a.status });

  /** Saves an uploaded photo in its sizes, under `${folder}/${env}/${ownerId}`. */
  async function savePhoto(body: unknown, folder: string, ownerId: ObjectId): Promise<BusinessPhoto> {
    if (!Buffer.isBuffer(body) || body.length === 0) throw new AppError("PHOTO_INVALID");
    const { full, smaller } = await toPostPhoto(body);
    const id = randomUUID();
    const base = `${folder}/${app.config.env}/${ownerId.toHexString()}/${id}`;
    const save = async (file: typeof full, suffix: string) => {
      const key = `${base}${suffix}.webp`;
      return { key, url: await app.media.save(key, file.data), width: file.width, height: file.height };
    };
    const [saved, ...copies] = await Promise.all([save(full, ""), ...smaller.map((file) => save(file, `-${file.width}w`))]);
    return { id, ...saved!, smaller: copies };
  }

  // Venues.

  app.get(
    "/businesses/:id/venues",
    {
      preHandler: requireVendor,
      schema: { tags, summary: "A business's venues, oldest first, with their halls, packages and add-ons", params: IdParams, response: { 200: VendorVenueList, ...Errors }, security },
    },
    async (request) => {
      const shop = await business(request, request.params.id);
      const docs = await db().hallVenues.find({ businessId: shop._id }).sort({ createdAt: 1 }).limit(100).toArray();
      const settings = await settingsOf();
      return page(request, await Promise.all(docs.map((v) => vendorVenueView(db(), v, settings))), null);
    },
  );

  app.post(
    "/businesses/:id/venues",
    {
      preHandler: [requireVendor, idempotent],
      config: { rateLimit: { max: 30, timeWindow: 60 * 60_000 } },
      schema: {
        tags,
        summary: "Make a venue as a draft",
        description:
          "Add photos and halls with priced sessions next, then publish it. The advance, balance due days and refund days default to Ruxstar's and must be within GET /v1/halls/rules' limits.",
        params: IdParams,
        body: CreateVenueBody,
        response: { 201: VendorVenueOne, ...Errors },
        security,
      },
    },
    async (request, reply) => {
      const shop = await business(request, request.params.id);
      if (shop.suspension) throw new AppError("BUSINESS_SUSPENDED");
      if (!(await isModuleLive(db(), "halls"))) throw new AppError("MODULE_OFF");
      const settings = await settingsOf();
      if ((await db().hallVenues.countDocuments({ businessId: shop._id, status: { $ne: "removed" } })) >= settings.maxVenues) {
        throw new AppError("CONFLICT", `A business can have up to ${count(settings.maxVenues, "venue")}.`);
      }
      const doc: HallVenueDoc = {
        _id: new ObjectId(),
        businessId: shop._id,
        vendorId: shop.ownerId,
        businessName: shop.name,
        ...shapeVenue(request.body, settings, null),
        photos: [],
        packages: [],
        addOns: [],
        capacity: 0,
        priceFrom: null,
        status: "draft",
        publishedAt: null,
        removal: null,
        ...stamp(),
      };
      await db().hallVenues.insertOne(doc);
      await audit(request, shop._id, "hall_venue.create", { type: "hall_venue", id: doc._id }, { name: { from: null, to: doc.name } });
      return reply.status(201).send(ok(request, await view(doc)));
    },
  );

  app.get(
    "/venues/:id",
    {
      preHandler: requireVendor,
      schema: { tags, summary: "One of your venues, with what it needs to publish", params: IdParams, response: { 200: VendorVenueOne, ...Errors }, security },
    },
    async (request) => ok(request, await view(await venueById(request, request.params.id, { editing: false }))),
  );

  app.patch(
    "/venues/:id",
    {
      preHandler: requireVendor,
      config: { rateLimit: { max: 60, timeWindow: 60 * 60_000 } },
      schema: {
        tags,
        summary: "Change a venue's details, amenities, payment terms or refund days",
        description: "New payment terms and refund days apply to bookings made from now; bookings made keep theirs.",
        params: IdParams,
        body: UpdateVenueBody,
        response: { 200: VendorVenueOne, ...Errors },
        security,
      },
    },
    async (request) => {
      const before = await venueById(request, request.params.id);
      const shaped = shapeVenue({ ...venueFieldsOf(before), ...request.body } as VenueFields, await settingsOf(), before);
      const diff = diffOf(before as unknown as Record<string, unknown>, shaped as unknown as Record<string, unknown>);
      if (!Object.keys(diff).length) return ok(request, await view(before));
      const after = await db().hallVenues.findOneAndUpdate({ _id: before._id }, { $set: { ...shaped, updatedAt: new Date() } }, { returnDocument: "after" });
      await audit(request, before.businessId, "hall_venue.update", { type: "hall_venue", id: before._id }, diff);
      if (after!.name !== before.name) {
        await db().hallBookings.updateMany({ venueId: before._id, status: { $ne: "cancelled" } }, { $set: { venueName: after!.name } });
        await db().hallVisits.updateMany({ venueId: before._id }, { $set: { venueName: after!.name } });
      }
      return ok(request, await view(after!));
    },
  );

  app.post(
    "/venues/:id/photos",
    {
      preHandler: requireVendor,
      config: { rateLimit: { max: 60, timeWindow: 60 * 60_000 } },
      schema: {
        tags,
        summary: "Add a photo to the venue",
        description: `Send the image itself with Content-Type image/jpeg, image/png or image/webp, up to 8 MB. Up to ${MAX_PHOTOS}; the first is the cover.`,
        consumes: ["image/jpeg", "image/png", "image/webp"],
        params: IdParams,
        response: { 200: VendorVenueOne, ...Errors },
        security,
      },
    },
    async (request) => {
      const venue = await venueById(request, request.params.id);
      const full = `A venue has up to ${MAX_PHOTOS} photos. Remove one first.`;
      if (venue.photos.length >= MAX_PHOTOS) throw new AppError("CONFLICT", full);
      const photo = await savePhoto(request.body, "halls-media", venue._id);
      const after = await db().hallVenues.findOneAndUpdate(
        { _id: venue._id, [`photos.${MAX_PHOTOS - 1}`]: { $exists: false } },
        { $push: { photos: photo }, $set: { updatedAt: new Date() } },
        { returnDocument: "after" },
      );
      if (!after) {
        await Promise.all(photoKeys(photo).map((key) => app.media.remove(key)));
        throw new AppError("CONFLICT", full);
      }
      return ok(request, await view(after));
    },
  );

  app.delete(
    "/venues/:id/photos/:photoId",
    {
      preHandler: requireVendor,
      schema: { tags, summary: "Remove a photo from the venue", description: "A published venue keeps at least one.", params: PhotoParams, response: { 200: VendorVenueOne, ...Errors }, security },
    },
    async (request) => {
      const venue = await venueById(request, request.params.id);
      const photo = venue.photos.find((p) => p.id === request.params.photoId);
      if (!photo) throw new AppError("NOT_FOUND", "Photo not found.");
      if (venue.status === "live" && venue.photos.length === 1) throw new AppError("CONFLICT", "A published venue needs a photo. Add another first.");
      const after = await db().hallVenues.findOneAndUpdate({ _id: venue._id }, { $pull: { photos: { id: photo.id } }, $set: { updatedAt: new Date() } }, { returnDocument: "after" });
      await Promise.all(photoKeys(photo).map((key) => app.media.remove(key)));
      return ok(request, await view(after!));
    },
  );

  app.post(
    "/venues/:id/publish",
    {
      preHandler: [requireVendor, idempotent],
      schema: {
        tags,
        summary: "Put a draft venue up for bookings",
        description: "Needs the business published, a photo, and a hall taking bookings with at least one priced session. Everything missing comes back at once.",
        params: IdParams,
        response: { 200: VendorVenueOne, ...Errors },
        security,
      },
    },
    async (request) => {
      const venue = await venueById(request, request.params.id);
      if (venue.status !== "draft") throw new AppError("CONFLICT", "This venue is published already.");
      const shop = await db().businesses.findOne({ _id: venue.businessId });
      const halls = await db().halls.find({ venueId: venue._id, status: { $ne: "removed" } }).toArray();
      const missing = missingOf(venue, halls, shop?.status === "live");
      if (missing.length) throw new AppError("BUSINESS_INCOMPLETE", missing.join(". "), missing.map((message) => ({ path: "body", message })));
      if (!(await isModuleLive(db(), "halls"))) throw new AppError("MODULE_OFF");
      const now = new Date();
      const after = await db().hallVenues.findOneAndUpdate(
        { _id: venue._id, status: "draft" },
        { $set: { status: "live", publishedAt: now, businessName: shop!.name, updatedAt: now } },
        { returnDocument: "after" },
      );
      if (!after) throw new AppError("CONFLICT");
      await audit(request, venue.businessId, "hall_venue.publish", { type: "hall_venue", id: venue._id }, { status: { from: "draft", to: "live" } });
      return ok(request, await view(after));
    },
  );

  app.delete(
    "/venues/:id",
    {
      preHandler: requireVendor,
      schema: {
        tags,
        summary: "Delete a draft venue, with its halls and photos",
        description: "Published venues stay; pause their halls instead.",
        params: IdParams,
        response: { 200: Done, ...Errors },
        security,
      },
    },
    async (request) => {
      const venue = await venueById(request, request.params.id, { editing: false });
      if (venue.status !== "draft") throw new AppError("CONFLICT", "Only drafts can be deleted. Pause its halls instead.");
      if (await db().hallBookings.findOne({ venueId: venue._id }, { projection: { _id: 1 } })) throw new AppError("CONFLICT", "This venue has had bookings, so it stays.");
      const res = await db().hallVenues.deleteOne({ _id: venue._id, status: "draft" });
      if (!res.deletedCount) throw new AppError("CONFLICT");
      const halls = await db().halls.find({ venueId: venue._id }, { projection: { photos: 1 } }).toArray();
      await Promise.all([db().halls.deleteMany({ venueId: venue._id }), db().hallSlots.deleteMany({ venueId: venue._id }), db().hallVisits.deleteMany({ venueId: venue._id })]);
      await Promise.all([...venue.photos, ...halls.flatMap((h) => h.photos)].flatMap(photoKeys).map((key) => app.media.remove(key)));
      await audit(request, venue.businessId, "hall_venue.delete", { type: "hall_venue", id: venue._id }, { name: { from: venue.name, to: null } });
      return ok(request, { done: true as const });
    },
  );

  // Halls.

  /** Bookings still to come must keep the session they're for; the first that wouldn't comes back as a CONFLICT. */
  async function sessionsKept(hall: HallDoc, sessions: HallSessionPrice[] | null) {
    const kept = sessions?.map((s) => s.session) ?? [];
    const upcoming = await db().hallBookings.findOne(
      { hallId: hall._id, status: { $in: ["awaiting_payment", "confirmed"] }, endAt: { $gt: new Date() }, session: { $nin: kept } },
      { sort: { startAt: 1 } },
    );
    if (upcoming) {
      const what = sessions ? `the ${SESSION_NAMES[upcoming.session].toLowerCase()} session` : "the hall";
      throw new AppError("CONFLICT", `${hall.name} has a booking on ${upcoming.day} (#${upcoming.orderNo}) that needs ${what}. Cancel it from the desk first.`);
    }
  }

  app.post(
    "/venues/:id/halls",
    {
      preHandler: [requireVendor, idempotent],
      config: { rateLimit: { max: 120, timeWindow: 60 * 60_000 } },
      schema: {
        tags,
        summary: "Add a hall to the venue",
        description: "Its capacity and the sessions it's booked in, each with its times, price and an optional Saturday and Sunday price.",
        params: IdParams,
        body: HallBody,
        response: { 201: VendorVenueOne, ...Errors },
        security,
      },
    },
    async (request, reply) => {
      const venue = await venueById(request, request.params.id);
      const settings = await settingsOf();
      const existing = await db().halls.find({ venueId: venue._id, status: { $ne: "removed" } }, { projection: { order: 1 } }).toArray();
      if (existing.length >= settings.maxHalls) throw new AppError("CONFLICT", `A venue can have up to ${count(settings.maxHalls, "hall")}.`);
      const doc: HallDoc = {
        _id: new ObjectId(),
        venueId: venue._id,
        businessId: venue.businessId,
        vendorId: venue.vendorId,
        ...shapeHall(request.body, null),
        photos: [],
        order: Math.max(0, ...existing.map((h) => h.order)) + 1,
        ...stamp(),
      };
      await db().halls.insertOne(doc);
      await audit(request, venue.businessId, "hall.create", { type: "hall", id: doc._id }, { name: { from: null, to: doc.name } });
      await refreshVenue(db(), venue._id);
      return reply.status(201).send(ok(request, await reread(venue._id)));
    },
  );

  app.patch(
    "/halls/:id",
    {
      preHandler: requireVendor,
      config: { rateLimit: { max: 120, timeWindow: 60 * 60_000 } },
      schema: {
        tags,
        summary: "Change a hall: name, capacity, sessions and prices, or pause it",
        description:
          "Bookings already made keep their price and times. A session can't be dropped while a booking still to come is for it. Pausing stops new bookings; existing ones stay.",
        params: IdParams,
        body: UpdateHallBody,
        response: { 200: VendorVenueOne, ...Errors },
        security,
      },
    },
    async (request) => {
      const { hall, venue } = await ownedHall(request, request.params.id);
      const shaped = shapeHall({ ...hallFieldsOf(hall), ...request.body } as HallFields, hall);
      const diff = diffOf(hall as unknown as Record<string, unknown>, shaped as unknown as Record<string, unknown>);
      if (!Object.keys(diff).length) return ok(request, await view(venue));
      if (diff.sessions) await sessionsKept(hall, shaped.sessions);
      await db().halls.updateOne({ _id: hall._id }, { $set: { ...shaped, updatedAt: new Date() } });
      const dropped = hall.sessions.filter((s) => !shaped.sessions.some((x) => x.session === s.session)).map((s) => s.session);
      if (dropped.length) await db().hallSlots.deleteMany({ hallId: hall._id, status: "blocked", session: { $in: dropped } });
      await audit(request, venue.businessId, "hall.update", { type: "hall", id: hall._id }, diff);
      if (shaped.name !== hall.name) await db().hallBookings.updateMany({ hallId: hall._id, status: { $ne: "cancelled" } }, { $set: { hallName: shaped.name } });
      await refreshVenue(db(), venue._id);
      return ok(request, await reread(venue._id));
    },
  );

  app.delete(
    "/halls/:id",
    {
      preHandler: requireVendor,
      schema: {
        tags,
        summary: "Remove a hall",
        description: "Not while it has bookings still to come: cancel them from the desk first. Its blocked dates go with it.",
        params: IdParams,
        response: { 200: VendorVenueOne, ...Errors },
        security,
      },
    },
    async (request) => {
      const { hall, venue } = await ownedHall(request, request.params.id);
      await sessionsKept(hall, null);
      const now = new Date();
      const used = await db().hallBookings.findOne({ hallId: hall._id }, { projection: { _id: 1 } });
      if (used) await db().halls.updateOne({ _id: hall._id }, { $set: { status: "removed", updatedAt: now } });
      else {
        await db().halls.deleteOne({ _id: hall._id });
        await Promise.all(hall.photos.flatMap(photoKeys).map((key) => app.media.remove(key)));
      }
      await db().hallSlots.deleteMany({ hallId: hall._id, status: "blocked" });
      await audit(request, venue.businessId, "hall.delete", { type: "hall", id: hall._id }, { name: { from: hall.name, to: null } });
      await refreshVenue(db(), venue._id);
      return ok(request, await reread(venue._id));
    },
  );

  app.post(
    "/halls/:id/photos",
    {
      preHandler: requireVendor,
      config: { rateLimit: { max: 60, timeWindow: 60 * 60_000 } },
      schema: {
        tags,
        summary: "Add a photo to a hall",
        description: `Send the image itself with Content-Type image/jpeg, image/png or image/webp, up to 8 MB. Up to ${MAX_PHOTOS}.`,
        consumes: ["image/jpeg", "image/png", "image/webp"],
        params: IdParams,
        response: { 200: VendorVenueOne, ...Errors },
        security,
      },
    },
    async (request) => {
      const { hall, venue } = await ownedHall(request, request.params.id);
      const full = `A hall has up to ${MAX_PHOTOS} photos. Remove one first.`;
      if (hall.photos.length >= MAX_PHOTOS) throw new AppError("CONFLICT", full);
      const photo = await savePhoto(request.body, "halls-media", hall._id);
      const res = await db().halls.updateOne(
        { _id: hall._id, [`photos.${MAX_PHOTOS - 1}`]: { $exists: false } },
        { $push: { photos: photo }, $set: { updatedAt: new Date() } },
      );
      if (!res.modifiedCount) {
        await Promise.all(photoKeys(photo).map((key) => app.media.remove(key)));
        throw new AppError("CONFLICT", full);
      }
      return ok(request, await reread(venue._id));
    },
  );

  app.delete(
    "/halls/:id/photos/:photoId",
    {
      preHandler: requireVendor,
      schema: { tags, summary: "Remove a photo from a hall", params: PhotoParams, response: { 200: VendorVenueOne, ...Errors }, security },
    },
    async (request) => {
      const { hall, venue } = await ownedHall(request, request.params.id);
      const photo = hall.photos.find((p) => p.id === request.params.photoId);
      if (!photo) throw new AppError("NOT_FOUND", "Photo not found.");
      await db().halls.updateOne({ _id: hall._id }, { $pull: { photos: { id: photo.id } }, $set: { updatedAt: new Date() } });
      await Promise.all(photoKeys(photo).map((key) => app.media.remove(key)));
      return ok(request, await reread(venue._id));
    },
  );

  // Packages and add-ons, kept on the venue.

  app.post(
    "/venues/:id/packages",
    {
      preHandler: [requireVendor, idempotent],
      config: { rateLimit: { max: 120, timeWindow: 60 * 60_000 } },
      schema: {
        tags,
        summary: "Add a package: the hall alone, or catering by the plate",
        description: "Catering is charged for the guests or `minPlates`, whichever is more. Bookings keep the package as it was when booked.",
        params: IdParams,
        body: PackageBody,
        response: { 201: VendorVenueOne, ...Errors },
        security,
      },
    },
    async (request, reply) => {
      const venue = await venueById(request, request.params.id);
      const settings = await settingsOf();
      if (venue.packages.length >= settings.maxPackages) throw new AppError("CONFLICT", `A venue can have up to ${count(settings.maxPackages, "package")}.`);
      const pkg: HallPackage = { id: new ObjectId(), ...shapePackage(request.body, null), order: Math.max(0, ...venue.packages.map((p) => p.order)) + 1 };
      await db().hallVenues.updateOne({ _id: venue._id }, { $push: { packages: pkg }, $set: { updatedAt: new Date() } });
      await audit(request, venue.businessId, "hall_package.create", { type: "hall_venue", id: venue._id }, { package: { from: null, to: pkg.name } });
      return reply.status(201).send(ok(request, await reread(venue._id)));
    },
  );

  app.patch(
    "/packages/:id",
    {
      preHandler: requireVendor,
      config: { rateLimit: { max: 120, timeWindow: 60 * 60_000 } },
      schema: {
        tags,
        summary: "Change a package, or pause it",
        description: "Bookings already made keep the package as it was.",
        params: IdParams,
        body: UpdatePackageBody,
        response: { 200: VendorVenueOne, ...Errors },
        security,
      },
    },
    async (request) => {
      const id = new ObjectId(request.params.id);
      const venue = await owned(request, { "packages.id": id });
      const before = venue.packages.find((p) => p.id.equals(id))!;
      const shaped = shapePackage({ ...packageFieldsOf(before), ...request.body } as PackageFields, before);
      const diff = diffOf(before as unknown as Record<string, unknown>, shaped as unknown as Record<string, unknown>);
      if (!Object.keys(diff).length) return ok(request, await view(venue));
      await db().hallVenues.updateOne({ _id: venue._id, "packages.id": id }, { $set: { "packages.$": { ...before, ...shaped }, updatedAt: new Date() } });
      await audit(request, venue.businessId, "hall_package.update", { type: "hall_venue", id: venue._id }, diff);
      return ok(request, await reread(venue._id));
    },
  );

  app.delete(
    "/packages/:id",
    {
      preHandler: requireVendor,
      schema: { tags, summary: "Remove a package", description: "Bookings already made keep it.", params: IdParams, response: { 200: VendorVenueOne, ...Errors }, security },
    },
    async (request) => {
      const id = new ObjectId(request.params.id);
      const venue = await owned(request, { "packages.id": id });
      const before = venue.packages.find((p) => p.id.equals(id))!;
      await db().hallVenues.updateOne({ _id: venue._id }, { $pull: { packages: { id } }, $set: { updatedAt: new Date() } });
      await audit(request, venue.businessId, "hall_package.delete", { type: "hall_venue", id: venue._id }, { package: { from: before.name, to: null } });
      return ok(request, await reread(venue._id));
    },
  );

  app.post(
    "/venues/:id/add-ons",
    {
      preHandler: [requireVendor, idempotent],
      config: { rateLimit: { max: 120, timeWindow: 60 * 60_000 } },
      schema: {
        tags,
        summary: "Add an add-on at a flat price: decoration, a DJ, rooms",
        description: "Once per booking. Bookings keep the add-on as it was when booked.",
        params: IdParams,
        body: AddOnBody,
        response: { 201: VendorVenueOne, ...Errors },
        security,
      },
    },
    async (request, reply) => {
      const venue = await venueById(request, request.params.id);
      const settings = await settingsOf();
      if (venue.addOns.length >= settings.maxAddOns) throw new AppError("CONFLICT", `A venue can have up to ${count(settings.maxAddOns, "add-on")}.`);
      const addOn: HallAddOn = { id: new ObjectId(), ...shapeAddOn(request.body, null), order: Math.max(0, ...venue.addOns.map((a) => a.order)) + 1 };
      await db().hallVenues.updateOne({ _id: venue._id }, { $push: { addOns: addOn }, $set: { updatedAt: new Date() } });
      await audit(request, venue.businessId, "hall_add_on.create", { type: "hall_venue", id: venue._id }, { addOn: { from: null, to: addOn.name } });
      return reply.status(201).send(ok(request, await reread(venue._id)));
    },
  );

  app.patch(
    "/add-ons/:id",
    {
      preHandler: requireVendor,
      config: { rateLimit: { max: 120, timeWindow: 60 * 60_000 } },
      schema: {
        tags,
        summary: "Change an add-on, or pause it",
        description: "Bookings already made keep the add-on as it was.",
        params: IdParams,
        body: UpdateAddOnBody,
        response: { 200: VendorVenueOne, ...Errors },
        security,
      },
    },
    async (request) => {
      const id = new ObjectId(request.params.id);
      const venue = await owned(request, { "addOns.id": id });
      const before = venue.addOns.find((a) => a.id.equals(id))!;
      const shaped = shapeAddOn({ ...addOnFieldsOf(before), ...request.body } as AddOnFields, before);
      const diff = diffOf(before as unknown as Record<string, unknown>, shaped as unknown as Record<string, unknown>);
      if (!Object.keys(diff).length) return ok(request, await view(venue));
      await db().hallVenues.updateOne({ _id: venue._id, "addOns.id": id }, { $set: { "addOns.$": { ...before, ...shaped }, updatedAt: new Date() } });
      await audit(request, venue.businessId, "hall_add_on.update", { type: "hall_venue", id: venue._id }, diff);
      return ok(request, await reread(venue._id));
    },
  );

  app.delete(
    "/add-ons/:id",
    {
      preHandler: requireVendor,
      schema: { tags, summary: "Remove an add-on", description: "Bookings already made keep it.", params: IdParams, response: { 200: VendorVenueOne, ...Errors }, security },
    },
    async (request) => {
      const id = new ObjectId(request.params.id);
      const venue = await owned(request, { "addOns.id": id });
      const before = venue.addOns.find((a) => a.id.equals(id))!;
      await db().hallVenues.updateOne({ _id: venue._id }, { $pull: { addOns: { id } }, $set: { updatedAt: new Date() } });
      await audit(request, venue.businessId, "hall_add_on.delete", { type: "hall_venue", id: venue._id }, { addOn: { from: before.name, to: null } });
      return ok(request, await reread(venue._id));
    },
  );
};

export default hallsManage;
