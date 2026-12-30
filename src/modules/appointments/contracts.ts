import { Type, type Static, type TSchema } from "typebox";
import { DateTime, Envelope, ListEnvelope, ObjectIdString, PageQuery, Paise, Strict } from "../../contracts/common.js";
import { AppliedCoupon, Offer } from "../coupons/contracts.js";
import { InvoiceRefs } from "../invoices/contracts.js";
import { Rating, ReviewEligibility } from "../reviews/contracts.js";
import { ApptRules } from "../ruxstar/contracts.js";
import { Point } from "../vendor/contracts.js";
import { MAX_PRICE } from "./rules.js";

const Nullable = <T extends TSchema>(schema: T, options?: { description: string }) => Type.Union([schema, Type.Null()], options);

export const NAME_MAX = 80;
export const DESCRIPTION_MAX = 2000;

const Day = Type.String({ format: "date", pattern: "^\\d{4}-\\d{2}-\\d{2}$", description: "YYYY-MM-DD, in India" });
const Clock = Type.String({ pattern: "^(([01]\\d|2[0-3]):(00|15|30|45)|24:00)$", description: "HH:MM in India, on a quarter hour. 24:00 is midnight at the end of the day" });
const Weekday = Type.Integer({ minimum: 0, maximum: 6, description: "0 Sunday, 1 Monday … 6 Saturday" });
const Price = Type.Integer({ minimum: 100, maximum: MAX_PRICE, description: "Paise, at least ₹1" });
const Minutes = Type.Integer({ minimum: 15, maximum: 480, multipleOf: 15, description: "How long it takes: 15 minutes to 8 hours, in quarter hours" });
const Reason = Type.String({ minLength: 5, maxLength: 300, description: "The customer is told" });
const Business = Strict({ id: ObjectIdString, name: Type.String() });
const CategoryKey = Type.String({ pattern: "^[a-z][a-z0-9_]{1,29}$", description: "A key from GET /categories" });
export const Category = Strict({ key: Type.String(), name: Type.String() });
const Photo = Strict({ id: Type.String(), url: Type.String(), width: Type.Integer(), height: Type.Integer() });
export const ApptModuleName = Type.Union([Type.Literal("salon"), Type.Literal("clinic")]);
const Audience = Type.Union([Type.Literal("women"), Type.Literal("men"), Type.Literal("unisex")], { description: "Salons: who it serves" });
const Gender = Type.Union([Type.Literal("female"), Type.Literal("male"), Type.Literal("other")]);
const LiveOrPaused = Type.Union([Type.Literal("live"), Type.Literal("paused")], { description: "paused: shown but not bookable" });
const PlaceStatus = Type.Union([Type.Literal("draft"), Type.Literal("live"), Type.Literal("removed")]);

export const Amenity = Type.Union([
  Type.Literal("parking"),
  Type.Literal("wheelchair"),
  Type.Literal("air_conditioning"),
  Type.Literal("wifi"),
  Type.Literal("waiting_area"),
  Type.Literal("washrooms"),
  Type.Literal("drinking_water"),
  Type.Literal("cards_upi"),
  Type.Literal("pharmacy"),
  Type.Literal("lab"),
  Type.Literal("home_visits"),
  Type.Literal("emergency"),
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
    fullHours: Type.Integer({ minimum: 0, maximum: 168, description: "Full refund this many hours or more before the appointment. Within GET /rules' limits" }),
    halfHours: Type.Integer({ minimum: 0, maximum: 168, description: "The partial refund (the rules' `halfPercent`) from this many hours until `fullHours`. At most `fullHours`; equal means none" }),
  },
  { description: "When customers get money back for cancelling" },
);

const ChangeHours = Nullable(Type.Union([Type.Literal(12), Type.Literal(24)]), { description: "Customers can change the time once, up to this many hours before. Null: never" });
const Seats = Type.Integer({ minimum: 1, maximum: 20, description: "Customers at the same time, such as chairs or cabins" });

export const Hours = Strict({ day: Weekday, open: Clock, close: Clock });
export const IdParams = Strict({ id: ObjectIdString });
export const PhotoParams = Strict({ id: ObjectIdString, photoId: Type.String({ maxLength: 60 }) });

// Rules and categories.

export const RulesOne = Envelope(Strict({ ...ApptRules.properties, commissionBps: Type.Integer(), platformFee: Paise }));
export const CategoryList = ListEnvelope(Category);

