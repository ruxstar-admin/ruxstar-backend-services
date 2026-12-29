import type { ObjectId } from "mongodb";
import { Type, type Static } from "typebox";
import { DateTime, Strict } from "../../contracts/common.js";
import type { Database, PodOrderDoc, ShopOrderDoc } from "../../platform/db.js";
import { AppError } from "../../platform/errors.js";
import { openUntil } from "../reviews/reviews.js";

/** How the delivery went, apart from any review of the shop or its products. The customer and the Ruxstar team see it. */
export const DeliveryRatingBody = Strict({
  stars: Type.Integer({ minimum: 1, maximum: 5 }),
  text: Type.Optional(Type.Union([Type.String({ maxLength: 500 }), Type.Null()])),
});
export const deliveryRatingFields = {
  deliveryRating: Type.Optional(Type.Union([Strict({ stars: Type.Integer(), text: Type.Union([Type.String(), Type.Null()]) }), Type.Null()], { description: "The customer's own rating of the delivery" })),
  rateDeliveryUntil: Type.Optional(Type.Union([DateTime, Type.Null()], { description: "The delivery can be rated, or the rating changed, until then. Null: not now" })),
};

type Rated = Pick<PodOrderDoc, "deliveredAt" | "deliveryRating"> & { status: string; method?: string | undefined };
const until = (o: Rated) => (o.status === "delivered" && o.deliveredAt && o.method !== "pickup" ? openUntil(o.deliveredAt) : null);

export const deliveryRatingView = (o: Rated) => ({
  deliveryRating: o.deliveryRating ? { stars: o.deliveryRating.stars, text: o.deliveryRating.text } : null,
  rateDeliveryUntil: until(o)?.toISOString() ?? null,
});

/** Keeps one rating for an order: sending it again changes it. */
export async function rateDelivery<T extends PodOrderDoc | ShopOrderDoc>(db: Database, kind: "print" | "shop", order: T, by: ObjectId, body: Static<typeof DeliveryRatingBody>): Promise<T> {
  if (!until(order)) {
    throw new AppError("ORDER_STATE", order.method === "pickup" ? "You collected this order, so there is no delivery to rate." : order.status === "delivered" ? "Ratings close 30 days after delivery." : "You can rate the delivery once it's delivered.");
  }
  const deliveryRating = { stars: body.stars, text: body.text?.trim() || null, at: order.deliveryRating?.at ?? new Date() };
  const filter = { _id: order._id, customerId: by, status: "delivered" as const };
  const res = kind === "print" ? await db.podOrders.updateOne(filter, { $set: { deliveryRating } }) : await db.shopOrders.updateOne(filter, { $set: { deliveryRating } });
  if (!res.matchedCount) throw new AppError("ORDER_STATE");
  return { ...order, deliveryRating };
}
