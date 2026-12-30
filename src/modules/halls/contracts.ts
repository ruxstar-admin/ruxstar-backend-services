import { Type, type Static, type TSchema } from "typebox";
import { DateTime, Envelope, ListEnvelope, ObjectIdString, PageQuery, Paise, Strict } from "../../contracts/common.js";
import { AppliedCoupon, Offer } from "../coupons/contracts.js";
import { InvoiceRefs } from "../invoices/contracts.js";
import { Rating, ReviewEligibility } from "../reviews/contracts.js";
import { HallsRules } from "../ruxstar/contracts.js";
import { Point } from "../vendor/contracts.js";
import { MAX_ADD_ON_PRICE, MAX_PLATE_PRICE, MAX_PRICE } from "./rules.js";

const Nullable = <T extends TSchema>(schema: T, options?: { description: string }) => Type.Union([schema, Type.Null()], options);

export const NAME_MAX = 80;
export const DESCRIPTION_MAX = 2000;

const Day = Type.String({ format: "date", pattern: "^\\d{4}-\\d{2}-\\d{2}$", description: "YYYY-MM-DD, in India" });
const Month = Type.String({ pattern: "^\\d{4}-(0[1-9]|1[0-2])$", description: "YYYY-MM, in India" });
const Clock = Type.String({ pattern: "^(([01]\\d|2[0-3]):(00|15|30|45)|24:00)$", description: "HH:MM in India, on a quarter hour. 24:00 is midnight at the end of the day" });
const Price = Type.Integer({ minimum: 100, maximum: MAX_PRICE, description: "Paise, at least ₹1" });
const Reason = Type.String({ minLength: 5, maxLength: 300, description: "The customer is told" });
const Business = Strict({ id: ObjectIdString, name: Type.String() });
const Photo = Strict({ id: Type.String(), url: Type.String(), width: Type.Integer(), height: Type.Integer() });
const LiveOrPaused = Type.Union([Type.Literal("live"), Type.Literal("paused")], { description: "paused: shown but not bookable" });
const VenueStatus = Type.Union([Type.Literal("draft"), Type.Literal("live"), Type.Literal("removed")]);
export const SessionName = Type.Union([Type.Literal("morning"), Type.Literal("evening"), Type.Literal("full_day")], {
  description: "morning takes the first half of the day, evening the second, full_day both",
});
const PackageKind = Type.Union([Type.Literal("hall_only"), Type.Literal("catering")], { description: "catering is priced by the plate" });
const Food = Type.Union([Type.Literal("veg"), Type.Literal("non_veg"), Type.Literal("both")]);

export const Amenity = Type.Union([
  Type.Literal("parking"),
  Type.Literal("valet"),
  Type.Literal("air_conditioning"),
  Type.Literal("power_backup"),
  Type.Literal("wheelchair"),
  Type.Literal("lift"),
  Type.Literal("stage"),
  Type.Literal("sound_system"),
  Type.Literal("dining_hall"),
  Type.Literal("kitchen"),
  Type.Literal("bridal_room"),
  Type.Literal("guest_rooms"),
  Type.Literal("lawn"),
  Type.Literal("wifi"),
]);
const Venue = Strict({
  address: Type.String({ minLength: 5, maxLength: 300 }),
  city: Type.String({ minLength: 2, maxLength: 60 }),
  pincode: Type.Optional(Nullable(Type.String({ pattern: "^[1-9][0-9]{5}$" }))),
  point: Type.Optional(Nullable(Point)),
});
const VenueView = Strict({ address: Type.String(), city: Type.String(), pincode: Nullable(Type.String()), point: Nullable(Point) });
const Refunds = Strict(
  {
    fullDays: Type.Integer({ minimum: 0, maximum: 365, description: "Full refund this many days or more before the event. Within GET /rules' limits" }),
    halfDays: Type.Integer({ minimum: 0, maximum: 365, description: "The partial refund (the rules' `halfPercent`) from this many days until `fullDays`. At most `fullDays`; equal means none" }),
  },
  { description: "When customers get money back for cancelling" },
);

