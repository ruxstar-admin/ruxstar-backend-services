import { Type, type Static, type TSchema } from "typebox";
import { DateTime, Envelope, ListEnvelope, ObjectIdString, PageQuery, Paise, Strict } from "../../contracts/common.js";
import { DeliveryStatus, Vehicle } from "../pod/contracts.js";
import { Payout, PayoutMethod, Point } from "../vendor/contracts.js";

const Nullable = <T extends TSchema>(schema: T, options?: { description: string }) => Type.Union([schema, Type.Null()], options);
const Carrier = Type.Union([Type.Literal("team"), Type.Literal("partner")], {
  description: "`team` is someone on the shop's team; `partner` is a Ruxstar delivery partner, paid out of the shop's share",
});

// The shop's side: who delivers an order.

export const DeliveryOptions = Envelope(
  Strict({
    orderStatus: Type.String(),
    canAssign: Type.Boolean({ description: "The order is ready and nobody has it, so a rider can be picked now" }),
    reason: Nullable(Type.String({ description: "Why a rider can't be picked now" })),
    askParcel: Type.Optional(Type.Boolean({ description: "The shop is on Automatic and a courier may take this order, so ask for the parcel's weight and size when it is marked ready" })),
    team: Type.Array(
      Strict({
        placeId: ObjectIdString,
        name: Type.String(),
        avatarUrl: Nullable(Type.String()),
        vehicle: Nullable(Vehicle),
        ready: Type.Boolean({ description: "Delivery verified, so they can take it in the Ruxstar Delivery app" }),
      }),
      { description: 'People on the team with "Deliver orders"' },
    ),
    partner: Strict({
      available: Type.Boolean(),
      reason: Nullable(Type.String({ description: "Why Ruxstar partners can't take this one" })),
      pay: Paise,
      distanceKm: Nullable(Type.Integer()),
      online: Type.Integer({ minimum: 0, description: "Partners online in the shop's city now" }),
    }),
  }),
);

export const AssignBody = Type.Union([
  Strict({ carrier: Type.Literal("team"), placeId: ObjectIdString }),
  Strict({ carrier: Type.Literal("partner") }),
]);

// The rider's side, in the Ruxstar Delivery app.

const Kind = Type.Optional(
  Type.Union([Type.Literal("print"), Type.Literal("shop")], { description: "`print` is a print order; `shop` is a local shop's order" }),
);
const ItemCount = Type.Optional(
  Type.Integer({ minimum: 1, description: "Pieces to carry: a print order's quantity, or every unit across a shop order's lines. Missing when not known" }),
);

const Place = Strict({
  name: Type.String(),
  phone: Nullable(Type.String({ description: "Shown once the job is yours" })),
  line: Nullable(Type.String({ description: "The full address once the job is yours; before that, null" })),
  landmark: Nullable(Type.String({ maxLength: 120, description: "Gate or landmark, once the job is yours; null before that and when there isn't one" })),
  area: Type.String({ description: "City, and the pincode for drops" }),
  point: Nullable(Point),
});

export const Job = Strict({
  id: ObjectIdString,
  orderNo: Type.Integer(),
  kind: Kind,
  carrier: Carrier,
  status: DeliveryStatus,
  shop: Place,
  drop: Place,
  item: Type.String({ description: "What is being carried, for example Business cards × 200" }),
  itemCount: ItemCount,
  distanceKm: Nullable(Type.Integer({ description: "Road km from the shop to the drop" })),
  dropNear: Nullable(Point, { description: "Roughly where the drop is, to about 1 km, for the map before the job is yours" }),
  pay: Paise,
  offerUntil: Nullable(DateTime),
  proof: Type.Boolean({ description: "A photo at the door was added" }),
  cancel: Nullable(Strict({ by: Type.String(), reason: Type.String(), at: DateTime })),
  timeline: Type.Array(Strict({ status: DeliveryStatus, at: DateTime })),
  createdAt: DateTime,
});
export type Job = Static<typeof Job>;
export const JobOne = Envelope(Job);
export const JobList = ListEnvelope(Job);
export const JobParams = Strict({ id: ObjectIdString });
/** The end of the order number written on the package, so the wrong parcel can't be taken. */
export const PickupQuery = Strict({
  package: Type.Optional(Type.String({ pattern: "^[0-9]{4}$", description: "The last 4 digits of the order number on the package. Refused when they don't match" })),
});
export const JobsQuery = Strict({
  ...PageQuery,
  status: Type.Optional(Type.Union([Type.Literal("delivered"), Type.Literal("cancelled")], { description: "Past deliveries only: just the delivered or the cancelled ones" })),
  view: Type.Optional(Type.Union([Type.Literal("active"), Type.Literal("past")], { description: "`active` (the default) is under way" })),
});

export const EmergencyContact = Strict({
  name: Type.String({ minLength: 2, maxLength: 60 }),
  phone: Type.String({ pattern: "^[6-9][0-9]{9}$", description: "10 digits" }),
});

