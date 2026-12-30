import type { FastifyPluginAsyncTypebox } from "@fastify/type-provider-typebox";
import { ObjectId, type Filter } from "mongodb";
import { Errors } from "../../contracts/common.js";
import { actorOf } from "../../platform/audit.js";
import { requireRuxstar } from "../../platform/auth.js";
import { onlyMine } from "../../platform/staff-scope.js";
import { requireDatabase } from "../../platform/context.js";
import type { ApptModule, ApptPlaceDoc } from "../../platform/db.js";
import { ok, page } from "../../platform/envelope.js";
import { AppError } from "../../platform/errors.js";
import { idempotent } from "../../platform/idempotency.js";
import { findPage } from "../../platform/pagination.js";
import { ConsolePlaceList, ConsolePlaceOne, ConsolePlacesQuery, IdParams, TakeDownBody, TakeDownResult } from "../appointments/contracts.js";
import { takeDownPlace } from "../appointments/orders.js";
import { apptSettings, WORDS } from "../appointments/rules.js";
import { placeCards, vendorPlaceView } from "../appointments/views.js";
import { escapeRegex } from "../pod/shops.js";

const security: Record<string, string[]>[] = [{ bearer: [] }, { cookie: [] }];

/**
 * Salons and clinics in the console, one plugin per module at /salon/places and /clinic/places. Places go live without
 * review; staff can take one down, which refunds every appointment still to come.
 */
export function apptConsole(module: ApptModule): FastifyPluginAsyncTypebox {
  const words = WORDS[module];
  const Place = `${words.place[0]!.toUpperCase()}${words.place.slice(1)}`;
  return async (app) => {
    const db = () => requireDatabase(app.db);
    const find = async (id: string) => {
      const place = await db().apptPlaces.findOne({ _id: new ObjectId(id), module });
      if (!place) throw new AppError("NOT_FOUND", `${Place} not found.`);
      return place;
    };

    app.get(
      `/${module}/places`,
      {
        preHandler: requireRuxstar("businesses.view", "list"),
        schema: { tags: ["ruxstar"], summary: `Every ${words.place}, newest first`, querystring: ConsolePlacesQuery, response: { 200: ConsolePlaceList, ...Errors }, security },
      },
      async (request) => {
        const { status, q, cursor, limit } = request.query;
        const filter: Filter<ApptPlaceDoc> = { module };
        if (status) filter.status = status;
        if (q?.trim()) {
          const found = { $regex: escapeRegex(q.trim()), $options: "i" };
          filter.$or = [{ name: found }, { businessName: found }];
        }
        Object.assign(filter, await onlyMine(request));
        const { items, nextCursor } = await findPage(db().apptPlaces, { filter, sortField: "createdAt", cursor, limit });
        const cards = await placeCards(db(), items);
        return page(
          request,
          items.map((p, i) => ({
            ...cards[i]!,
            status: p.status,
            vendorId: p.vendorId.toHexString(),
            removal: p.removal ? { reason: p.removal.reason, at: p.removal.at.toISOString() } : null,
            createdAt: p.createdAt.toISOString(),
          })),
          nextCursor,
        );
      },
    );

    app.get(
      `/${module}/places/:id`,
      {
        preHandler: requireRuxstar("businesses.view", { in: "apptPlaces" }),
        schema: { tags: ["ruxstar"], summary: `One ${words.place}, with its ${words.service}s, ${words.staffs} and appointment counts`, params: IdParams, response: { 200: ConsolePlaceOne, ...Errors }, security },
      },
      async (request) => {
        const place = await find(request.params.id);
        const [view, upcoming, total, cancelled] = await Promise.all([
          vendorPlaceView(db(), place, await apptSettings(db(), module), place.status === "removed" ? `Ruxstar took this ${words.place} down.` : "Seen from the console."),
          db().apptBookings.countDocuments({ placeId: place._id, status: "confirmed", endAt: { $gt: new Date() } }),
          db().apptBookings.countDocuments({ placeId: place._id, status: { $ne: "awaiting_payment" } }),
          db().apptBookings.countDocuments({ placeId: place._id, status: "cancelled" }),
        ]);
        return ok(request, { place: view, bookings: { upcoming, total, cancelled } });
      },
    );

    app.post(
      `/${module}/places/:id/take-down`,
      {
        preHandler: [requireRuxstar("businesses.manage", { in: "apptPlaces" }), idempotent],
        schema: {
          tags: ["ruxstar"],
          summary: `Take a ${words.place} down`,
          description:
            "It leaves the listings, and every appointment still to come is cancelled and refunded in full, platform fee included; the owner and customers " +
            "are told why. Appointments already over aren't refunded automatically. It can't be undone.",
          params: IdParams,
          body: TakeDownBody,
          response: { 200: TakeDownResult, ...Errors },
          security,
        },
      },
      async (request) => {
        const place = await find(request.params.id);
        const refunded = await takeDownPlace(app, db(), place, { kind: "staff", actor: actorOf(request), ip: request.ip }, request.body.reason.trim());
        const after = (await db().apptPlaces.findOne({ _id: place._id }))!;
        return ok(request, { place: await vendorPlaceView(db(), after, await apptSettings(db(), module)), refunded });
      },
    );
  };
}
