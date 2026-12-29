import type { FastifyPluginAsyncTypebox } from "@fastify/type-provider-typebox";
import { Type, type Static } from "typebox";
import { Envelope, Errors, Strict } from "../../contracts/common.js";
import { requireRuxstar } from "../../platform/auth.js";
import { requireDatabase } from "../../platform/context.js";
import type { DeliveryJobDoc, PodOrderDoc, ShopOrderDoc } from "../../platform/db.js";
import { ok } from "../../platform/envelope.js";

const DAY_MS = 86_400_000;
/** Of each kind of order, newest first. */
const MAX_ORDERS = 5000;
const Nullable = <T extends Parameters<typeof Type.Union>[0][number]>(schema: T, options = {}) => Type.Union([schema, Type.Null()], options);

const Line = Strict({
  way: Type.Union([Type.Literal("shop"), Type.Literal("team"), Type.Literal("partner"), Type.Literal("courier")], {
    description: "`shop`: delivered without a trip. `team`: the shop's own person. `partner`: a Ruxstar partner. `courier`: a courier company",
  }),
  courier: Nullable(Type.String()),
  automatic: Type.Boolean({ description: "Automatic delivery chose it; false when a person did" }),
  orders: Type.Integer(),
  delivered: Type.Integer(),
  moving: Type.Integer({ description: "Sent, not delivered yet" }),
  other: Type.Integer({ description: "Cancelled after it was sent, or back at the shop" }),
  failures: Type.Integer({ description: "Trips cancelled and courier attempts that failed" }),
  returns: Type.Integer({ description: "Times a parcel came back to the shop" }),
  assignMinutes: Nullable(Type.Integer(), { description: "On average, from ready to a rider accepting it or a courier being booked" }),
  deliveryMinutes: Nullable(Type.Integer(), { description: "On average, from leaving the shop to delivered" }),
  cost: Type.Integer({ description: "Paise paid to partners and couriers" }),
  stars: Nullable(Type.Number(), { description: "Average of the customers' delivery ratings" }),
  ratings: Type.Integer(),
});
const Report = Strict({
  days: Type.Integer(),
  cities: Type.Array(Type.String(), { description: "Every city in these days, for the filter" }),
  orders: Type.Integer({ description: "The lines' orders added up" }),
  lines: Type.Array(Line),
  capped: Type.Boolean({ description: "Too many orders to read; only the newest are counted" }),
});

type AnyOrder = PodOrderDoc | ShopOrderDoc;
type Sum = Omit<Static<typeof Line>, "assignMinutes" | "deliveryMinutes" | "stars"> & { assign: number[]; travel: number[]; starSum: number };

const FIELDS = { status: 1, method: 1, address: 1, timeline: 1, deliveredAt: 1, delivery: 1, courier: 1, shipment: 1, auto: 1, courierCost: 1, deliveryRating: 1 } as const;
const mean = (all: number[]) => (all.length ? Math.round(all.reduce((s, n) => s + n, 0) / all.length / 60_000) : null);
const cityOf = (o: AnyOrder) => (o.address?.city ?? "").trim().toLowerCase();

/** Each order counts once, under whoever had it last. Null: nobody was sent. */
function wayOf(o: AnyOrder, trip: DeliveryJobDoc | undefined): Pick<Sum, "way" | "courier"> | null {
  const booked = o.shipment?.awb && !["cancelled", "failed"].includes(o.shipment.state) ? o.shipment : null;
  const courier = o.courier?.name ?? (booked && (!trip || trip.createdAt < booked.createdAt) ? booked.options[booked.at]?.name : null);
  if (courier) return { way: "courier", courier };
  // A trip that was cancelled before the shop took the order itself isn't who delivered it.
  if (trip && (trip.status !== "cancelled" || !["out_for_delivery", "delivered"].includes(o.status))) return { way: trip.carrier, courier: null };
  return ["out_for_delivery", "delivered"].includes(o.status) ? { way: "shop", courier: null } : null;
}