export const IdParams = Strict({ id: ObjectIdString });
export const PhotoParams = Strict({ id: ObjectIdString, photoId: Type.String({ maxLength: 60 }) });

// Rules.

export const RulesOne = Envelope(Strict({ ...HallsRules.properties, commissionBps: Type.Integer(), platformFee: Paise }));

// Venues, as customers see them.

export const SessionView = Strict({
  session: SessionName,
  name: Type.String({ description: "Morning, Evening or Full day" }),
  start: Type.String({ description: "HH:MM in India" }),
  end: Type.String(),
  price: Paise,
  weekendPrice: Nullable(Paise, { description: "On Saturdays and Sundays, when it differs" }),
});
export const HallView = Strict({
  id: ObjectIdString,
  name: Type.String(),
  description: Nullable(Type.String()),
  photos: Type.Array(Photo),
  seated: Type.Integer({ description: "Guests seated" }),
  floating: Type.Integer({ description: "Guests standing and moving about; the most a booking can bring" }),
  sessions: Type.Array(SessionView, { description: "What it can be booked for, in the order morning, evening, full day" }),
  status: LiveOrPaused,
});
export type HallView = Static<typeof HallView>;
const Outside = Type.Union([Type.Literal("not_allowed"), Type.Literal("free"), Type.Literal("royalty")], { description: "May the customer bring someone else for it: no, free, or for a royalty paid to the venue" });
const Basis = Type.Union([Type.Literal("event"), Type.Literal("session")], { description: "What the royalty is for. It's charged once per booking" });
export const ServiceView = Strict({
  id: ObjectIdString,
  name: Type.String(),
  description: Nullable(Type.String()),
  price: Nullable(Paise, { description: "The venue's own price for it; null when it doesn't offer it" }),
  outside: Outside,
  royalty: Nullable(Paise),
  basis: Nullable(Basis),
  status: LiveOrPaused,
});
export type ServiceView = Static<typeof ServiceView>;
export const PackageView = Strict({
  id: ObjectIdString,
  kind: PackageKind,
  name: Type.String(),
  food: Nullable(Food, { description: "Catering only" }),
  platePrice: Nullable(Paise, { description: "Catering only: per plate" }),
  minPlates: Nullable(Type.Integer({ description: "Catering only: the fewest plates charged, whatever the guest count" })),
  menu: Nullable(Type.String()),
  status: LiveOrPaused,
  services: Type.Array(ServiceView, { description: "Sound, a DJ, decoration…: what the venue offers and what customers may bring" }),
});
export type PackageView = Static<typeof PackageView>;
export const AddOnView = Strict({ id: ObjectIdString, name: Type.String(), description: Nullable(Type.String()), price: Paise, status: LiveOrPaused });
export type AddOnView = Static<typeof AddOnView>;

const cardFields = {
  id: ObjectIdString,
  name: Type.String(),
  business: Business,
  city: Type.String(),
  address: Type.String(),
  photo: Nullable(Photo, { description: "The first photo" }),
  amenities: Type.Array(Amenity),
  capacity: Type.Integer({ description: "The largest floating capacity of a bookable hall" }),
  priceFrom: Nullable(Paise, { description: "The lowest session price of a bookable hall" }),
  halls: Type.Integer({ description: "Bookable halls" }),
};
export const VenueCard = Strict(cardFields);
export type VenueCard = Static<typeof VenueCard>;
export const VenueList = ListEnvelope(VenueCard);
export const VenuesQuery = Strict({
  ...PageQuery,
  city: Type.Optional(Type.String({ minLength: 2, maxLength: 60 })),
  q: Type.Optional(Type.String({ minLength: 1, maxLength: 60, description: "Words in the venue's or business's name" })),
  guests: Type.Optional(Type.Integer({ minimum: 1, maximum: 100_000, description: "Venues with a hall that takes this many" })),
  maxPrice: Type.Optional(Type.Integer({ minimum: 100, description: "Paise. Venues whose cheapest session costs at most this" })),
  date: Type.Optional(Day),
  parking: Type.Optional(Type.Boolean({ description: "true: venues with parking" })),
  ac: Type.Optional(Type.Boolean({ description: "true: air-conditioned venues" })),
  catering: Type.Optional(Type.Boolean({ description: "true: venues with a catering package" })),
});

