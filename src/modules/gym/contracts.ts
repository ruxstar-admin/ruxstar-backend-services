import { Type, type Static, type TSchema } from "typebox";
import { DateTime, Envelope, ListEnvelope, ObjectIdString, PageQuery, Paise, Strict } from "../../contracts/common.js";
import { Hours } from "../appointments/contracts.js";
import { AppliedCoupon, Offer } from "../coupons/contracts.js";
import { InvoiceRefs } from "../invoices/contracts.js";
import { Rating, ReviewEligibility } from "../reviews/contracts.js";
import { GymRules } from "../ruxstar/contracts.js";
import { Point } from "../vendor/contracts.js";
import { FACILITIES, MAX_PRICE, PLAN_KINDS } from "./rules.js";

const Nullable = <T extends TSchema>(schema: T, options?: { description: string }) => Type.Union([schema, Type.Null()], options);

export const NAME_MAX = 80;
export const DESCRIPTION_MAX = 2000;

const Day = Type.String({ format: "date", pattern: "^\\d{4}-\\d{2}-\\d{2}$", description: "YYYY-MM-DD, in India" });
const Reason = Type.String({ minLength: 5, maxLength: 300, description: "The member is told" });
const Business = Strict({ id: ObjectIdString, name: Type.String() });
const Photo = Strict({ id: Type.String(), url: Type.String(), width: Type.Integer(), height: Type.Integer() });
const GymStatus = Type.Union([Type.Literal("draft"), Type.Literal("live"), Type.Literal("suspended")], { description: "suspended: by the Ruxstar team" });

export const Facility = Type.Union(
  [
    Type.Literal("cardio"),
    Type.Literal("weights"),
    Type.Literal("crossfit"),
    Type.Literal("functional"),
    Type.Literal("yoga"),
    Type.Literal("zumba"),
    Type.Literal("pilates"),
    Type.Literal("martial_arts"),
    Type.Literal("swimming_pool"),
    Type.Literal("steam_sauna"),
    Type.Literal("personal_training"),
    Type.Literal("diet_counselling"),
    Type.Literal("lockers"),
    Type.Literal("showers"),
    Type.Literal("air_conditioning"),
    Type.Literal("parking"),
    Type.Literal("wifi"),
  ],
  { description: "A key from GET /facilities" },
);
const FacilityView = Strict({ key: Type.String(), name: Type.String() });
export const PlanKind = Type.Union(
  [Type.Literal("month_1"), Type.Literal("month_3"), Type.Literal("month_6"), Type.Literal("month_12"), Type.Literal("day_pass"), Type.Literal("trial")],
  { description: "month_1, month_3, month_6 and month_12 run by the calendar from the start date; day_pass is one day; trial is a few days, once per member and gym" },
);

const Venue = Strict({
  address: Type.String({ minLength: 5, maxLength: 300 }),
  city: Type.String({ minLength: 2, maxLength: 60 }),
  pincode: Type.Optional(Nullable(Type.String({ pattern: "^[1-9][0-9]{5}$" }))),
  point: Type.Optional(Nullable(Point, { description: "Where the gym is, for searches near a place" })),
});
const VenueView = Strict({ address: Type.String(), city: Type.String(), pincode: Nullable(Type.String()), point: Nullable(Point) });

export const IdParams = Strict({ id: ObjectIdString });
export const PhotoParams = Strict({ id: ObjectIdString, photoId: Type.String({ maxLength: 60 }) });

// Rules and facilities.

export const RulesOne = Envelope(Strict({ ...GymRules.properties, commissionBps: Type.Integer(), platformFee: Paise }));
export const FacilityList = ListEnvelope(FacilityView);

// Gyms, as customers see them.

export const PlanView = Strict({
  kind: PlanKind,
  label: Type.String({ description: "\"3 months\", \"Day pass\", \"Trial\"" }),
  price: Paise,
  enabled: Type.Boolean({ description: "False: shown to the owner only, not sold" }),
  freezeDays: Type.Integer({ description: "Days a member can freeze it for, all freezes together; 0 for none" }),
  days: Type.Integer({ description: "Day pass 1, a trial its length, month plans 0 (they run by the calendar)" }),
  perMonth: Nullable(Paise, { description: "Month plans: the price per month" }),
});
export type PlanView = Static<typeof PlanView>;

export const TrainerView = Strict({ id: Type.String(), name: Type.String(), speciality: Nullable(Type.String()), about: Nullable(Type.String()) });

