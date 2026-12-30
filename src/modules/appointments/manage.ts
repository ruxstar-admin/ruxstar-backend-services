import { randomUUID } from "node:crypto";
import type { FastifyPluginAsyncTypebox } from "@fastify/type-provider-typebox";
import type { FastifyRequest } from "fastify";
import { ObjectId, type WithId } from "mongodb";
import type { Static } from "typebox";
import { Errors } from "../../contracts/common.js";
import { actorOf, diffOf, writeAudit } from "../../platform/audit.js";
import { requireDatabase } from "../../platform/context.js";
import { stamp, type ApptHours, type ApptModule, type ApptPlaceDoc, type ApptServiceDoc, type ApptStaffDoc, type BusinessPhoto } from "../../platform/db.js";
import { ok, page } from "../../platform/envelope.js";
import { AppError } from "../../platform/errors.js";
import { idempotent } from "../../platform/idempotency.js";
import { isModuleLive } from "../../platform/module-switch.js";
import { Done } from "../social/contracts.js";
import { toPostPhoto } from "../social/photos.js";
import { ownedBy, photoKeys, requireVendor } from "../vendor/businesses.js";
import {
  CreatePlaceBody,
  IdParams,
  PhotoParams,
  ServiceBody,
  StaffBody,
  UpdatePlaceBody,
  UpdateServiceBody,
  UpdateStaffBody,
  VendorPlaceList,
  VendorPlaceOne,
} from "./contracts.js";
import { changeStaff, fitsWindow, refreshPlace } from "./orders.js";
import { apptSettings, CATEGORIES, MAX_PHOTOS, WORDS, type ApptSettings } from "./rules.js";
import { minutesOf, whenText } from "./times.js";
import { missingOf, vendorPlaceView } from "./views.js";

const security: Record<string, string[]>[] = [{ bearer: [] }, { cookie: [] }];
const invalid = (path: string, message: string) => new AppError("VALIDATION_FAILED", message, [{ path, message }]);
const upper = (s: string) => `${s[0]!.toUpperCase()}${s.slice(1)}`;

type PlaceFields = Static<typeof CreatePlaceBody>;
type ServiceFields = Static<typeof ServiceBody>;
type StaffFields = Static<typeof StaffBody>;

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

/**
 * A salon or clinic business's places, with their services and staff. One plugin per module, mounted in the vendor
 * routes under /salon and /clinic. Only the owner sets them up.
 */