// Places, as customers see them.

export const ServiceView = Strict({
  id: ObjectIdString,
  name: Type.String(),
  description: Nullable(Type.String()),
  category: Category,
  minutes: Type.Integer(),
  price: Paise,
  staffIds: Type.Array(ObjectIdString, { description: "Who can do it; empty for everyone" }),
  status: LiveOrPaused,
});
export type ServiceView = Static<typeof ServiceView>;

export const StaffView = Strict({
  id: ObjectIdString,
  name: Type.String(),
  title: Nullable(Type.String()),
  about: Nullable(Type.String()),
  hours: Type.Array(Hours, { description: "When they work; only the part inside the place's hours can be booked" }),
  seats: Type.Optional(Seats),
  status: LiveOrPaused,
});
export type StaffView = Static<typeof StaffView>;

const cardFields = {
  id: ObjectIdString,
  module: ApptModuleName,
  name: Type.String(),
  business: Business,
  city: Type.String(),
  address: Type.String(),
  photo: Nullable(Photo, { description: "The first photo" }),
  categories: Type.Array(Category, { description: "Of its bookable services" }),
  amenities: Type.Array(Amenity),
  audience: Nullable(Audience),
  priceFrom: Nullable(Paise, { description: "The lowest price of a bookable service" }),
  services: Type.Integer({ description: "Bookable services" }),
  staff: Type.Integer({ description: "Bookable stylists or doctors" }),
};
export const PlaceCard = Strict(cardFields);
export type PlaceCard = Static<typeof PlaceCard>;
export const PlaceList = ListEnvelope(PlaceCard);
export const PlacesQuery = Strict({
  ...PageQuery,
  city: Type.Optional(Type.String({ minLength: 2, maxLength: 60 })),
  category: Type.Optional(CategoryKey),
  audience: Type.Optional(Audience),
  kind: Type.Optional(
    Type.Union([Type.Literal("clinic"), Type.Literal("hospital")], {
      description: "Clinics only, by the type of the business: `hospital` is hospitals, `clinic` is every other kind. Left out: both. Salons ignore it",
    }),
  ),
  q: Type.Optional(Type.String({ minLength: 1, maxLength: 60, description: "Words in the place's or business's name" })),
});

export const PlaceDetail = Strict({
  ...cardFields,
  description: Nullable(Type.String()),
  venue: VenueView,
  photos: Type.Array(Photo),
  hours: Type.Array(Hours),
  bufferMinutes: Type.Integer(),
  registration: Nullable(Type.String({ description: "Clinics: registration number" })),
  serviceList: Type.Array(ServiceView, { description: "Bookable and paused services, in the place's order" }),
  staffList: Type.Array(StaffView, { description: "Bookable and paused staff, in the place's order" }),
  refunds: Strict({ fullHours: Type.Integer(), halfHours: Type.Integer(), halfPercent: Type.Integer() }),
  refundRule: Type.String({ description: "The refund rule in one sentence, for above the Pay button" }),
  changeHours: Type.Optional(ChangeHours),
  changeRule: Type.Optional(Nullable(Type.String(), { description: "The rule for changing the time, in one sentence" })),
  platformFee: Paise,
  status: PlaceStatus,
  canBook: Type.Boolean(),
  whyNot: Nullable(Type.String({ description: "Why nobody can book right now" })),
  rating: Type.Optional(Rating),
});
export type PlaceDetail = Static<typeof PlaceDetail>;
export const PlaceOne = Envelope(PlaceDetail);

// Times.

const ServiceIds = Type.String({
  pattern: "^[0-9a-f]{24}(,[0-9a-f]{24}){0,9}$",
  description: "Ids of the services, comma-separated, in the order they're done",
});
export const TimesQuery = Strict({
  date: Type.Optional(Day),
  services: ServiceIds,
  staffId: Type.Optional(ObjectIdString),
});
export const Times = Envelope(
  Strict({
    date: Day,
    minutes: Type.Integer({ description: "The services back to back" }),
    items: Paise,
    open: Type.Boolean({ description: "False when nobody who does these services works that day" }),
    bookable: Type.Boolean({ description: "Within how far ahead appointments go, and the place is taking bookings" }),
    staff: Type.Array(Strict({ id: ObjectIdString, name: Type.String(), title: Nullable(Type.String()) }), { description: "Who can do every one of the services" }),
    times: Type.Array(
      Strict({
        startAt: DateTime,
        endAt: DateTime,
        start: Type.String({ description: "HH:MM in India" }),
        end: Type.String(),
        free: Type.Boolean(),
        staffIds: Type.Array(ObjectIdString, { description: "Who is free then; with `staffId`, just them" }),
      }),
      { description: "Start times from the soonest allowed, in order" },
    ),
  }),
);