const Training = Type.Union([Type.Literal("day"), Type.Literal("week"), Type.Literal("month")], { description: "Every day, on some weekdays, or on one date a month" });
export const TrainerPick = Strict({
  trainerId: Type.String({ minLength: 1, maxLength: 60, description: "One of the gym's `trainers`" }),
  every: Training,
  days: Type.Array(Type.Integer({ minimum: 0, maximum: 28 }), { maxItems: 7, uniqueItems: true, description: "week: weekdays, 0 = Sunday. month: one date, 1 to 28. day: empty" }),
  time: Type.String({ pattern: "^([01]\\d|2[0-3]):[0-5]\\d$", description: "HH:MM in India, while the gym is open" }),
});
export type TrainerPick = Static<typeof TrainerPick>;
export const TrainerBody = Strict({ trainer: Nullable(TrainerPick, { description: "Null to have none" }) });

const cardFields = {
  id: ObjectIdString,
  name: Type.String(),
  business: Business,
  city: Type.String(),
  address: Type.String(),
  photo: Nullable(Photo, { description: "The first photo" }),
  facilities: Type.Array(FacilityView),
  womenOnly: Type.Boolean(),
  monthlyFrom: Nullable(Paise, { description: "The lowest price per month of the month plans on sale" }),
  dayPass: Nullable(Paise, { description: "The day pass's price, when it's on sale" }),
  trial: Nullable(Strict({ price: Paise, days: Type.Integer() }), { description: "The trial, when it's on sale; price 0 is free" }),
  distanceKm: Nullable(Type.Number(), { description: "With `lat` and `lng`: how far away, in a straight line" }),
};
export const GymCard = Strict(cardFields);
export type GymCard = Static<typeof GymCard>;
export const GymList = ListEnvelope(GymCard);
export const GymsQuery = Strict({
  ...PageQuery,
  city: Type.Optional(Type.String({ minLength: 2, maxLength: 60 })),
  q: Type.Optional(Type.String({ minLength: 1, maxLength: 60, description: "Words in the gym's or business's name" })),
  womenOnly: Type.Optional(Type.Boolean({ description: "true: only gyms for women" })),
  facility: Type.Optional(Facility),
  lat: Type.Optional(Type.Number({ minimum: -90, maximum: 90, description: "With `lng`: gyms near this point, nearest first, up to `radiusKm` away" })),
  lng: Type.Optional(Type.Number({ minimum: -180, maximum: 180 })),
  radiusKm: Type.Optional(Type.Integer({ minimum: 1, maximum: 50, default: 10 })),
});

export const GymDetail = Strict({
  ...cardFields,
  description: Nullable(Type.String()),
  venue: VenueView,
  photos: Type.Array(Photo),
  hours: Type.Array(Hours, { description: "Opening hours; a weekday left out is closed" }),
  trainers: Type.Array(TrainerView),
  plans: Type.Array(PlanView, { description: "Customers see the plans on sale; the owner sees every plan" }),
  platformFee: Paise,
  startAheadDays: Type.Integer({ description: "A membership can start from today up to this many days ahead" }),
  status: GymStatus,
  canJoin: Type.Boolean(),
  whyNot: Nullable(Type.String({ description: "Why nobody can join right now" })),
  rating: Type.Optional(Rating),
});
export type GymDetail = Static<typeof GymDetail>;
export const GymOne = Envelope(GymDetail);

// Joining.

const ReturnTo = Type.String({
  maxLength: 500,
  description: "Where the checkout page sends the customer afterwards: this site, or the app's own link. `order=<id>` is added.",
});
const CouponCode = Type.String({ minLength: 3, maxLength: 20 });
export const JoinBody = Strict({
  plan: PlanKind,
  startDate: Day,
  trainer: Type.Optional(TrainerPick),
  coupon: Type.Optional(CouponCode),
  returnTo: ReturnTo,
});
export const OffersBody = Strict({ plan: PlanKind, code: Type.Optional(Type.String({ minLength: 3, maxLength: 20, description: "Check this code too" })) });
export const OffersOne = Envelope(
  Strict({
    offers: Type.Array(Offer),
    checked: Nullable(Strict({ code: Type.String(), discount: Paise, problem: Nullable(Type.String()) }), { description: "With `code`" }),
  }),
);
export const PayBody = Strict({ returnTo: ReturnTo });
export const CancelBody = Strict({ reason: Type.Optional(Type.String({ minLength: 2, maxLength: 300 })) });
export const OwnerCancelBody = Strict({ reason: Reason });
export const FreezeBody = Strict({
  from: Day,
  days: Type.Integer({ minimum: 1, maximum: 180, description: "Up to the freeze days left on the plan" }),
});