export function apptManage(module: ApptModule): FastifyPluginAsyncTypebox {
  const words = WORDS[module];
  const Place = upper(words.place);
  const Staff = upper(words.staff);
  const tags = ["vendor"];

  return async (app) => {
    const db = () => requireDatabase(app.db);
    const settingsOf = () => apptSettings(db(), module);

    async function business(request: FastifyRequest, id: string | ObjectId) {
      const doc = await db().businesses.findOne(ownedBy(new ObjectId(id), request.auth!.userId));
      if (!doc) throw new AppError("NOT_FOUND", "Business not found.");
      if (doc.module !== module) throw new AppError("CONFLICT", `${upper(words.places)} are for ${module === "salon" ? "salon and spa" : "clinic and hospital"} businesses.`);
      return doc;
    }
    async function owned(request: FastifyRequest, id: string | ObjectId, { editing = true } = {}) {
      const doc = await db().apptPlaces.findOne({ _id: new ObjectId(id), module, vendorId: request.auth!.userId });
      if (!doc) throw new AppError("NOT_FOUND", `${Place} not found.`);
      if (editing) {
        const shop = await db().businesses.findOne({ _id: doc.businessId }, { projection: { suspension: 1 } });
        if (shop?.suspension) throw new AppError("BUSINESS_SUSPENDED");
        if (doc.status === "removed") throw new AppError("CONFLICT", `Ruxstar took this ${words.place} down.`);
      }
      return doc;
    }
    async function ownedService(request: FastifyRequest, id: string) {
      const service = await db().apptServices.findOne({ _id: new ObjectId(id), module, vendorId: request.auth!.userId, status: { $ne: "removed" } });
      if (!service) throw new AppError("NOT_FOUND", `${upper(words.service)} not found.`);
      return { service, place: await owned(request, service.placeId) };
    }
    async function ownedStaff(request: FastifyRequest, id: string) {
      const staff = await db().apptStaff.findOne({ _id: new ObjectId(id), module, vendorId: request.auth!.userId, status: { $ne: "removed" } });
      if (!staff) throw new AppError("NOT_FOUND", `${Staff} not found.`);
      return { staff, place: await owned(request, staff.placeId) };
    }
    const view = async (place: WithId<ApptPlaceDoc>) => vendorPlaceView(db(), place, await settingsOf());
    const reread = async (id: ObjectId) => view((await db().apptPlaces.findOne({ _id: id }))!);
    const audit = (request: FastifyRequest, businessId: ObjectId, action: string, target: { type: string; id: ObjectId }, diff: Record<string, { from: unknown; to: unknown }>) =>
      writeAudit(db(), { actor: actorOf(request), scope: { module, businessId }, action, target, diff, ip: request.ip });

    function refundsOf(body: PlaceFields["refunds"], rules: ApptSettings, before: ApptPlaceDoc["refunds"] | null): ApptPlaceDoc["refunds"] {
      const refunds = body ?? before ?? { fullHours: rules.refundFullHours, halfHours: rules.refundHalfHours };
      if (refunds.fullHours < rules.minFullHours || refunds.fullHours > rules.maxFullHours) {
        throw invalid("body/refunds/fullHours", `The full refund must start between ${rules.minFullHours} and ${rules.maxFullHours} hours before the appointment.`);
      }
      if (refunds.halfHours > refunds.fullHours) throw invalid("body/refunds/halfHours", "The partial refund must start nearer the appointment than the full refund.");
      return { fullHours: refunds.fullHours, halfHours: refunds.halfHours };
    }

    function shapePlace(body: PlaceFields, rules: ApptSettings, before: ApptPlaceDoc | null) {
      if (module === "clinic" && body.audience) throw invalid("body/audience", "Clinics don't set who they serve.");
      if (module === "salon" && body.registration) throw invalid("body/registration", "Salons don't have a registration number.");
      const buffer = body.bufferMinutes ?? before?.bufferMinutes ?? 0;
      if (buffer > rules.maxBufferMinutes) throw invalid("body/bufferMinutes", `Keep up to ${rules.maxBufferMinutes} minutes free after each appointment.`);
      const venue = { address: body.venue.address.trim(), city: body.venue.city.trim(), pincode: body.venue.pincode ?? null, point: body.venue.point ?? null };
      return {
        name: body.name.trim(),
        description: body.description?.trim() || null,
        venue,
        city: venue.city.toLowerCase(),
        amenities: body.amenities ?? before?.amenities ?? [],
        hours: hoursOf(body.hours, "body/hours"),
        bufferMinutes: buffer,
        refunds: refundsOf(body.refunds, rules, before?.refunds ?? null),
        changeHours: body.changeHours ?? null,
        audience: module === "salon" ? (body.audience ?? null) : null,
        registration: module === "clinic" ? body.registration?.trim() || null : null,
      };
    }
    const placeFieldsOf = (doc: ApptPlaceDoc): PlaceFields => ({
      name: doc.name,
      description: doc.description,
      venue: doc.venue,
      amenities: doc.amenities,
      hours: doc.hours,
      bufferMinutes: doc.bufferMinutes,
      refunds: doc.refunds,
      changeHours: doc.changeHours ?? null,
      audience: doc.audience,
      registration: doc.registration,
    });

    async function shapeService(body: ServiceFields, place: ApptPlaceDoc, before: ApptServiceDoc | null) {
      if (!CATEGORIES[module].some((c) => c.key === body.category)) throw invalid("body/category", "Pick a category from the list.");
      const staffIds = (body.staffIds ?? before?.staffIds.map((id) => id.toHexString()) ?? []).map((id) => new ObjectId(id));
      if (staffIds.length) {
        const found = await db().apptStaff.countDocuments({ _id: { $in: staffIds }, placeId: place._id, status: { $ne: "removed" } });
        if (found !== staffIds.length) throw invalid("body/staffIds", `Pick ${words.staffs} of this ${words.place}.`);
      }
      return {
        name: body.name.trim(),
        description: body.description?.trim() || null,
        category: body.category,
        minutes: body.minutes,
        price: body.price,
        staffIds,
        status: body.status ?? (before?.status === "paused" ? ("paused" as const) : ("live" as const)),
      } satisfies Partial<ApptServiceDoc>;
    }
    const serviceFieldsOf = (doc: ApptServiceDoc): ServiceFields => ({
      name: doc.name,
      description: doc.description,
      category: doc.category,
      minutes: doc.minutes,
      price: doc.price,
      staffIds: doc.staffIds.map((id) => id.toHexString()),
      status: doc.status === "live" ? "live" : "paused",
    });

    const shapeStaff = (body: StaffFields, before: ApptStaffDoc | null) =>
      ({
        name: body.name.trim(),
        title: body.title?.trim() || null,
        about: body.about?.trim() || null,
        hours: hoursOf(body.hours, "body/hours"),
        seats: body.seats ?? 1,
        status: body.status ?? (before?.status === "paused" ? ("paused" as const) : ("live" as const)),
      }) satisfies Partial<ApptStaffDoc>;
    const staffFieldsOf = (doc: ApptStaffDoc): StaffFields => ({
      name: doc.name,
      title: doc.title,
      about: doc.about,
      hours: doc.hours,
      seats: doc.seats ?? 1,
      status: doc.status === "live" ? "live" : "paused",
    });

    /** Appointments still to come must stay inside the new hours; the first that wouldn't comes back as a CONFLICT. */
    async function hoursFit(placeHours: ApptHours[], staff: Pick<ApptStaffDoc, "_id" | "name" | "hours">[]) {
      const upcoming = await db()
        .apptBookings.find({ staffId: { $in: staff.map((p) => p._id) }, status: { $in: ["awaiting_payment", "confirmed"] }, endAt: { $gt: new Date() } })
        .sort({ startAt: 1 })
        .toArray();
      const misfit = upcoming.find((b) => !fitsWindow({ hours: placeHours }, staff.find((p) => p._id.equals(b.staffId))!, b.startAt, b.minutes));
      if (misfit) {
        throw new AppError("CONFLICT", `${misfit.staffName} has an appointment ${whenText(misfit.startAt, misfit.endAt)} that wouldn't fit the new hours. Cancel it from the desk first.`);
      }
    }

    app.get(
      "/businesses/:id/places",
      {
        preHandler: requireVendor,
        schema: { tags, summary: `A business's ${words.places}, oldest first, with their ${words.service}s and ${words.staffs}`, params: IdParams, response: { 200: VendorPlaceList, ...Errors }, security },
      },
      async (request) => {
        const shop = await business(request, request.params.id);
        const docs = await db().apptPlaces.find({ businessId: shop._id, module }).sort({ createdAt: 1 }).limit(100).toArray();
        const settings = await settingsOf();
        return page(request, await Promise.all(docs.map((p) => vendorPlaceView(db(), p, settings))), null);
      },
    );

    app.post(
      "/businesses/:id/places",
      {
        preHandler: [requireVendor, idempotent],
        config: { rateLimit: { max: 30, timeWindow: 60 * 60_000 } },
        schema: {
          tags,
          summary: `Make a ${words.place} as a draft`,
          description: `Add photos, ${words.staffs} and ${words.service}s next, then publish it. Refund hours default to Ruxstar's and must be within GET /v1/${module}/rules' limits.`,
          params: IdParams,
          body: CreatePlaceBody,
          response: { 201: VendorPlaceOne, ...Errors },
          security,
        },
      },
      async (request, reply) => {
        const shop = await business(request, request.params.id);
        if (shop.suspension) throw new AppError("BUSINESS_SUSPENDED");
        if (!(await isModuleLive(db(), module))) throw new AppError("MODULE_OFF");
        const settings = await settingsOf();
        if ((await db().apptPlaces.countDocuments({ businessId: shop._id, status: { $ne: "removed" } })) >= settings.maxPlaces) {
          throw new AppError("CONFLICT", `A business can have up to ${settings.maxPlaces} ${words.places}.`);
        }
        const doc: ApptPlaceDoc = {
          _id: new ObjectId(),
          module,
          businessId: shop._id,
          vendorId: shop.ownerId,
          businessName: shop.name,
          ...shapePlace(request.body, settings, null),
          photos: [],
          categories: [],
          priceFrom: null,
          status: "draft",
          publishedAt: null,
          removal: null,
          ...stamp(),
        };
        await db().apptPlaces.insertOne(doc);
        await audit(request, shop._id, "appt_place.create", { type: "appt_place", id: doc._id }, { name: { from: null, to: doc.name } });
        return reply.status(201).send(ok(request, await view(doc)));
      },
    );

    app.get(
      "/places/:id",
      {
        preHandler: requireVendor,
        schema: { tags, summary: `One of your ${words.places}, with what it needs to publish`, params: IdParams, response: { 200: VendorPlaceOne, ...Errors }, security },
      },
      async (request) => ok(request, await view(await owned(request, request.params.id, { editing: false }))),
    );

    app.patch(
      "/places/:id",
      {
        preHandler: requireVendor,
        config: { rateLimit: { max: 60, timeWindow: 60 * 60_000 } },
        schema: {
          tags,
          summary: `Change a ${words.place}'s details, hours, buffer or refund hours`,
          description: "New refund hours apply to appointments booked from now. New hours must keep every appointment still to come.",
          params: IdParams,
          body: UpdatePlaceBody,
          response: { 200: VendorPlaceOne, ...Errors },
          security,
        },
      },
      async (request) => {
        const before = await owned(request, request.params.id);
        const shaped = shapePlace({ ...placeFieldsOf(before), ...request.body } as PlaceFields, await settingsOf(), before);
        const diff = diffOf({ changeHours: null, ...before } as unknown as Record<string, unknown>, shaped as unknown as Record<string, unknown>);
        if (!Object.keys(diff).length) return ok(request, await view(before));
        if (diff.hours) await hoursFit(shaped.hours, await db().apptStaff.find({ placeId: before._id, status: { $ne: "removed" } }).toArray());
        const after = await db().apptPlaces.findOneAndUpdate({ _id: before._id }, { $set: { ...shaped, updatedAt: new Date() } }, { returnDocument: "after" });
        await audit(request, before.businessId, "appt_place.update", { type: "appt_place", id: before._id }, diff);
        if (after!.name !== before.name) {
          await db().apptBookings.updateMany({ placeId: before._id, status: { $ne: "cancelled" } }, { $set: { placeName: after!.name } });
        }
        return ok(request, await view(after!));
      },
    );

    app.post(
      "/places/:id/photos",
      {
        preHandler: requireVendor,
        config: { rateLimit: { max: 60, timeWindow: 60 * 60_000 } },
        schema: {
          tags,
          summary: `Add a photo to the ${words.place}`,
          description: `Send the image itself with Content-Type image/jpeg, image/png or image/webp, up to 8 MB. Up to ${MAX_PHOTOS}; the first is the cover.`,
          consumes: ["image/jpeg", "image/png", "image/webp"],
          params: IdParams,
          response: { 200: VendorPlaceOne, ...Errors },
          security,
        },
      },
      async (request) => {
        const place = await owned(request, request.params.id);
        const full_ = `A ${words.place} has up to ${MAX_PHOTOS} photos. Remove one first.`;
        if (place.photos.length >= MAX_PHOTOS) throw new AppError("CONFLICT", full_);
        if (!Buffer.isBuffer(request.body) || request.body.length === 0) throw new AppError("PHOTO_INVALID");
        const { full, smaller } = await toPostPhoto(request.body);
        const id = randomUUID();
        const base = `${module}-media/${app.config.env}/${place._id.toHexString()}/${id}`;
        const save = async (file: typeof full, suffix: string) => {
          const key = `${base}${suffix}.webp`;
          return { key, url: await app.media.save(key, file.data), width: file.width, height: file.height };
        };
        const [saved, ...copies] = await Promise.all([save(full, ""), ...smaller.map((file) => save(file, `-${file.width}w`))]);
        const photo: BusinessPhoto = { id, ...saved!, smaller: copies };
        const after = await db().apptPlaces.findOneAndUpdate(
          { _id: place._id, [`photos.${MAX_PHOTOS - 1}`]: { $exists: false } },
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
      "/places/:id/photos/:photoId",
      {
        preHandler: requireVendor,
        schema: { tags, summary: `Remove a photo from the ${words.place}`, description: `A published ${words.place} keeps at least one.`, params: PhotoParams, response: { 200: VendorPlaceOne, ...Errors }, security },
      },
      async (request) => {
        const place = await owned(request, request.params.id);
        const photo = place.photos.find((p) => p.id === request.params.photoId);
        if (!photo) throw new AppError("NOT_FOUND", "Photo not found.");
        if (place.status === "live" && place.photos.length === 1) throw new AppError("CONFLICT", `A published ${words.place} needs a photo. Add another first.`);
        const after = await db().apptPlaces.findOneAndUpdate({ _id: place._id }, { $pull: { photos: { id: photo.id } }, $set: { updatedAt: new Date() } }, { returnDocument: "after" });
        await Promise.all(photoKeys(photo).map((key) => app.media.remove(key)));
        return ok(request, await view(after!));
      },
    );

    app.post(
      "/places/:id/publish",
      {
        preHandler: [requireVendor, idempotent],
        schema: {
          tags,
          summary: `Put a draft ${words.place} up for bookings`,
          description: `Needs the business published, a photo, opening hours, a ${words.staff} with working hours and a ${words.service} taking bookings${module === "clinic" ? ", and the registration number" : ""}. Everything missing comes back at once.`,
          params: IdParams,
          response: { 200: VendorPlaceOne, ...Errors },
          security,
        },
      },
      async (request) => {
        const place = await owned(request, request.params.id);
        if (place.status !== "draft") throw new AppError("CONFLICT", `This ${words.place} is published already.`);
        const shop = await db().businesses.findOne({ _id: place.businessId });
        const [services, staff] = await Promise.all([
          db().apptServices.find({ placeId: place._id, status: { $ne: "removed" } }).toArray(),
          db().apptStaff.find({ placeId: place._id, status: { $ne: "removed" } }).toArray(),
        ]);
        const missing = missingOf(place, services, staff, shop?.status === "live");
        if (missing.length) throw new AppError("BUSINESS_INCOMPLETE", missing.join(". "), missing.map((message) => ({ path: "body", message })));
        if (!(await isModuleLive(db(), module))) throw new AppError("MODULE_OFF");
        const now = new Date();
        const after = await db().apptPlaces.findOneAndUpdate(
          { _id: place._id, status: "draft" },
          { $set: { status: "live", publishedAt: now, businessName: shop!.name, updatedAt: now } },
          { returnDocument: "after" },
        );
        if (!after) throw new AppError("CONFLICT");
        await audit(request, place.businessId, "appt_place.publish", { type: "appt_place", id: place._id }, { status: { from: "draft", to: "live" } });
        return ok(request, await view(after));
      },
    );

    app.delete(
      "/places/:id",
      {
        preHandler: requireVendor,
        schema: {
          tags,
          summary: `Delete a draft ${words.place}, with its ${words.service}s, ${words.staffs} and photos`,
          description: `Published ${words.places} stay; pause their ${words.service}s instead.`,
          params: IdParams,
          response: { 200: Done, ...Errors },
          security,
        },
      },
      async (request) => {
        const place = await owned(request, request.params.id, { editing: false });
        if (place.status !== "draft") throw new AppError("CONFLICT", `Only drafts can be deleted. Pause its ${words.service}s instead.`);
        if (await db().apptBookings.findOne({ placeId: place._id }, { projection: { _id: 1 } })) throw new AppError("CONFLICT", `This ${words.place} has had appointments, so it stays.`);
        const res = await db().apptPlaces.deleteOne({ _id: place._id, status: "draft" });
        if (!res.deletedCount) throw new AppError("CONFLICT");
        await Promise.all([db().apptServices.deleteMany({ placeId: place._id }), db().apptStaff.deleteMany({ placeId: place._id }), db().apptSlots.deleteMany({ placeId: place._id })]);
        await Promise.all(place.photos.flatMap(photoKeys).map((key) => app.media.remove(key)));
        await audit(request, place.businessId, "appt_place.delete", { type: "appt_place", id: place._id }, { name: { from: place.name, to: null } });
        return ok(request, { done: true as const });
      },
    );

    // Staff.

    app.post(
      "/places/:id/staff",
      {
        preHandler: [requireVendor, idempotent],
        config: { rateLimit: { max: 120, timeWindow: 60 * 60_000 } },
        schema: {
          tags,
          summary: `Add a ${words.staff} to the ${words.place}`,
          description: `A name and working hours customers book against; not a Ruxstar account. Only the part of their hours inside the ${words.place}'s can be booked.`,
          params: IdParams,
          body: StaffBody,
          response: { 201: VendorPlaceOne, ...Errors },
          security,
        },
      },
      async (request, reply) => {
        const place = await owned(request, request.params.id);
        const settings = await settingsOf();
        const existing = await db().apptStaff.find({ placeId: place._id, status: { $ne: "removed" } }, { projection: { order: 1 } }).toArray();
        if (existing.length >= settings.maxStaff) throw new AppError("CONFLICT", `A ${words.place} can have up to ${settings.maxStaff} ${words.staffs}.`);
        const doc: ApptStaffDoc = {
          _id: new ObjectId(),
          placeId: place._id,
          module,
          businessId: place.businessId,
          vendorId: place.vendorId,
          ...shapeStaff(request.body, null),
          order: Math.max(0, ...existing.map((p) => p.order)) + 1,
          ...stamp(),
        };
        await db().apptStaff.insertOne(doc);
        await audit(request, place.businessId, "appt_staff.create", { type: "appt_staff", id: doc._id }, { name: { from: null, to: doc.name } });
        return reply.status(201).send(ok(request, await reread(place._id)));
      },
    );

    app.patch(
      "/staff/:id",
      {
        preHandler: requireVendor,
        config: { rateLimit: { max: 120, timeWindow: 60 * 60_000 } },
        schema: {
          tags,
          summary: `Change a ${words.staff}: name, title, hours, or pause them`,
          description: "New hours must keep every appointment still to come with them. Pausing stops new bookings; existing ones stay.",
          params: IdParams,
          body: UpdateStaffBody,
          response: { 200: VendorPlaceOne, ...Errors },
          security,
        },
      },
      async (request) => {
        const { staff, place } = await ownedStaff(request, request.params.id);
        const shaped = shapeStaff({ ...staffFieldsOf(staff), ...request.body } as StaffFields, staff);
        const diff = diffOf({ seats: 1, ...staff } as unknown as Record<string, unknown>, shaped as unknown as Record<string, unknown>);
        if (!Object.keys(diff).length) return ok(request, await view(place));
        if (diff.hours) await hoursFit(place.hours, [{ _id: staff._id, name: staff.name, hours: shaped.hours }]);
        await changeStaff(db(), staff, shaped);
        await audit(request, place.businessId, "appt_staff.update", { type: "appt_staff", id: staff._id }, diff);
        if (shaped.name !== staff.name) {
          await db().apptBookings.updateMany({ staffId: staff._id, status: { $ne: "cancelled" } }, { $set: { staffName: shaped.name } });
        }
        return ok(request, await reread(place._id));
      },
    );

    app.delete(
      "/staff/:id",
      {
        preHandler: requireVendor,
        schema: {
          tags,
          summary: `Remove a ${words.staff}`,
          description: `Not while they have appointments still to come: cancel them from the desk first. Their future blocked time goes with them, and ${words.service}s stop listing them.`,
          params: IdParams,
          response: { 200: VendorPlaceOne, ...Errors },
          security,
        },
      },
      async (request) => {
        const { staff, place } = await ownedStaff(request, request.params.id);
        const now = new Date();
        const upcoming = await db().apptBookings.countDocuments({ staffId: staff._id, status: { $in: ["awaiting_payment", "confirmed"] }, endAt: { $gt: now } });
        if (upcoming) throw new AppError("CONFLICT", `${staff.name} has ${upcoming === 1 ? "an appointment" : `${upcoming} appointments`} still to come. Cancel ${upcoming === 1 ? "it" : "them"} first.`);
        const used = await db().apptBookings.findOne({ staffId: staff._id }, { projection: { _id: 1 } });
        if (used) await db().apptStaff.updateOne({ _id: staff._id }, { $set: { status: "removed", updatedAt: now } });
        else await db().apptStaff.deleteOne({ _id: staff._id });
        await db().apptSlots.deleteMany({ staffId: staff._id, status: "blocked" });
        await db().apptServices.updateMany({ placeId: place._id, staffIds: staff._id }, { $pull: { staffIds: staff._id }, $set: { updatedAt: now } });
        await audit(request, place.businessId, "appt_staff.delete", { type: "appt_staff", id: staff._id }, { name: { from: staff.name, to: null } });
        return ok(request, await reread(place._id));
      },
    );

    // Services.

    app.post(
      "/places/:id/services",
      {
        preHandler: [requireVendor, idempotent],
        config: { rateLimit: { max: 120, timeWindow: 60 * 60_000 } },
        schema: {
          tags,
          summary: `Add a ${words.service} to the ${words.place}`,
          description: `Categories come from GET /v1/${module}/categories. \`staffIds\` limits who does it; leave it out for every ${words.staff}.`,
          params: IdParams,
          body: ServiceBody,
          response: { 201: VendorPlaceOne, ...Errors },
          security,
        },
      },
      async (request, reply) => {
        const place = await owned(request, request.params.id);
        const settings = await settingsOf();
        const existing = await db().apptServices.find({ placeId: place._id, status: { $ne: "removed" } }, { projection: { order: 1 } }).toArray();
        if (existing.length >= settings.maxServices) throw new AppError("CONFLICT", `A ${words.place} can have up to ${settings.maxServices} ${words.service}s.`);
        const doc: ApptServiceDoc = {
          _id: new ObjectId(),
          placeId: place._id,
          module,
          businessId: place.businessId,
          vendorId: place.vendorId,
          ...(await shapeService(request.body, place, null)),
          order: Math.max(0, ...existing.map((s) => s.order)) + 1,
          ...stamp(),
        };
        await db().apptServices.insertOne(doc);
        await audit(request, place.businessId, "appt_service.create", { type: "appt_service", id: doc._id }, { name: { from: null, to: doc.name } });
        await refreshPlace(db(), place._id);
        return reply.status(201).send(ok(request, await reread(place._id)));
      },
    );

    app.patch(
      "/services/:id",
      {
        preHandler: requireVendor,
        config: { rateLimit: { max: 120, timeWindow: 60 * 60_000 } },
        schema: {
          tags,
          summary: `Change a ${words.service}: name, category, length, price, who does it, or pause it`,
          description: "Appointments already booked keep what they paid and how long they take.",
          params: IdParams,
          body: UpdateServiceBody,
          response: { 200: VendorPlaceOne, ...Errors },
          security,
        },
      },
      async (request) => {
        const { service, place } = await ownedService(request, request.params.id);
        const shaped = await shapeService({ ...serviceFieldsOf(service), ...request.body } as ServiceFields, place, service);
        const diff = diffOf(service as unknown as Record<string, unknown>, shaped as unknown as Record<string, unknown>);
        if (!Object.keys(diff).length) return ok(request, await view(place));
        await db().apptServices.updateOne({ _id: service._id }, { $set: { ...shaped, updatedAt: new Date() } });
        await audit(request, place.businessId, "appt_service.update", { type: "appt_service", id: service._id }, diff);
        await refreshPlace(db(), place._id);
        return ok(request, await reread(place._id));
      },
    );

    app.delete(
      "/services/:id",
      {
        preHandler: requireVendor,
        schema: {
          tags,
          summary: `Remove a ${words.service}`,
          description: "Appointments already booked for it stay.",
          params: IdParams,
          response: { 200: VendorPlaceOne, ...Errors },
          security,
        },
      },
      async (request) => {
        const { service, place } = await ownedService(request, request.params.id);
        const used = await db().apptBookings.findOne({ "services.id": service._id }, { projection: { _id: 1 } });
        if (used) await db().apptServices.updateOne({ _id: service._id }, { $set: { status: "removed", updatedAt: new Date() } });
        else await db().apptServices.deleteOne({ _id: service._id });
        await audit(request, place.businessId, "appt_service.delete", { type: "appt_service", id: service._id }, { name: { from: service.name, to: null } });
        await refreshPlace(db(), place._id);
        return ok(request, await reread(place._id));
      },
    );
  };
}