const Charges = Strict({ electricity: Nullable(Paise), cleaning: Nullable(Paise) }, { description: "Added to every booking; null: included in the hall's price" });
const Terms = Strict({
  advancePercent: Type.Integer({ description: "Paid online when booking, with the platform fee" }),
  balanceDueDays: Type.Integer({ description: "The rest is paid online this many days before the event" }),
  text: Type.String({ description: "The payment terms in a sentence" }),
});
const RefundRuleView = Strict({ fullDays: Type.Integer(), halfDays: Type.Integer(), halfPercent: Type.Integer() });

export const VenueDetail = Strict({
  ...cardFields,
  description: Nullable(Type.String()),
  venue: VenueView,
  photos: Type.Array(Photo),
  hallList: Type.Array(HallView, { description: "Bookable and paused halls, in the venue's order" }),
  packages: Type.Array(PackageView, { description: "Bookable and paused packages, in the venue's order" }),
  addOns: Type.Array(AddOnView, { description: "Bookable and paused add-ons, in the venue's order" }),
  terms: Terms,
  charges: Charges,
  deposit: Nullable(Paise, { description: "Refundable: paid with the last payment, back 48 hours after the event unless Ruxstar agrees there was damage" }),
  refunds: RefundRuleView,
  refundRule: Type.String({ description: "The refund rule in one sentence, for above the Pay button" }),
  platformFee: Paise,
  status: VenueStatus,
  canBook: Type.Boolean(),
  whyNot: Nullable(Type.String({ description: "Why nobody can book right now" })),
  rating: Type.Optional(Rating),
});
export type VenueDetail = Static<typeof VenueDetail>;
export const VenueOne = Envelope(VenueDetail);

// A hall's calendar.

export const CalendarQuery = Strict({ month: Type.Optional(Month) });
export const Calendar = Envelope(
  Strict({
    hall: Strict({ id: ObjectIdString, name: Type.String(), floating: Type.Integer(), status: LiveOrPaused }),
    month: Month,
    days: Type.Array(
      Strict({
        date: Day,
        bookable: Type.Boolean({ description: "Not past, within how far ahead bookings go, and the hall is taking bookings" }),
        sessions: Type.Array(
          Strict({
            session: SessionName,
            start: Type.String(),
            end: Type.String(),
            price: Paise,
            weekend: Type.Boolean({ description: "The weekend price applies" }),
            free: Type.Boolean({ description: "Nobody holds, booked or blocked any half of the day it takes" }),
          }),
        ),
      }),
    ),
  }),
);

// Booking.

