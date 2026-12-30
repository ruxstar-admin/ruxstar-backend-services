import { Type, type TSchema } from "typebox";
import { DateTime, Envelope, ListEnvelope, Paise, Strict } from "../../contracts/common.js";
import { GroceryRules } from "../ruxstar/contracts.js";
import { ConsoleStoreDetail, DESCRIPTION_MAX, GroceryUnit, PlaceOrderBody, ProductsQuery, LowStockAt, OwnDelivery, productAboutInput, Diet, ShopSetupBody, ShopSetupView, StoreDetail, TITLE_MAX } from "../shop/contracts.js";
import { MAX_PRICE, MAX_STOCK } from "../shop/rules.js";

const Nullable = <T extends TSchema>(schema: T, options?: { description: string }) => Type.Union([schema, Type.Null()], options);
const Clock = Type.String({ pattern: "^([01][0-9]|2[0-3]):[0-5][0-9]$", description: "HH:MM, India time" });
const Day = Type.String({ pattern: "^[0-9]{4}-[0-9]{2}-[0-9]{2}$", description: "YYYY-MM-DD, India time" });
const Category = Type.String({ pattern: "^[a-z][a-z0-9_]{1,29}$", description: "A key from GET /v1/grocery/categories" });

export const GroceryRulesOne = Envelope(Strict({ ...GroceryRules.properties, commissionBps: Type.Integer(), platformFee: Paise }));
export const GroceryCategoryList = ListEnvelope(Strict({ key: Type.String(), label: Type.String() }));

export const StartersOne = Envelope(
  Strict({
    groups: Type.Array(
      Strict({
        key: Type.String(),
        label: Type.String(),
        items: Type.Array(Strict({ title: Type.String(), category: Type.String(), perishable: Type.Boolean(), diet: Diet, ingredients: Type.Array(Type.String()) })),
      }),
    ),
    ingredients: Type.Array(Type.String(), { description: "Common ingredients, to pick from" }),
  }),
);

// Delivery slots and ASAP.

const SlotFields = {
  day: Type.Integer({ minimum: 0, maximum: 6, description: "0 is Sunday" }),
  start: Clock,
  end: Type.String({ pattern: "^([01][0-9]|2[0-3]):[0-5][0-9]$", description: "HH:MM; before `start` runs past midnight" }),
  capacity: Type.Integer({ minimum: 1, maximum: 500, description: "Orders the store takes in it" }),
};
export const WeeklySlot = Strict({ id: Type.String(), ...SlotFields });
const Hours = Strict({ from: Clock, to: Clock }, { description: "When ASAP orders are taken, while the store is open; `to` before `from` runs past midnight" });

export const GroceryDelivery = Strict({
  slots: Type.Array(WeeklySlot, { description: "The store's week of delivery windows" }),
  cutoffMinutes: Type.Integer({ description: "A slot stops taking orders this long before it starts" }),
  asap: Type.Boolean({ description: "Takes orders to deliver as soon as possible" }),
  hours: Hours,
});

/** The console's view of one store, shop or grocery. */
export const ConsoleStoreOne = Envelope(
  Strict({ ...ConsoleStoreDetail.properties, grocery: Nullable(GroceryDelivery, { description: "A grocery store's delivery windows and ASAP; null for local shops" }) }),
);

export const SlotOptionView = Strict({
  slotId: Type.String(),
  date: Day,
  start: Clock,
  end: Clock,
  startAt: DateTime,
  endAt: DateTime,
  closesAt: DateTime,
  left: Type.Integer({ description: "Places left; 0 is full" }),
});
export const SlotsOne = Envelope(
  Strict({
    asap: Strict({ offered: Type.Boolean(), now: Type.Boolean({ description: "An ASAP order can be placed now" }), whyNot: Nullable(Type.String()) }),
    slots: Type.Array(SlotOptionView, { description: "Today's and the next days' slots that haven't closed, soonest first, full ones included" }),
  }),
);
export const SlotPickBody = Type.Union(
  [Strict({ kind: Type.Literal("slot"), slotId: Type.String({ minLength: 1, maxLength: 40 }), date: Day }), Strict({ kind: Type.Literal("asap") })],
  { description: "Deliveries only: a slot from /{id}/slots, or ASAP when the store offers it" },
);

