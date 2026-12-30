import { Type, type Static } from "typebox";
import { ObjectIdString, Paise, Strict } from "../../contracts/common.js";
import { Rating } from "../reviews/contracts.js";
import { ProductCard } from "../shop/contracts.js";

export const OfferAction = Type.Union(
  [
    Type.Literal("buy"),
    Type.Literal("cart"),
    Type.Literal("customize"),
    Type.Literal("enroll"),
    Type.Literal("demo"),
    Type.Literal("rooms"),
    Type.Literal("slot"),
    Type.Literal("hire"),
    Type.Literal("book"),
    Type.Literal("dates"),
    Type.Literal("join"),
  ],
  { description: "The one button a post shows for its item" },
);
export type OfferAction = Static<typeof OfferAction>;

const offerFields = {
  id: Type.String({ description: "The item: a product, course, property, ground, gig, venue, gym or service id; for a print shop, the product's key" }),
  page: ObjectIdString,
  title: Type.String(),
  photo: Type.Union([Strict({ url: Type.String(), width: Type.Integer(), height: Type.Integer() }), Type.Null()]),
  price: Type.Union([Paise, Type.Null()], { description: "The lowest price now" }),
  mrp: Type.Union([Paise, Type.Null()]),
  per: Type.Union([Type.Literal("page"), Type.Literal("unit"), Type.Literal("month"), Type.Literal("night"), Type.Literal("slot"), Type.Literal("session"), Type.Null()]),
  rating: Rating,
  available: Type.Boolean(),
  whyNot: Type.Union([Type.String(), Type.Null()], { description: "Why it can't be bought or booked now" }),
  actions: Type.Array(OfferAction, { description: "The buttons that work for it" }),
  product: Type.Union([ProductCard, Type.Null()], { description: "Local shops and groceries: the product's card, with its choices" }),
};
export const Offer = Strict(offerFields);
export type Offer = Static<typeof Offer>;
/** `page`: the id its public page opens by. */
export const PostOffer = Strict({ ...offerFields, action: OfferAction });
export type PostOffer = Static<typeof PostOffer>;

export const TagBody = Strict({ id: Type.String({ minLength: 1, maxLength: 60, pattern: "^[a-z0-9_-]+$" }), action: OfferAction });

export const OffersQuery = Strict({ q: Type.Optional(Type.String({ minLength: 1, maxLength: 60 })) });

export const SeenBody = Strict({
  device: Type.String({ pattern: "^[0-9a-f]{32}$" }),
  what: Type.Union([Type.Literal("view"), Type.Literal("product"), Type.Literal("shop")], { description: "The post was seen, its item was opened, or its shop was" }),
  posts: Type.Array(ObjectIdString, { minItems: 1, maxItems: 20, uniqueItems: true }),
});

export const PostStats = Strict({
  since: Type.String({ format: "date-time", description: "When the post went up, or when Ruxstar started counting, if later" }),
  views: Type.Integer({ description: "People or devices that saw it" }),
  productClicks: Type.Integer(),
  shopVisits: Type.Integer(),
  orders: Type.Integer({ description: "Orders and bookings at this business within 7 days of the customer opening it from this post. Each counts once, for the last post they opened; refunded in full, not at all" }),
  earned: Paise,
  conversion: Type.Union([Type.Integer(), Type.Null()], { description: "Customers who bought, as a percent of the people who opened the item or shop. Null before anyone did" }),
});