const ReturnTo = Type.String({
  maxLength: 500,
  description: "Where the checkout page sends the customer afterwards: this site, or the app's own link. `order=<id>` is added.",
});
const pick = {
  date: Day,
  session: SessionName,
  packageId: Type.Optional(Nullable(ObjectIdString, { description: "Leave out or null for the hall alone" })),
  guests: Type.Optional(Nullable(Type.Integer({ minimum: 1, maximum: 100_000, description: "Needed with a catering package. At most the hall's floating capacity" }))),
  addOnIds: Type.Optional(Type.Array(ObjectIdString, { maxItems: 30, uniqueItems: true })),
  services: Type.Optional(
    Type.Array(Strict({ id: ObjectIdString, by: Type.Union([Type.Literal("venue"), Type.Literal("outside")]) }), {
      maxItems: 30,
      description: "Services of the package: the venue's own (`venue`, at its price) or someone you bring (`outside`, free or for the royalty). Each once",
    }),
  ),
};
export const BookBody = Strict({
  ...pick,
  note: Type.Optional(Nullable(Type.String({ maxLength: 500, description: "For the venue: the occasion, timings, anything to know" }))),
  coupon: Type.Optional(Type.String({ minLength: 3, maxLength: 20 })),
  returnTo: ReturnTo,
});
export const OffersBody = Strict({ ...pick, code: Type.Optional(Type.String({ minLength: 3, maxLength: 20, description: "Check this code too" })) });
export const OffersOne = Envelope(
  Strict({
    offers: Type.Array(Offer),
    checked: Nullable(Strict({ code: Type.String(), discount: Paise, problem: Nullable(Type.String()) }), { description: "With `code`" }),
  }),
);
export const PayBody = Strict({ returnTo: ReturnTo });
export const CancelBody = Strict({ reason: Type.Optional(Type.String({ minLength: 2, maxLength: 300 })) });
export const OwnerCancelBody = Strict({ reason: Reason });
export const UnpaidCancelBody = Strict({ reason: Type.Optional(Reason) });

const Status = Type.Union([Type.Literal("awaiting_payment"), Type.Literal("confirmed"), Type.Literal("cancelled")]);
const Money = Strict({ percent: Type.Integer(), amount: Paise });
const PaymentKind = Type.Union([Type.Literal("advance"), Type.Literal("balance"), Type.Literal("full")]);