// Customers.

export const GroceryProductsQuery = Strict({ ...ProductsQuery.properties, category: Type.Optional(Category) });
export const GroceryStoreOne = Envelope(
  Strict({
    ...StoreDetail.properties,
    grocery: Strict({
      asap: Type.Boolean({ description: "Takes ASAP orders" }),
      asapNow: Type.Boolean({ description: "An ASAP order can be placed now" }),
      hours: Hours,
      cutoffMinutes: Type.Integer(),
      slots: Type.Integer({ description: "Delivery slots in its week; the dates and places are at /{id}/slots" }),
    }),
  }),
);
export const GroceryPlaceOrderBody = Strict(
  { ...PlaceOrderBody.properties, slot: Type.Optional(SlotPickBody) },
  { description: "Delivery needs `address`, in the store's city, and `slot`" },
);

// The owner's setup and products.

export const GrocerySetupBody = Strict(
  {
    ...ShopSetupBody.properties,
    slots: Type.Optional(
      Type.Array(Strict({ id: Type.Optional(Type.String({ minLength: 1, maxLength: 40, description: "Keep a slot's id to keep orders in it" })), ...SlotFields }), {
        maxItems: 200,
        description: "The whole week, replacing what's there; up to the rules' `maxSlots`. Slots on one day can't overlap",
      }),
    ),
    cutoffMinutes: Type.Optional(Type.Integer({ minimum: 0, maximum: 24 * 60 })),
    asap: Type.Optional(Type.Boolean()),
    hours: Type.Optional(Hours),
  },
  { minProperties: 1, description: "At least one of delivery and pickup stays on" },
);
export const GrocerySetupOne = Envelope(
  Strict({
    ...ShopSetupView.properties,
    ownDelivery: OwnDelivery,
    lowStockAt: LowStockAt,
    returnDays: Type.Integer({ description: "Ruxstar's return days for non-perishables, when returns are on" }),
    ...GroceryDelivery.properties,
  }),
);

const PackInput = Strict({
  quantity: Type.Number({ exclusiveMinimum: 0, maximum: 100_000, description: "500 with g is 500 g; 6 with pc is a pack of 6" }),
  unit: GroceryUnit,
  price: Type.Integer({ minimum: 100, maximum: MAX_PRICE, description: "Paise, at least ₹1" }),
  mrp: Type.Optional(Nullable(Type.Integer({ minimum: 100, maximum: MAX_PRICE }))),
  stock: Type.Integer({ minimum: 0, maximum: MAX_STOCK }),
  sku: Type.Optional(Nullable(Type.String({ maxLength: 40 }))),
});
const groceryProductFields = {
  title: Type.String({ minLength: 2, maxLength: TITLE_MAX }),
  description: Type.Optional(Nullable(Type.String({ maxLength: DESCRIPTION_MAX }))),
  category: Category,
  perishable: Type.Boolean({ description: "Fresh or perishable: never returnable" }),
  packs: Type.Array(PackInput, { minItems: 1, maxItems: 20, description: "Each pack size sold, with its price and stock; up to the rules' `maxPacks`" }),
  hsn: Type.Optional(Nullable(Type.String({ pattern: "^[0-9]{4,8}$", description: "For invoices; the category's HSN when left out" }))),
  gstRateBps: Type.Optional(Nullable(Type.Integer({ minimum: 0, maximum: 2800, description: "Overrides the category's GST rate, in basis points" }))),
  status: Type.Optional(Type.Union([Type.Literal("live"), Type.Literal("hidden")], { description: "Default live" })),
  ...productAboutInput,
};
export const GroceryProductBody = Strict(groceryProductFields);
export const GroceryUpdateProductBody = Type.Partial(GroceryProductBody, {
  additionalProperties: false,
  minProperties: 1,
  description: "Sending `packs` replaces them, stock included; a pack keeps its id by its size",
});