const Status = Type.Union([Type.Literal("awaiting_payment"), Type.Literal("confirmed"), Type.Literal("cancelled")]);
const State = Type.Union(
  [
    Type.Literal("awaiting_payment"),
    Type.Literal("upcoming"),
    Type.Literal("active"),
    Type.Literal("frozen"),
    Type.Literal("expired"),
    Type.Literal("cancelled"),
    Type.Literal("refunded"),
  ],
  { description: "Where it stands today: paid and not started (upcoming), running (active), running but frozen today, over (expired), cancelled with or without money back" },
);
const Freeze = Strict({
  from: Day,
  to: Day,
  days: Type.Integer({ description: "Days frozen; the end moved back this much" }),
  endedEarly: Type.Boolean({ description: "The member came back before `to` was planned" }),
});

const PaidBy = Type.Union([Type.Literal("cash"), Type.Literal("upi"), Type.Literal("card")]);
const membershipFields = {
  id: ObjectIdString,
  orderNo: Type.Integer(),
  status: Status,
  state: State,
  gym: Strict({
    id: ObjectIdString,
    name: Type.String(),
    address: Type.String(),
    city: Type.String(),
    point: Nullable(Point),
    photo: Nullable(Photo),
    suspended: Type.Boolean({ description: "Suspended by Ruxstar" }),
  }),
  business: Business,
  offline: Nullable(Strict({ paid: Nullable(Paise), method: Nullable(PaidBy) }), { description: "Paid at the gym, not on Ruxstar: `price` is 0 and there are no Ruxstar invoices" }),
  plan: Strict({ kind: PlanKind, label: Type.String(), price: Paise, freezeDays: Type.Integer(), days: Type.Integer() }),
  startDate: Day,
  endDate: Day,
  startAt: DateTime,
  endAt: DateTime,
  price: Strict({ items: Paise, discount: Paise, platformFee: Paise, total: Paise }),
  coupon: Nullable(AppliedCoupon),
  freezes: Type.Array(Freeze),
  freezeDaysLeft: Type.Integer(),
  visits: Type.Integer({ description: "Days checked in" }),
  lastVisitAt: Nullable(DateTime),
  trainer: Type.Optional(
    Nullable(
      Strict({
        id: Type.String(),
        name: Type.String(),
        every: Training,
        days: Type.Array(Type.Integer()),
        time: Type.String(),
        when: Type.String({ description: "\"Mon, Wed at 7:00 am\"" }),
        by: Type.Union([Type.Literal("customer"), Type.Literal("gym")], { description: "Who picked it last" }),
      }),
      { description: "The trainer the member trains with, and when" },
    ),
  ),
  canSetTrainer: Type.Optional(Type.Boolean({ description: "Paid and not over, at a gym that lists trainers" })),
  refund: Nullable(Strict({ amount: Paise }), { description: "Cancelled: what came back" }),
  cancelledBy: Nullable(Type.Union([Type.Literal("customer"), Type.Literal("gym"), Type.Literal("ruxstar")])),
  refunds: Type.Array(Strict({ amount: Paise, status: Type.Union([Type.Literal("pending"), Type.Literal("done")]), reason: Type.String(), at: DateTime })),
  reason: Nullable(Type.String()),
  payBy: Nullable(DateTime, { description: "Unpaid, it is dropped after this" }),
  paymentPending: Type.Boolean({ description: "The bank is still confirming the last payment. Don't offer to pay again; look again shortly" }),
  createdAt: DateTime,
};
export const Membership = Strict({
  ...membershipFields,
  canCancel: Type.Boolean({ description: "Unpaid, or paid and not started yet" }),
  refundIfCancelled: Nullable(Paise, { description: "What cancelling it now gives back: everything but the platform fee" }),
  canFreeze: Type.Boolean({ description: "Paid, not over, freeze days left, and nothing frozen yet" }),
  invoices: InvoiceRefs,
  ...ReviewEligibility,
});
export type Membership = Static<typeof Membership>;
export const MembershipOne = Envelope(Membership);
export const MembershipList = ListEnvelope(Membership);
export const Joined = Envelope(Strict({ membership: Membership, checkoutUrl: Nullable(Type.String(), { description: "Null for a free trial: it's confirmed at once" }) }));
export const CheckoutLinkOne = Envelope(Strict({ checkoutUrl: Type.String() }));
export const MyMembershipsQuery = Strict({
  ...PageQuery,
  view: Type.Optional(Type.Union([Type.Literal("current"), Type.Literal("past")], { default: "current", description: "current: unpaid, or paid and not over" })),
});