const Deposit = Strict({
  amount: Paise,
  state: Type.Union([Type.Literal("due"), Type.Literal("held"), Type.Literal("claimed"), Type.Literal("returned")], {
    description: "due: paid with the last payment. held: back by itself on `returnAt`. claimed: the venue reported damage and Ruxstar decides. returned: settled",
  }),
  paidAt: Nullable(DateTime),
  returnAt: Nullable(DateTime),
  claim: Nullable(Strict({ amount: Paise, reason: Type.String(), at: DateTime })),
  kept: Type.Integer({ description: "Paise the venue was given of it for damage" }),
  note: Nullable(Type.String({ description: "Ruxstar's note on its decision" })),
});
const bookingFields = {
  id: ObjectIdString,
  orderNo: Type.Integer(),
  status: Status,
  venue: Strict({
    id: ObjectIdString,
    name: Type.String(),
    address: Type.String(),
    city: Type.String(),
    point: Nullable(Point),
    photo: Nullable(Photo),
    removed: Type.Boolean({ description: "Taken down by Ruxstar" }),
  }),
  hall: Strict({ id: ObjectIdString, name: Type.String() }),
  business: Business,
  date: Day,
  session: SessionName,
  start: Type.String({ description: "HH:MM in India" }),
  end: Type.String(),
  startAt: DateTime,
  endAt: DateTime,
  guests: Nullable(Type.Integer()),
  package: Nullable(
    Strict({ id: ObjectIdString, kind: PackageKind, name: Type.String(), food: Nullable(Food), platePrice: Nullable(Paise), plates: Type.Integer(), menu: Nullable(Type.String()) }),
    { description: "As booked; null for the hall alone" },
  ),
  addOns: Type.Array(Strict({ id: ObjectIdString, name: Type.String(), price: Paise })),
  services: Type.Array(
    Strict({ id: ObjectIdString, name: Type.String(), by: Type.Union([Type.Literal("venue"), Type.Literal("outside")]), price: Paise, basis: Nullable(Basis) }),
    { description: "As booked. `outside`: the customer brings their own, and `price` is the venue's royalty (0: free), separate from that provider's bill" },
  ),
  charges: Type.Array(Strict({ kind: Type.Union([Type.Literal("electricity"), Type.Literal("cleaning")]), price: Paise }), { description: "What the venue adds to every booking, as booked" }),
  deposit: Nullable(Deposit, { description: "The refundable deposit, apart from the price and from `payment.paid`; in `payment.due` while it's to be paid" }),
  note: Nullable(Type.String()),
  price: Strict({ hall: Paise, catering: Paise, addOns: Paise, services: Paise, charges: Paise, items: Paise, discount: Paise, platformFee: Paise, total: Paise }),
  coupon: Nullable(AppliedCoupon),
  payment: Strict({
    advance: Paise,
    balance: Paise,
    paid: Paise,
    due: Paise,
    balanceDueAt: Nullable(DateTime, { description: "When the balance must be paid by; null when it's all paid up front" }),
    overdue: Type.Boolean({ description: "The balance wasn't paid by then: the venue may cancel, refunding what cancelling that day gives back" }),
  }),
  payments: Type.Array(Strict({ kind: PaymentKind, amount: Paise, paidAt: Nullable(DateTime) }), { description: "Every checkout started; paid ones have `paidAt`" }),
  refundRule: Type.String(),
  refund: Nullable(Money, { description: "Cancelled: what came back, as a share of what was paid" }),
  cancelledBy: Nullable(Type.Union([Type.Literal("customer"), Type.Literal("venue"), Type.Literal("ruxstar")])),
  unpaidBalance: Type.Boolean({ description: "The venue cancelled it because the balance wasn't paid" }),
  refunds: Type.Array(Strict({ amount: Paise, status: Type.Union([Type.Literal("pending"), Type.Literal("done")]), reason: Type.String(), at: DateTime })),
  reason: Nullable(Type.String()),
  payBy: Nullable(DateTime, { description: "Unpaid, the hall goes back after this" }),
  paymentPending: Type.Boolean({ description: "The bank is still confirming the last payment. Don't offer to pay again; look again shortly" }),
  createdAt: DateTime,
};
export const Booking = Strict({
  ...bookingFields,
  canCancel: Type.Boolean({ description: "It hasn't started, or it is unpaid" }),
  canPayBalance: Type.Boolean({ description: "Paid in advance, the balance not yet paid, and the event still to come" }),
  refundIfCancelled: Nullable(Money, { description: "What cancelling it now gives back" }),
  invoices: InvoiceRefs,
  ...ReviewEligibility,
});
export type Booking = Static<typeof Booking>;
export const BookingOne = Envelope(Booking);
export const BookingList = ListEnvelope(Booking);
export const PlacedBooking = Envelope(Strict({ booking: Booking, checkoutUrl: Type.String() }));
export const CheckoutLinkOne = Envelope(Strict({ checkoutUrl: Type.String() }));
export const MyBookingsQuery = Strict({
  ...PageQuery,
  view: Type.Optional(Type.Union([Type.Literal("current"), Type.Literal("past")], { default: "current", description: "current: still to come, or unpaid" })),
});
export const MyVisitsQuery = Strict({
  ...PageQuery,
  view: Type.Optional(Type.Union([Type.Literal("current"), Type.Literal("past")], { default: "current", description: "current: requested or accepted, from today on" })),
});

// Site visits.

