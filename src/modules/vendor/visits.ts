import type { FastifyPluginAsyncTypebox } from "@fastify/type-provider-typebox";
import { ObjectId } from "mongodb";
import { Type } from "typebox";
import { Envelope, Errors, ObjectIdString, Strict } from "../../contracts/common.js";
import { signedInIfPossible } from "../../platform/auth.js";
import { requireDatabase } from "../../platform/context.js";
import type { BusinessVisitDoc } from "../../platform/db.js";
import { ok } from "../../platform/envelope.js";
import { dayOf } from "../coaching/rules.js";
import { requireVendor } from "./businesses.js";
import { BusinessParams } from "./contracts.js";
import { purchasesOf } from "./purchases.js";
import { Day, daysIn, dayRange, PeriodQuery, periodOf } from "./sales.js";

const security: Record<string, string[]>[] = [{ bearer: [] }, { cookie: [] }];

const Visits = {
  views: Type.Integer({ description: "Times the page was opened" }),
  visitors: Type.Integer({ description: "Different people or devices" }),
  buyers: Type.Integer({ description: "Visitors who bought after visiting, in the same days" }),
};

/** How often a business's public page is opened, and whether that led to a sale. */
const visits: FastifyPluginAsyncTypebox = async (app) => {
  const db = () => requireDatabase(app.db);

  app.post(
    "/businesses/:id/visit",
    {
      preHandler: signedInIfPossible,
      config: { rateLimit: { max: 60, timeWindow: 60_000 } },
      schema: {
        tags: ["vendor"],
        summary: "Count one opening of a live business's public page",
        description: "No sign-in needed. `device` is a random code the website or app made for this device. The owner's own visits aren't counted.",
        params: BusinessParams,
        body: Strict({ device: Type.String({ pattern: "^[0-9a-f]{32}$" }) }),
        response: { 200: Envelope(Strict({ done: Type.Literal(true) })), ...Errors },
      },
    },
    async (request) => {
      const userId = request.auth?.userId ?? null;
      const shop = await db().businesses.findOne({ _id: new ObjectId(request.params.id), status: "live" }, { projection: { ownerId: 1 } });
      if (shop && !userId?.equals(shop.ownerId)) {
        const now = new Date();
        await db().businessVisits.updateOne(
          { businessId: shop._id, day: dayOf(now), device: request.body.device },
          { $inc: { views: 1 }, $set: { at: now, ...(userId ? { userId } : {}) }, $setOnInsert: { _id: new ObjectId(), vendorId: shop.ownerId, firstAt: now } },
          { upsert: true },
        );
      }
      return ok(request, { done: true as const });
    },
  );

  app.get(
    "/visits",
    {
      preHandler: requireVendor,
      schema: {
        tags: ["vendor"],
        summary: "Views, visitors and how many of them bought, for a period",
        description:
          "`since` is the first day Ruxstar counted any visit, or null before that: earlier days have no numbers, which isn't the same as no visits. " +
          "A purchase is one paid for and not refunded in full, at the business visited.",
        querystring: PeriodQuery,
        response: {
          200: Envelope(
            Strict({ from: Day, to: Day, since: Type.Union([Day, Type.Null()]), ...Visits, businesses: Type.Array(Strict({ id: ObjectIdString, name: Type.String(), ...Visits })) }),
          ),
          ...Errors,
        },
        security,
      },
    },
    async (request) => {
      const vendorId = request.auth!.userId;
      const { business } = request.query;
      const { from, to } = periodOf(request.query);
      daysIn(from, to);
      const range = dayRange(from, to)!;
      const [seen, first, shops, bought] = await Promise.all([
        db().businessVisits.find({ vendorId, day: { $gte: from, $lte: to }, ...(business ? { businessId: new ObjectId(business) } : {}) }).toArray(),
        db().businessVisits.findOne({}, { sort: { day: 1 }, projection: { day: 1 } }),
        db().businesses.find({ ownerId: vendorId }, { projection: { name: 1 } }).toArray(),
        purchasesOf(db(), vendorId, { from: range.$gte!, to: range.$lt! }),
      ]);
      // A device that was ever signed in counts as that person, so two devices of one customer are one visitor.
      const people = new Map(seen.filter((v) => v.userId).map((v) => [v.device, v.userId!.toHexString()]));
      const who = (v: BusinessVisitDoc) => people.get(v.device) ?? v.device;
      const count = (list: BusinessVisitDoc[]) => {
        const visitors = new Set(list.map(who));
        const buyers = new Set(
          list.filter((v) => bought.some((p) => p.customer === who(v) && p.business === v.businessId.toHexString() && p.at >= v.firstAt)).map(who),
        );
        return { views: list.reduce((n, v) => n + v.views, 0), visitors: visitors.size, buyers: buyers.size };
      };
      return ok(request, {
        from,
        to,
        since: first?.day ?? null,
        ...count(seen),
        businesses: shops
          .map((b) => ({ id: b._id.toHexString(), name: b.name, ...count(seen.filter((v) => v.businessId.equals(b._id))) }))
          .filter((b) => b.views > 0),
      });
    },
  );
};

export default visits;