// Booking.

const ReturnTo = Type.String({
  maxLength: 500,
  description: "Where the checkout page sends the customer afterwards: this site, or the app's own link. `order=<id>` is added.",
});
const PatientInput = Strict(
  {
    name: Type.String({ minLength: 2, maxLength: 80 }),
    age: Type.Integer({ minimum: 0, maximum: 120 }),
    gender: Gender,
    forSelf: Type.Boolean({ description: "False when booking for someone else, such as a child or parent" }),
    reason: Type.Optional(Nullable(Type.String({ maxLength: 300, description: "What it's about. Only the clinic sees it" }))),
  },
  { description: "Clinics: who the appointment is for. Needed for clinics, not taken by salons" },
);
const ServiceIdList = Type.Array(ObjectIdString, { minItems: 1, maxItems: 10, uniqueItems: true, description: "The services, in the order they're done" });
export const BookBody = Strict({
  serviceIds: ServiceIdList,
  staffId: Type.Optional(Nullable(ObjectIdString, { description: "Leave out or null for whoever is free" })),
  startAt: DateTime,
  note: Type.Optional(Nullable(Type.String({ maxLength: 300, description: "For the place, for example a style you want" }))),
  patient: Type.Optional(PatientInput),
  coupon: Type.Optional(Type.String({ minLength: 3, maxLength: 20 })),
  returnTo: ReturnTo,
});
export const OffersBody = Strict({ serviceIds: ServiceIdList, code: Type.Optional(Type.String({ minLength: 3, maxLength: 20, description: "Check this code too" })) });
export const OffersOne = Envelope(
  Strict({
    offers: Type.Array(Offer),
    checked: Nullable(Strict({ code: Type.String(), discount: Paise, problem: Nullable(Type.String()) }), { description: "With `code`" }),
  }),
);
export const MoveBody = Strict({ startAt: DateTime });
export const MoveTimesQuery = Strict({ date: Type.Optional(Day) });
export const PayBody = Strict({ returnTo: ReturnTo });
export const CancelBody = Strict({ reason: Type.Optional(Type.String({ minLength: 2, maxLength: 300 })) });
export const OwnerCancelBody = Strict({ reason: Reason });

const Status = Type.Union([Type.Literal("awaiting_payment"), Type.Literal("confirmed"), Type.Literal("cancelled")]);
const Arrival = Nullable(Type.Union([Type.Literal("arrived"), Type.Literal("no_show")]));
const Money = Strict({ percent: Type.Integer(), amount: Paise });
export const Patient = Strict({ name: Type.String(), age: Type.Integer(), gender: Gender, forSelf: Type.Boolean(), reason: Nullable(Type.String()) });