const Visit = Strict({
  id: ObjectIdString,
  venue: Strict({ id: ObjectIdString, name: Type.String() }),
  customer: Strict({ name: Type.String(), phone: Type.String() }),
  message: Nullable(Type.String()),
  asked: Strict({ date: Day, from: Type.String(), to: Type.String() }, { description: "What the customer asked for" }),
  date: Day,
  from: Type.String({ description: "HH:MM in India; accepted, the time agreed" }),
  to: Type.String(),
  status: Type.Union([Type.Literal("requested"), Type.Literal("accepted"), Type.Literal("declined"), Type.Literal("cancelled")]),
  note: Nullable(Type.String({ description: "The venue's note when it accepted or declined" })),
  canCancel: Type.Boolean(),
  decidedAt: Nullable(DateTime),
  createdAt: DateTime,
});
export type Visit = Static<typeof Visit>;
export const VisitOne = Envelope(Visit);
export const VisitList = ListEnvelope(Visit);
export const VisitBody = Strict({
  date: Day,
  from: Clock,
  to: Clock,
  phone: Type.Optional(Type.String({ pattern: "^[6-9][0-9]{9}$", description: "Shown to the venue. Your account's number when left out" })),
  message: Type.Optional(Nullable(Type.String({ maxLength: 500, description: "The occasion, the date you have in mind, guests" }))),
});
export const AcceptVisitBody = Strict({
  date: Type.Optional(Day),
  from: Type.Optional(Clock),
  to: Type.Optional(Clock),
  note: Type.Optional(Type.String({ maxLength: 300 })),
});
export const DeclineVisitBody = Strict({ note: Reason });
export const VisitsQuery = Strict({
  ...PageQuery,
  view: Type.Optional(Type.Union([Type.Literal("open"), Type.Literal("all")], { default: "open", description: "open: requested, or accepted and still to come" })),
});

// The owner's setup.

const ExtraPrice = Type.Integer({ minimum: 100, maximum: MAX_ADD_ON_PRICE, description: "Paise, once per booking" });
export const CreateVenueBody = Strict({
  name: Type.String({ minLength: 2, maxLength: NAME_MAX }),
  description: Type.Optional(Nullable(Type.String({ maxLength: DESCRIPTION_MAX }))),
  venue: Venue,
  amenities: Type.Optional(Type.Array(Amenity, { maxItems: 14, uniqueItems: true })),
  advancePercent: Type.Optional(Type.Integer({ minimum: 1, maximum: 100, description: "Paid online when booking. Within GET /v1/halls/rules' limits" })),
  balanceDueDays: Type.Optional(Type.Integer({ minimum: 0, maximum: 180, description: "The balance is due this many days before the event. Within the rules' limits" })),
  refunds: Type.Optional(Refunds),
  charges: Type.Optional(Strict({ electricity: Nullable(ExtraPrice), cleaning: Nullable(ExtraPrice) }, { description: "Added to every booking from now on. Null: included in the hall's price" })),
  deposit: Type.Optional(Nullable(ExtraPrice, { description: "Refundable, held against damage. Null for none. Bookings already made keep theirs" })),
});
export const UpdateVenueBody = Type.Partial(CreateVenueBody, { additionalProperties: false, minProperties: 1 });

const SessionInput = Strict({
  session: SessionName,
  start: Clock,
  end: Clock,
  price: Price,
  weekendPrice: Type.Optional(Nullable(Price)),
});
export const HallBody = Strict({
  name: Type.String({ minLength: 2, maxLength: NAME_MAX }),
  description: Type.Optional(Nullable(Type.String({ maxLength: 1000 }))),
  seated: Type.Integer({ minimum: 1, maximum: 100_000 }),
  floating: Type.Integer({ minimum: 1, maximum: 100_000, description: "At least `seated`" }),
  sessions: Type.Array(SessionInput, { maxItems: 3, description: "Each session once. Bookings already made keep their price and times" }),
  status: Type.Optional(LiveOrPaused),
});
export const UpdateHallBody = Type.Partial(HallBody, { additionalProperties: false, minProperties: 1 });

