import type { FastifyPluginAsyncTypebox } from "@fastify/type-provider-typebox";
import { ObjectId } from "mongodb";
import { Type } from "typebox";
import { Envelope, Errors, Strict } from "../../contracts/common.js";
import { requireDatabase } from "../../platform/context.js";
import type { BusinessDoc, BusinessVisitDoc } from "../../platform/db.js";
import { ok } from "../../platform/envelope.js";
import { addDays, dayOf, weekdayOf } from "../coaching/rules.js";
import { GROCERY_CATEGORIES } from "../shop/rules.js";
import { requireVendor } from "./businesses.js";

const security: Record<string, string[]>[] = [{ bearer: [] }, { cookie: [] }];

const DAYS = 28;
/** Below these, a number could point at one shop or one person, so nothing is shown. */
const MIN_OTHER_SHOPS = 3;
const MIN_PEOPLE = 10;
const MAX_SHOPS = 500;
const LOW_STOCK = 5;

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"] as const;
const PARTS = [
  { key: "morning", from: 5 },
  { key: "afternoon", from: 12 },
  { key: "evening", from: 17 },
  { key: "night", from: 22 },
] as const;
const IST_MS = 5.5 * 60 * 60_000;

/** "Saturday evening", in India. After midnight still counts as that day's night. */
export function peakSlot(at: Date): string {
  const hour = new Date(at.getTime() + IST_MS).getUTCHours();
  const day = hour < PARTS[0].from ? addDays(dayOf(at), -1) : dayOf(at);
  const part = [...PARTS].reverse().find((p) => hour >= p.from)?.key ?? "night";
  return `${WEEKDAYS[weekdayOf(day)]} ${part}`;
}

/** The time most different people looked, or null when too few did to say. */
export function busiest(visits: Pick<BusinessVisitDoc, "device" | "userId" | "firstAt">[]): { when: string; share: number } | null {
  const slots = new Map<string, Set<string>>();
  const all = new Set<string>();
  for (const v of visits) {
    const who = v.userId?.toHexString() ?? v.device;
    const slot = peakSlot(v.firstAt);
    all.add(who);
    slots.set(slot, (slots.get(slot) ?? new Set()).add(who));
  }
  const top = [...slots].sort((a, b) => b[1].size - a[1].size || (a[0] < b[0] ? -1 : 1))[0];
  return top && top[1].size >= MIN_PEOPLE ? { when: top[0], share: Math.round((top[1].size / all.size) * 100) } : null;
}

const NOUN: Record<BusinessDoc["module"], string> = {
  pod: "print shops",
  events: "event organisers",
  coaching: "classes",
  stays: "PGs and hostels",
  turf: "sports grounds",
  shop: "shops",
  gigs: "freelancers",
  salon: "salons",
  clinic: "clinics",
  halls: "function halls",
  gym: "gyms",
  grocery: "grocery stores",
};