export const PassOne = Envelope(
  Strict({
    code: Type.String({ description: "Show it as a QR code at the desk" }),
    expiresAt: DateTime,
    refreshIn: Type.Integer({ description: "Seconds until the app should ask for a new code" }),
    state: State,
    checkedInToday: Type.Boolean(),
  }),
);

export const Checkin = Strict({
  id: ObjectIdString,
  day: Day,
  at: DateTime,
  method: Type.Union([Type.Literal("pass"), Type.Literal("desk")], { description: "pass: the member's code scanned; desk: checked in by hand" }),
  membershipId: ObjectIdString,
  orderNo: Type.Integer(),
  customerName: Type.String(),
  plan: Type.String(),
});
export const CheckinList = ListEnvelope(Checkin);
export const CheckinsQuery = Strict({ ...PageQuery });

// The desk: the owner and their team.

export const DeskGym = Strict({
  id: ObjectIdString,
  name: Type.String(),
  business: Business,
  status: GymStatus,
  owner: Type.Boolean(),
  permissions: Type.Array(Type.String(), { description: "The owner has every one" }),
});
export const DeskGymList = ListEnvelope(DeskGym);

export const DeskMembership = Strict({
  ...membershipFields,
  customer: Strict({ id: ObjectIdString, name: Type.String(), phone: Nullable(Type.String({ description: "Null while unpaid" })) }),
  vendorShare: Paise,
  canCancel: Type.Boolean({ description: "Paid and not started yet" }),
  checkedInToday: Type.Boolean(),
});
export type DeskMembership = Static<typeof DeskMembership>;
export const OfflineMemberBody = Strict({
  name: Type.String({ minLength: 2, maxLength: 80 }),
  phone: Type.String({ pattern: "^[6-9][0-9]{9}$", description: "The member's. If they have, or later make, a Ruxstar account with it, the membership and pass show there" }),
  plan: PlanKind,
  startDate: Type.String({ pattern: "^\\d{4}-\\d{2}-\\d{2}$", description: "Can be in the past, while the membership isn't over" }),
  paid: Type.Optional(Nullable(Type.Integer({ minimum: 0, maximum: 5_00_000_00, description: "Paise they paid you, for your records" }))),
  method: Type.Optional(Nullable(PaidBy)),
});
export const DeskMembershipOne = Envelope(DeskMembership);
export const DeskMembershipList = ListEnvelope(DeskMembership);
export const MembersQuery = Strict({
  ...PageQuery,
  view: Type.Optional(
    Type.Union([Type.Literal("active"), Type.Literal("expiring"), Type.Literal("upcoming"), Type.Literal("expired"), Type.Literal("all")], {
      default: "active",
      description: "active: running today (frozen ones too); expiring: running and ending within 7 days; upcoming: paid, not started; expired: over; all: paid or cancelled",
    }),
  ),
});
export const ScanBody = Strict({ code: Type.String({ minLength: 1, maxLength: 200, description: "What the member's QR code holds" }) });
export const CheckinResultKind = Type.Union(
  [
    Type.Literal("checked_in"),
    Type.Literal("already"),
    Type.Literal("invalid"),
    Type.Literal("stale"),
    Type.Literal("other_gym"),
    Type.Literal("not_paid"),
    Type.Literal("cancelled"),
    Type.Literal("not_started"),
    Type.Literal("expired"),
    Type.Literal("frozen"),
  ],
  {
    description:
      "checked_in: let them in. already: checked in earlier today, let them in. invalid: not a Ruxstar gym pass, or tampered with. stale: the code ran out, ask for a fresh one. " +
      "other_gym: a pass for another gym. not_paid, cancelled, not_started, expired, frozen: the membership doesn't cover today",
  },
);
export const CheckinResult = Envelope(
  Strict({
    result: CheckinResultKind,
    message: Type.String({ description: "For the desk, in a sentence" }),
    member: Nullable(
      Strict({ membershipId: ObjectIdString, orderNo: Type.Integer(), name: Type.String(), plan: Type.String(), endDate: Day, visits: Type.Integer() }),
    ),
    checkedInAt: Nullable(DateTime, { description: "checked_in and already: when" }),
  }),
);
export const DeskCheckinsQuery = Strict({ ...PageQuery, date: Type.Optional(Day) });
export const DeskStats = Envelope(
  Strict({
    active: Type.Integer({ description: "Memberships running today" }),
    frozenToday: Type.Integer(),
    expiringIn7Days: Type.Integer(),
    upcoming: Type.Integer({ description: "Paid, starting later" }),
    checkinsToday: Type.Integer(),
    checkinsThisWeek: Type.Integer({ description: "The last 7 days, today included" }),
    joinedThisMonth: Type.Integer({ description: "Memberships bought since the 1st, India time" }),
  }),
);