export const ServiceBody = Strict({
  id: Type.Optional(ObjectIdString),
  name: Type.String({ minLength: 2, maxLength: NAME_MAX }),
  description: Type.Optional(Nullable(Type.String({ maxLength: 300 }))),
  price: Type.Optional(Nullable(Type.Integer({ minimum: 100, maximum: MAX_ADD_ON_PRICE, description: "Paise, once per booking. Null when you don't offer it yourself" }))),
  outside: Outside,
  royalty: Type.Optional(Nullable(Type.Integer({ minimum: 100, maximum: MAX_ADD_ON_PRICE, description: "Paise, once per booking. Needed with `royalty`" }))),
  basis: Type.Optional(Nullable(Basis)),
  status: Type.Optional(LiveOrPaused),
});
export const PackageBody = Strict({
  kind: PackageKind,
  name: Type.String({ minLength: 2, maxLength: NAME_MAX }),
  food: Type.Optional(Nullable(Food)),
  platePrice: Type.Optional(Nullable(Type.Integer({ minimum: 100, maximum: MAX_PLATE_PRICE, description: "Catering: paise per plate" }))),
  minPlates: Type.Optional(Nullable(Type.Integer({ minimum: 1, maximum: 100_000, description: "Catering: the fewest plates charged" }))),
  menu: Type.Optional(Nullable(Type.String({ maxLength: 2000 }))),
  status: Type.Optional(LiveOrPaused),
  services: Type.Optional(Type.Array(ServiceBody, { maxItems: 30, description: "Every service of the package; send an existing one's `id` to keep it. Names can't repeat" })),
});
export const UpdatePackageBody = Type.Partial(PackageBody, { additionalProperties: false, minProperties: 1 });
export const AddOnBody = Strict({
  name: Type.String({ minLength: 2, maxLength: NAME_MAX }),
  description: Type.Optional(Nullable(Type.String({ maxLength: 500 }))),
  price: Type.Integer({ minimum: 100, maximum: MAX_ADD_ON_PRICE, description: "Paise, once per booking" }),
  status: Type.Optional(LiveOrPaused),
});
export const UpdateAddOnBody = Type.Partial(AddOnBody, { additionalProperties: false, minProperties: 1 });

export const VendorVenue = Strict({
  ...VenueDetail.properties,
  publishedAt: Nullable(DateTime),
  removal: Nullable(Strict({ reason: Type.String(), at: DateTime })),
  missing: Type.Array(Type.String(), { description: "What it needs before it can be published" }),
  upcoming: Type.Integer({ description: "Paid bookings still to come" }),
});
export type VendorVenue = Static<typeof VendorVenue>;
export const VendorVenueOne = Envelope(VendorVenue);
export const VendorVenueList = ListEnvelope(VendorVenue);

// The desk: the owner and their team.

export const DeskVenue = Strict({
  id: ObjectIdString,
  name: Type.String(),
  business: Business,
  status: VenueStatus,
  halls: Type.Integer(),
  owner: Type.Boolean(),
  permissions: Type.Array(Type.String(), { description: "The owner has every one" }),
});
export const DeskVenueList = ListEnvelope(DeskVenue);

const HalfView = Strict({
  state: Type.Union([Type.Literal("free"), Type.Literal("held"), Type.Literal("booked"), Type.Literal("blocked")]),
  session: Nullable(SessionName, { description: "What takes it: a full day takes both halves" }),
  booking: Nullable(
    Strict({
      id: ObjectIdString,
      orderNo: Type.Integer(),
      customerName: Type.String(),
      guests: Nullable(Type.Integer()),
      status: Status,
      due: Paise,
      overdue: Type.Boolean(),
    }),
  ),
  note: Nullable(Type.String({ description: "Blocked: why" })),
  by: Nullable(Type.String({ description: "Blocked: who" })),
});
export const DeskCalendar = Envelope(
  Strict({
    venue: Strict({ id: ObjectIdString, name: Type.String() }),
    month: Month,
    halls: Type.Array(
      Strict({
        id: ObjectIdString,
        name: Type.String(),
        status: LiveOrPaused,
        sessions: Type.Array(SessionView),
        days: Type.Array(Strict({ date: Day, am: HalfView, pm: HalfView })),
      }),
    ),
    totals: Strict({ booked: Type.Integer({ description: "Paid bookings this month" }), blocked: Type.Integer({ description: "Blocked halves" }) }),
  }),
);
export const BlockBody = Strict({
  hallId: ObjectIdString,
  date: Day,
  session: SessionName,
  note: Type.Optional(Type.String({ maxLength: 200, description: "For example \"Booked offline\" or \"Maintenance\"" })),
});
export const UnblockBody = Strict({ hallId: ObjectIdString, date: Day, session: SessionName });
export const BlockResult = Envelope(Strict({ done: Type.Integer({ description: "Halves of the day changed" }) }));