function add(lines: Map<string, Sum>, o: AnyOrder, trips: DeliveryJobDoc[]) {
  const last = trips.at(-1);
  const way = wayOf(o, last);
  if (!way) return;
  const byCourier = way.way === "courier";
  const automatic = byCourier ? o.shipment?.ranking?.by === "auto" : way.way !== "shop" && Boolean(o.auto && o.auto.tried.includes(way.way as never));
  const key = `${way.way}:${way.courier}:${automatic}`;
  const line = lines.get(key) ?? { ...way, automatic, orders: 0, delivered: 0, moving: 0, other: 0, failures: 0, returns: 0, cost: 0, ratings: 0, starSum: 0, assign: [], travel: [] };
  lines.set(key, line);

  const steps = o.timeline as { status: string; at: Date }[];
  const at = (status: string) => steps.findLast((t) => t.status === status)?.at;
  const ready = steps.find((t) => t.status === "ready" || t.status === "packed")?.at;
  const taken = byCourier ? (o.courier?.at ?? o.shipment?.createdAt) : last?.timeline.find((t) => t.status === "accepted")?.at;
  const left = at("out_for_delivery");
  const back = steps.filter((t, i) => (t.status === "ready" || t.status === "packed") && steps[i - 1]?.status === "out_for_delivery").length;

  line.orders += 1;
  if (o.status === "delivered") line.delivered += 1;
  else if (o.status === "out_for_delivery" || (last && last.status !== "cancelled") || (byCourier && o.courier)) line.moving += 1;
  else line.other += 1;
  line.failures += trips.filter((t) => t.status === "cancelled").length + (o.shipment?.failed?.attempt ?? 0);
  line.returns += back;
  line.cost += (o.courierCost ?? 0) + trips.filter((t) => t.carrier === "partner" && t.status === "delivered").reduce((s, t) => s + t.pay, 0);
  if (ready && taken && way.way !== "shop") line.assign.push(Math.max(0, taken.getTime() - ready.getTime()));
  if (left && o.status === "delivered" && o.deliveredAt) line.travel.push(Math.max(0, o.deliveredAt.getTime() - left.getTime()));
  if (o.deliveryRating) {
    line.ratings += 1;
    line.starSum += o.deliveryRating.stars;
  }
}

/** How each way of delivering did, by city: the console's delivery report. */
const deliveryReport: FastifyPluginAsyncTypebox = async (app) => {
  app.get(
    "/delivery-report",
    {
      preHandler: requireRuxstar("orders.view"),
      config: { rateLimit: { max: 30, timeWindow: 60_000 } },
      schema: {
        tags: ["ruxstar"],
        summary: "How riders, couriers and shops did: time, success, failures, cost and returns",
        description: "Print, shop and grocery orders placed in the last `days` days that somebody was sent for. Each counts once, under whoever had it last. A report only.",
        querystring: Strict({
          days: Type.Optional(Type.Integer({ minimum: 1, maximum: 90, default: 30 })),
          city: Type.Optional(Type.String({ maxLength: 60, description: "The customer's city" })),
        }),
        response: { 200: Envelope(Report), ...Errors },
        security: [{ bearer: [] }, { cookie: [] }] as Record<string, string[]>[],
      },
    },
    async (request) => {
      const db = requireDatabase(app.db);
      const days = request.query.days ?? 30;
      const filter = { createdAt: { $gte: new Date(Date.now() - days * DAY_MS) }, method: { $ne: "pickup" as const } };
      const [print, shop] = await Promise.all([
        db.podOrders.find(filter, { projection: FIELDS }).sort({ createdAt: -1 }).limit(MAX_ORDERS).toArray(),
        db.shopOrders.find(filter, { projection: FIELDS }).sort({ createdAt: -1 }).limit(MAX_ORDERS).toArray(),
      ]);
      const all: AnyOrder[] = [...print, ...shop];
      const trips = new Map<string, DeliveryJobDoc[]>();
      const jobs = db.deliveryJobs.find({ orderId: { $in: all.filter((o) => o.delivery).map((o) => o._id) } }, { projection: { orderId: 1, carrier: 1, status: 1, timeline: 1, pay: 1, createdAt: 1 } }).sort({ createdAt: 1 });
      for await (const job of jobs) {
        const id = job.orderId.toHexString();
        trips.set(id, [...(trips.get(id) ?? []), job]);
      }
      const city = request.query.city?.trim().toLowerCase();
      const cities = new Set<string>();
      const sums = new Map<string, Sum>();
      for (const o of all) {
        const mine = trips.get(o._id.toHexString()) ?? [];
        if (!wayOf(o, mine.at(-1))) continue;
        if (cityOf(o)) cities.add(cityOf(o));
        if (!city || cityOf(o) === city) add(sums, o, mine);
      }
      const lines = [...sums.values()]
        .sort((a, b) => b.orders - a.orders || a.way.localeCompare(b.way))
        .map(({ assign, travel, starSum, ...line }) => ({ ...line, assignMinutes: mean(assign), deliveryMinutes: mean(travel), stars: line.ratings ? Math.round((starSum / line.ratings) * 10) / 10 : null }));
      return ok(request, { days, cities: [...cities].sort(), orders: lines.reduce((s, l) => s + l.orders, 0), lines, capped: print.length === MAX_ORDERS || shop.length === MAX_ORDERS });
    },
  );
};

export default deliveryReport;