// The owner's setup.

const PlanInput = Strict({
  kind: PlanKind,
  price: Type.Integer({ minimum: 0, maximum: MAX_PRICE, description: "Paise. At least ₹1; a trial can be 0, free" }),
  enabled: Type.Optional(Type.Boolean({ description: "False keeps it off sale. True by default" })),
  freezeDays: Type.Optional(Type.Integer({ minimum: 0, maximum: 180, description: "Month plans: days a member can freeze it for, up to the rules' `maxFreezeDays`. 0 by default" })),
  days: Type.Optional(Type.Integer({ minimum: 1, maximum: 30, description: "Trials: how many days, up to the rules' `maxTrialDays`. 1 by default" })),
});
const TrainerInput = Strict({
  name: Type.String({ minLength: 2, maxLength: 60 }),
  speciality: Type.Optional(Nullable(Type.String({ maxLength: 80, description: "For example \"Strength & conditioning\"" }))),
  about: Type.Optional(Nullable(Type.String({ maxLength: 500 }))),
});
export const CreateGymBody = Strict({
  name: Type.String({ minLength: 2, maxLength: NAME_MAX }),
  description: Type.Optional(Nullable(Type.String({ maxLength: DESCRIPTION_MAX }))),
  venue: Venue,
  facilities: Type.Optional(Type.Array(Facility, { maxItems: FACILITIES.length, uniqueItems: true })),
  hours: Type.Array(Hours, { maxItems: 7, description: "One entry per open weekday; leave a day out to close it" }),
  womenOnly: Type.Optional(Type.Boolean({ description: "Only women can join. False by default" })),
  trainers: Type.Optional(Type.Array(TrainerInput, { maxItems: 100, description: "Shown on the gym's page, in this order; up to the rules' `maxTrainers`" })),
  plans: Type.Optional(Type.Array(PlanInput, { maxItems: PLAN_KINDS.length, description: "At most one of each kind. The whole list: a kind left out isn't sold" })),
});
export const UpdateGymBody = Type.Partial(CreateGymBody, { additionalProperties: false, minProperties: 1 });

export const VendorGym = Strict({
  ...GymDetail.properties,
  publishedAt: Nullable(DateTime),
  suspension: Nullable(Strict({ reason: Type.String(), at: DateTime })),
  missing: Type.Array(Type.String(), { description: "What it needs before it can be published" }),
  members: Strict({ active: Type.Integer(), upcoming: Type.Integer() }),
});
export type VendorGym = Static<typeof VendorGym>;
export const VendorGymOne = Envelope(VendorGym);
export const VendorGymList = ListEnvelope(VendorGym);

// The console.

export const ConsoleGym = Strict({
  ...cardFields,
  status: GymStatus,
  vendorId: ObjectIdString,
  suspension: Nullable(Strict({ reason: Type.String(), at: DateTime })),
  createdAt: DateTime,
});
export const ConsoleGymList = ListEnvelope(ConsoleGym);
export const ConsoleGymsQuery = Strict({
  ...PageQuery,
  status: Type.Optional(GymStatus),
  q: Type.Optional(Type.String({ minLength: 1, maxLength: 60, description: "Words in the gym's or business's name" })),
});
export const ConsoleGymOne = Envelope(
  Strict({
    gym: VendorGym,
    memberships: Strict({ active: Type.Integer(), upcoming: Type.Integer(), total: Type.Integer({ description: "Paid or free, cancelled ones too" }), cancelled: Type.Integer() }),
  }),
);
export const SuspendBody = Strict({ reason: Type.String({ minLength: 5, maxLength: 300, description: "The owner and every member refunded are told" }) });
export const SuspendResult = Envelope(Strict({ gym: VendorGym, refunded: Type.Integer({ description: "Memberships not started yet, refunded in full" }) }));