/** When people look and what they buy near a vendor's businesses, added up so no shop or customer can be picked out. */
const demand: FastifyPluginAsyncTypebox = async (app) => {
  const db = () => requireDatabase(app.db);

  /** The other live businesses of the same kind in the same city. */
  const othersLike = (shop: BusinessDoc) =>
    db()
      .businesses.find(
        { module: shop.module, status: "live", "location.city": shop.location!.city, ownerId: { $ne: shop.ownerId }, suspension: { $exists: false } },
        { projection: { _id: 1, ownerId: 1 } },
      )
      .limit(MAX_SHOPS)
      .toArray();

  async function topCategory(ids: ObjectId[], shop: BusinessDoc, since: Date) {
    const rows = await db()
      .shopOrders.aggregate<{ _id: string; people: number }>([
        { $match: { businessId: { $in: ids }, createdAt: { $gte: since }, "payment.paidAt": { $type: "date" } } },
        { $unwind: "$lines" },
        { $lookup: { from: db().shopProducts.collectionName, localField: "lines.productId", foreignField: "_id", as: "product", pipeline: [{ $project: { "grocery.category": 1 } }] } },
        { $group: { _id: { category: { $first: "$product.grocery.category" }, who: "$customerId" } } },
        { $group: { _id: "$_id.category", people: { $sum: 1 } } },
        { $match: { _id: { $type: "string" }, people: { $gte: MIN_PEOPLE } } },
        { $sort: { people: -1, _id: 1 } },
        { $limit: 1 },
      ])
      .toArray();
    const label = GROCERY_CATEGORIES.find((c) => c.key === rows[0]?._id)?.label;
    if (!label) return null;
    const low = await db().shopProducts.countDocuments({ businessId: shop._id, status: "live", "grocery.category": rows[0]!._id, variants: { $elemMatch: { stock: { $lte: LOW_STOCK } } } });
    return { label, low };
  }

  app.get(
    "/demand",
    {
      preHandler: requireVendor,
      schema: {
        tags: ["vendor"],
        summary: "When people look and what they buy near your businesses",
        description:
          "The last four weeks, added up. Nothing is said about fewer than 10 people, or an area with fewer than 3 other owners, and no customer or shop is ever named. " +
          "Empty when there is too little to say.",
        querystring: Strict({ business: Type.Optional(Type.String({ pattern: "^[0-9a-f]{24}$" })) }),
        response: {
          200: Envelope(
            Strict({
              tips: Type.Array(
                Strict({ business: Strict({ id: Type.String(), name: Type.String() }), title: Type.String(), detail: Type.String({ description: "What they could do about it" }) }),
              ),
            }),
          ),
          ...Errors,
        },
        security,
      },
    },
    async (request) => {
      const { business } = request.query;
      const from = addDays(dayOf(new Date()), 1 - DAYS);
      const shops = await db()
        .businesses.find({ ownerId: request.auth!.userId, status: "live", ...(business ? { _id: new ObjectId(business) } : {}) })
        .sort({ createdAt: 1 })
        .limit(5)
        .toArray();
      const tips = await Promise.all(
        shops.map(async (shop) => {
          const me = { id: shop._id.toHexString(), name: shop.name };
          const out: { business: typeof me; title: string; detail: string }[] = [];
          const looks = (ids: ObjectId[]) =>
            db().businessVisits.find({ businessId: { $in: ids }, day: { $gte: from } }, { projection: { device: 1, userId: 1, firstAt: 1 } }).limit(20_000).toArray();
          const others = shop.location ? await othersLike(shop) : [];
          // Several shops of one owner are one source, so owners are counted, not shops.
          const enough = new Set(others.map((o) => o.ownerId.toHexString())).size >= MIN_OTHER_SHOPS;
          const ids = others.map((o) => o._id);
          const [mine, area, category] = await Promise.all([
            looks([shop._id]).then(busiest),
            enough ? looks(ids).then(busiest) : null,
            enough && shop.module === "grocery" ? topCategory(ids, shop, new Date(Date.parse(`${from}T00:00:00+05:30`))) : null,
          ]);
          if (mine) out.push({ business: me, title: `Your page is busiest on ${mine.when}`, detail: "Have what sells best ready then, and start offers a day before." });
          if (area && area.when !== mine?.when) {
            out.push({ business: me, title: `People in ${shop.location!.city} look at ${NOUN[shop.module]} most on ${area.when}`, detail: "Be open then. An offer for that time can bring in new customers." });
          }
          if (category) {
            out.push({
              business: me,
              title: `${category.label} sells most in ${shop.location!.city}`,
              detail: category.low ? `${category.low} of your items in it ${category.low === 1 ? "is" : "are"} low or out of stock.` : "Keep it in stock.",
            });
          }
          return out;
        }),
      );
      return ok(request, { tips: tips.flat() });
    },
  );
};

export default demand;