export const Rider = Envelope(
  Strict({
    name: Type.String(),
    avatarUrl: Nullable(Type.String()),
    vehicle: Nullable(Vehicle),
    online: Type.Boolean(),
    city: Nullable(Type.String()),
    partnerOffers: Type.Boolean({ description: "Ruxstar partner offers are on. Offers from shops you deliver for come either way" }),
    active: Nullable(Job, { description: "The job under way; one at a time" }),
    today: Strict({ trips: Type.Integer({ minimum: 0 }), earned: Paise }),
    teams: Type.Array(Strict({ placeId: ObjectIdString, business: Type.String() }), { description: 'Shops where you have "Deliver orders"' }),
    supportPhone: Type.String({ description: "The Ruxstar support team's number for riders, for the emergency button" }),
    emergencyContact: Nullable(EmergencyContact, { description: "Who you chose to call in an emergency. Only you see it" }),
  }),
);

export const EmergencyContactBody = Strict({ contact: Nullable(EmergencyContact, { description: "null removes it" }) });

export const OnlineBody = Strict({
  online: Type.Boolean(),
  point: Type.Optional(Point),
  city: Type.Optional(Type.String({ minLength: 2, maxLength: 60, description: "When the phone's location isn't shared" })),
});

export const HereBody = Strict({ point: Point });

export const RouteQuery = Strict({
  lat: Type.Optional(Type.Number({ minimum: -90, maximum: 90, description: "Where you are, with lng" })),
  lng: Type.Optional(Type.Number({ minimum: -180, maximum: 180, description: "Where you are, with lat" })),
});

const RouteProvider = (description: string) => Type.Union([Type.Literal("google"), Type.Literal("osrm"), Type.Literal("straight")], { description });

export const TripRoute = Envelope(
  Strict({
    legs: Type.Array(
      Strict({
        from: Type.Union([Type.Literal("here"), Type.Literal("shop")]),
        to: Type.Union([Type.Literal("shop"), Type.Literal("drop")]),
        polyline: Type.Array(Type.Array(Type.Number(), { minItems: 2, maxItems: 2 }), { description: "[lat, lng] points along the road" }),
        distanceM: Type.Integer({ minimum: 0 }),
        durationS: Type.Integer({ minimum: 0 }),
        provider: RouteProvider("`straight` is a straight line timed at 20 km/h, when no road route could be found"),
      }),
      { description: "The next leg first. Stops without a pin are left out" },
    ),
    provider: RouteProvider("`straight` when any leg is a straight line, or there are none"),
  }),
);

export const DeliverBody = Strict({ code: Type.String({ pattern: "^[0-9]{4}$", description: "The customer's 4-digit code" }) });
export const RiderCancelBody = Strict({ reason: Type.String({ minLength: 5, maxLength: 300, description: "The shop sees it" }) });

export const Earnings = Envelope(
  Strict({
    balance: Strict({
      available: Type.Integer({ minimum: 0, description: "Paise you can withdraw now" }),
      pending: Type.Integer({ minimum: 0, description: "Paise on hold: each delivery's pay can be withdrawn 48 hours after it" }),
      paidOut: Type.Integer({ minimum: 0, description: "Paise withdrawn to your account so far" }),
    }),
    today: Paise,
    week: Paise,
    trips: Type.Integer({ minimum: 0, description: "Ruxstar partner deliveries, ever" }),
    teamTrips: Type.Integer({ minimum: 0, description: "Deliveries for shops you're on the team of, ever. Their shop pays for these outside Ruxstar" }),
    recent: Type.Array(
      Strict({
        jobId: ObjectIdString,
        orderNo: Type.Integer(),
        kind: Kind,
        itemCount: ItemCount,
        carrier: Carrier,
        shop: Type.String(),
        pay: Paise,
        at: DateTime,
      }),
      { description: "Your deliveries, newest first, up to 20. Team ones have no pay in Ruxstar" },
    ),
    upcoming: Type.Array(
      Strict({
        orderId: ObjectIdString,
        orderNo: Type.Integer(),
        kind: Kind,
        itemCount: ItemCount,
        amount: Paise,
        availableAt: DateTime,
        held: Type.Boolean({ description: "The customer said it never arrived; it waits until Ruxstar settles that" }),
      }),
      { description: "Pay still on hold, soonest first, up to 20" },
    ),
    withdrawal: Strict(
      { minimum: Paise, fee: Paise },
      { description: "The least that can be withdrawn and the fee taken from each withdrawal, both set by Ruxstar on the delivery module" },
    ),
    payoutMethod: Nullable(PayoutMethod),
    payouts: Type.Array(Payout, { description: "Your latest 20 withdrawals" }),
  }),
);

export const RiderStatementQuery = Strict({ ...PageQuery });

const RiderStatementLine = Strict({
  id: ObjectIdString,
  kind: Type.Union([Type.Literal("earned"), Type.Literal("available"), Type.Literal("withdrawal"), Type.Literal("returned")], {
    description:
      "earned: pay for a delivery, on hold for 48 hours. available: the hold ended and it can be withdrawn. " +
      "withdrawal: you withdrew it. returned: a withdrawal failed and came back.",
  }),
  amount: Type.Integer({ description: "Paise; negative for withdrawals" }),
  at: DateTime,
  order: Nullable(Strict({ id: ObjectIdString, orderNo: Type.Integer(), kind: Kind, itemCount: ItemCount }), { description: "Set on delivery lines" }),
  payout: Nullable(Strict({ id: ObjectIdString, to: Type.String() }), { description: "Set on withdrawal lines" }),
});
export type RiderStatementLine = Static<typeof RiderStatementLine>;
export const RiderStatement = ListEnvelope(RiderStatementLine);