const bookingFields = {
  id: ObjectIdString,
  orderNo: Type.Integer(),
  module: ApptModuleName,
  status: Status,
  place: Strict({
    id: ObjectIdString,
    name: Type.String(),
    address: Type.String(),
    city: Type.String(),
    point: Nullable(Point),
    photo: Nullable(Photo),
    removed: Type.Boolean({ description: "Taken down by Ruxstar" }),
  }),
  staff: Strict({ id: ObjectIdString, name: Type.String(), title: Nullable(Type.String()) }),
  anyStaff: Type.Boolean({ description: "The customer let the place pick whoever was free" }),
  business: Business,
  services: Type.Array(Strict({ id: ObjectIdString, name: Type.String(), category: Category, minutes: Type.Integer(), price: Paise })),
  minutes: Type.Integer(),
  startAt: DateTime,
  endAt: DateTime,
  note: Nullable(Type.String()),
  patient: Nullable(Patient),
  price: Strict({ items: Paise, discount: Paise, platformFee: Paise, total: Paise }),
  coupon: Nullable(AppliedCoupon),
  refundRule: Type.String(),
  refund: Nullable(Money, { description: "Cancelled: what came back" }),
  cancelledBy: Nullable(Type.Union([Type.Literal("customer"), Type.Literal("place"), Type.Literal("ruxstar")])),
  refunds: Type.Array(Strict({ amount: Paise, status: Type.Union([Type.Literal("pending"), Type.Literal("done")]), reason: Type.String(), at: DateTime })),
  arrival: Arrival,
  reason: Nullable(Type.String()),
  payBy: Nullable(DateTime, { description: "Unpaid, the time goes back after this" }),
  paymentPending: Type.Boolean({ description: "The bank is still confirming the last payment. Don't offer to pay again; look again shortly" }),
  movedFrom: Type.Optional(Nullable(DateTime, { description: "The customer changed the time; when it was before" })),
  createdAt: DateTime,
};
export const Booking = Strict({
  ...bookingFields,
  change: Type.Optional(
    Strict(
      { allowed: Type.Boolean(), until: Nullable(DateTime, { description: "The last moment to change it" }), used: Type.Boolean(), note: Type.String({ description: "Whether they can, or why not" }) },
      { description: "The customer's one change of time" },
    ),
  ),
  canCancel: Type.Boolean({ description: "It hasn't started, or it is unpaid" }),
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

// The owner's setup.

export const CreatePlaceBody = Strict({
  name: Type.String({ minLength: 2, maxLength: NAME_MAX }),
  description: Type.Optional(Nullable(Type.String({ maxLength: DESCRIPTION_MAX }))),
  venue: Venue,
  amenities: Type.Optional(Type.Array(Amenity, { maxItems: 12, uniqueItems: true })),
  hours: Type.Array(Hours, { maxItems: 7, description: "One entry per open weekday; leave a day out to close it" }),
  bufferMinutes: Type.Optional(Type.Integer({ minimum: 0, maximum: 120, multipleOf: 15, description: "Kept free after each appointment. Up to the rules' `maxBufferMinutes`" })),
  refunds: Type.Optional(Refunds),
  changeHours: Type.Optional(ChangeHours),
  audience: Type.Optional(Nullable(Audience)),
  registration: Type.Optional(Nullable(Type.String({ minLength: 3, maxLength: 60, description: "Clinics only" }))),
});
export const UpdatePlaceBody = Type.Partial(CreatePlaceBody, { additionalProperties: false, minProperties: 1 });

export const ServiceBody = Strict({
  name: Type.String({ minLength: 2, maxLength: NAME_MAX }),
  description: Type.Optional(Nullable(Type.String({ maxLength: 500 }))),
  category: CategoryKey,
  minutes: Minutes,
  price: Price,
  staffIds: Type.Optional(Type.Array(ObjectIdString, { maxItems: 200, uniqueItems: true, description: "Who can do it; empty or left out for everyone" })),
  status: Type.Optional(LiveOrPaused),
});
export const UpdateServiceBody = Type.Partial(ServiceBody, { additionalProperties: false, minProperties: 1 });

export const StaffBody = Strict({
  name: Type.String({ minLength: 2, maxLength: 60 }),
  title: Type.Optional(Nullable(Type.String({ maxLength: 80, description: "A role, or a doctor's qualifications and speciality" }))),
  about: Type.Optional(Nullable(Type.String({ maxLength: 500 }))),
  hours: Type.Array(Hours, { maxItems: 7, description: "When they work; leave a day out for a day off" }),
  seats: Type.Optional(Seats),
  status: Type.Optional(LiveOrPaused),
});
export const UpdateStaffBody = Type.Partial(StaffBody, { additionalProperties: false, minProperties: 1 });

export const VendorPlace = Strict({
  ...PlaceDetail.properties,
  publishedAt: Nullable(DateTime),
  removal: Nullable(Strict({ reason: Type.String(), at: DateTime })),
  missing: Type.Array(Type.String(), { description: "What it needs before it can be published" }),
  upcoming: Type.Integer({ description: "Paid appointments still to come" }),
});
export type VendorPlace = Static<typeof VendorPlace>;
export const VendorPlaceOne = Envelope(VendorPlace);
export const VendorPlaceList = ListEnvelope(VendorPlace);

// The desk: the owner and their team.

export const DeskPlace = Strict({
  id: ObjectIdString,
  module: ApptModuleName,
  name: Type.String(),
  business: Business,
  status: PlaceStatus,
  staff: Type.Integer(),
  owner: Type.Boolean(),
  permissions: Type.Array(Type.String(), { description: "The owner has every one" }),
});
export const DeskPlaceList = ListEnvelope(DeskPlace);

const BoardBooking = Strict({
  id: ObjectIdString,
  orderNo: Type.Integer(),
  customerName: Type.String(),
  customerPhone: Nullable(Type.String({ description: "Null while unpaid" })),
  status: Status,
  arrival: Arrival,
  services: Type.Array(Type.String()),
  startAt: DateTime,
  endAt: DateTime,
  heldUntil: Type.String({ format: "date-time", description: "The staff member is free again: the end and the place's gap" }),
  payBy: Nullable(DateTime, { description: "Unpaid, the time goes back after this" }),
  seat: Type.Optional(Type.Integer({ description: "Which of the person's places it has, from 1" })),
  patient: Nullable(Strict({ name: Type.String(), age: Type.Integer(), gender: Gender })),
});
export const BoardQuery = Strict({ date: Type.Optional(Day) });
export const Board = Envelope(
  Strict({
    place: Strict({ id: ObjectIdString, name: Type.String() }),
    date: Day,
    staff: Type.Array(
      Strict({
        id: ObjectIdString,
        name: Type.String(),
        title: Nullable(Type.String()),
        status: LiveOrPaused,
        seats: Type.Optional(Seats),
        window: Nullable(Strict({ open: Type.String(), close: Type.String(), startAt: DateTime, endAt: DateTime }), { description: "Null on their day off" }),
        bookings: Type.Array(BoardBooking, { description: "Paid ones, and unpaid ones someone is paying for now" }),
        blocks: Type.Array(Strict({ startAt: DateTime, endAt: DateTime, note: Nullable(Type.String()), by: Nullable(Type.String()) })),
      }),
    ),
    totals: Strict({ booked: Type.Integer(), arrived: Type.Integer(), noShow: Type.Integer(), blockedMinutes: Type.Integer() }),
  }),
);
export const BlockBody = Strict({
  staffId: ObjectIdString,
  startAt: DateTime,
  endAt: DateTime,
  note: Type.Optional(Type.String({ maxLength: 200, description: "For example \"Lunch\", \"Leave\" or \"Walk-in\"" })),
});
export const UnblockBody = Strict({ staffId: ObjectIdString, startAt: DateTime, endAt: DateTime });
export const BlockResult = Envelope(Strict({ done: Type.Integer({ description: "Quarter hours changed" }) }));

export const DeskBooking = Strict({
  ...bookingFields,
  customer: Strict({ name: Type.String(), phone: Nullable(Type.String()) }),
  vendorShare: Paise,
  canCancel: Type.Boolean({ description: "Paid, not cancelled, and not over" }),
});
export type DeskBooking = Static<typeof DeskBooking>;
export const DeskBookingOne = Envelope(DeskBooking);
export const DeskBookingList = ListEnvelope(DeskBooking);
export const DeskBookingsQuery = Strict({
  ...PageQuery,
  view: Type.Optional(
    Type.Union([Type.Literal("upcoming"), Type.Literal("past"), Type.Literal("all")], { default: "upcoming", description: "upcoming: paid and still to come" }),
  ),
});
export const ArrivalBody = Strict({ status: Type.Union([Type.Literal("arrived"), Type.Literal("no_show")]) });

// The console.

export const ConsolePlace = Strict({
  ...cardFields,
  status: PlaceStatus,
  vendorId: ObjectIdString,
  removal: Nullable(Strict({ reason: Type.String(), at: DateTime })),
  createdAt: DateTime,
});
export const ConsolePlaceList = ListEnvelope(ConsolePlace);
export const ConsolePlacesQuery = Strict({
  ...PageQuery,
  status: Type.Optional(PlaceStatus),
  q: Type.Optional(Type.String({ minLength: 1, maxLength: 60, description: "Words in the place's or business's name" })),
});
export const ConsolePlaceOne = Envelope(Strict({ place: VendorPlace, bookings: Strict({ upcoming: Type.Integer(), total: Type.Integer(), cancelled: Type.Integer() }) }));
export const TakeDownBody = Strict({ reason: Type.String({ minLength: 5, maxLength: 300, description: "The owner and every customer refunded are told" }) });
export const TakeDownResult = Envelope(Strict({ place: VendorPlace, refunded: Type.Integer({ description: "Appointments refunded" }) }));