export const DeskBooking = Strict({
  ...bookingFields,
  customer: Strict({ name: Type.String(), phone: Nullable(Type.String({ description: "Null until the advance is paid" })) }),
  vendorShare: Paise,
  canCancel: Type.Boolean({ description: "Paid, not cancelled, and not over" }),
  canClaimDeposit: Type.Boolean({ description: "The event is over and the deposit hasn't gone back: damage can be reported" }),
  canCancelUnpaid: Type.Boolean({ description: "The balance is overdue: cancelling refunds what the customer would get cancelling today" }),
});
export type DeskBooking = Static<typeof DeskBooking>;
export const DepositClaimBody = Strict({ amount: Type.Integer({ minimum: 100, description: "Paise to keep, at most the deposit" }), reason: Type.String({ minLength: 10, maxLength: 500, description: "What was damaged. The customer and Ruxstar see it" }) });
export const DeskBookingOne = Envelope(DeskBooking);
export const DeskBookingList = ListEnvelope(DeskBooking);
export const DeskBookingsQuery = Strict({
  ...PageQuery,
  view: Type.Optional(
    Type.Union([Type.Literal("upcoming"), Type.Literal("past"), Type.Literal("all")], { default: "upcoming", description: "upcoming: paid and still to come" }),
  ),
});

// The console.

export const ConsoleVenue = Strict({
  ...cardFields,
  status: VenueStatus,
  vendorId: ObjectIdString,
  removal: Nullable(Strict({ reason: Type.String(), at: DateTime })),
  createdAt: DateTime,
});
export const ConsoleVenueList = ListEnvelope(ConsoleVenue);
export const ConsoleVenuesQuery = Strict({
  ...PageQuery,
  status: Type.Optional(VenueStatus),
  q: Type.Optional(Type.String({ minLength: 1, maxLength: 60, description: "Words in the venue's or business's name" })),
});
export const ConsoleVenueOne = Envelope(Strict({ venue: VendorVenue, bookings: Strict({ upcoming: Type.Integer(), total: Type.Integer(), cancelled: Type.Integer() }) }));
const ConsoleDeposit = Strict({
  id: ObjectIdString,
  orderNo: Type.Integer(),
  venue: Strict({ id: ObjectIdString, name: Type.String() }),
  hall: Type.String(),
  business: Business,
  customer: Strict({ id: ObjectIdString, name: Type.String() }),
  endAt: DateTime,
  deposit: Deposit,
});
export const ConsoleDepositList = ListEnvelope(ConsoleDeposit);
export const ConsoleDepositOne = Envelope(ConsoleDeposit);
export const ConsoleDepositsQuery = Strict({ view: Type.Optional(Type.Union([Type.Literal("open"), Type.Literal("decided")], { default: "open", description: "open: waiting for a decision, oldest first" })) });
export const DecideDepositBody = Strict({
  keep: Type.Integer({ minimum: 0, description: "Paise the venue keeps, at most what it asked for; 0 gives it all back" }),
  note: Type.String({ minLength: 5, maxLength: 300, description: "Why. The customer and the venue see it" }),
});
export const TakeDownBody = Strict({ reason: Type.String({ minLength: 5, maxLength: 300, description: "The owner and every customer refunded are told" }) });
export const TakeDownResult = Envelope(Strict({ venue: VendorVenue, refunded: Type.Integer({ description: "Bookings refunded" }) }));
