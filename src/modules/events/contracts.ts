import { Type, type Static, type TSchema } from "typebox";
import { DateTime, Envelope, ListEnvelope, ObjectIdString, PageQuery, Paise, Strict } from "../../contracts/common.js";
import { AppliedCoupon, Offer } from "../coupons/contracts.js";
import { InvoiceRefs } from "../invoices/contracts.js";
import { Rating, ReviewEligibility } from "../reviews/contracts.js";
import { Point } from "../vendor/contracts.js";

const Nullable = <T extends TSchema>(schema: T, options?: { description: string }) => Type.Union([schema, Type.Null()], options);

/** Tickets in one order, people or players. */
export const MAX_PER_ORDER = 10;
/** ₹1,00,000 a ticket or team. */
export const MAX_TICKET_PRICE = 1_00_000_00;
export const MAX_CAPACITY = 100_000;
/** One event runs for up to this many days, so a ticket gets one entry on each. */
export const MAX_EVENT_DAYS = 14;
export const TITLE_MAX = 80;
export const DESCRIPTION_MAX = 2000;

export const EventKind = Type.Union([Type.Literal("show"), Type.Literal("sports"), Type.Literal("meetup")], {
  description: "show: concerts and live shows. sports: matches and tournaments. meetup: workshops, talks and meetups",
});
const Refunds = Type.Union([Type.Literal("standard"), Type.Literal("none")], {
  description: "standard: customers can cancel for a full refund until Ruxstar's refund hours before the start. none: no refunds",
});
const Phone = Type.String({ pattern: "^[6-9][0-9]{9}$", description: "10 digits" });

// The organiser's side.

const TierBody = Strict({
  id: Type.Optional(Type.String({ maxLength: 40, description: "When editing: the ticket type it changes. Leave out for a new one" })),
  name: Type.String({ minLength: 1, maxLength: 40, description: "For example General, VIP or Early bird" }),
  price: Type.Integer({ minimum: 0, maximum: MAX_TICKET_PRICE, description: "Paise per person, or per team for team entries. 0 is free" }),
  capacity: Type.Integer({ minimum: 1, maximum: MAX_CAPACITY, description: "People, or teams for team entries" }),
});
const QuestionBody = Strict({
  id: Type.Optional(Type.String({ maxLength: 40 })),
  label: Type.String({ minLength: 3, maxLength: 80, description: "Asked for each ticket holder, for example T-shirt size" }),
  required: Type.Boolean(),
});
const VenueBody = Strict({
  name: Type.String({ minLength: 2, maxLength: 80 }),
  address: Type.String({ minLength: 5, maxLength: 200 }),
  city: Type.String({ minLength: 2, maxLength: 60 }),
  point: Type.Optional(Nullable(Point)),
});
const OnlineBody = Strict({
  link: Type.String({ pattern: "^https://", maxLength: 500, description: "The meeting link. Only people with a ticket see it" }),
});
const TeamBody = Strict(
  { min: Type.Integer({ minimum: 1, maximum: 50 }), max: Type.Integer({ minimum: 1, maximum: 50 }) },
  { description: "Team entries: the captain pays one price per team and names this many players, each with a ticket" },
);

const eventFields = {
  title: Type.String({ minLength: 3, maxLength: TITLE_MAX }),
  description: Nullable(Type.String({ maxLength: DESCRIPTION_MAX })),
  kind: EventKind,
  venue: Nullable(VenueBody, { description: "Null for an online event" }),
  online: Nullable(OnlineBody, { description: "Set for an online event, which has no venue and nothing to scan" }),
  startsAt: DateTime,
  endsAt: DateTime,
  team: Nullable(TeamBody),
  tiers: Type.Array(TierBody, { minItems: 1, maxItems: 10, description: "Ruxstar sets how many; GET /v1/events/rules says" }),
  questions: Type.Array(QuestionBody, { maxItems: 10, description: "Ruxstar sets how many; GET /v1/events/rules says" }),
  refunds: Refunds,
};
export const CreateEventBody = Strict(eventFields);
export const UpdateEventBody = Strict(
  {
    title: Type.Optional(eventFields.title),
    description: Type.Optional(eventFields.description),
    kind: Type.Optional(eventFields.kind),
    venue: Type.Optional(eventFields.venue),
    online: Type.Optional(eventFields.online),
    startsAt: Type.Optional(eventFields.startsAt),
    endsAt: Type.Optional(eventFields.endsAt),
    team: Type.Optional(eventFields.team),
    tiers: Type.Optional(eventFields.tiers),
    questions: Type.Optional(eventFields.questions),
    refunds: Type.Optional(eventFields.refunds),
  },
  {
    minProperties: 1,
    description:
      "Send only what changes. `tiers` and `questions` replace the lists: keep a ticket type's id to change it. A type with sales can't be " +
      "removed or go below what's sold, and team entries can't change once anything is sold. Ticket holders are told when the time or place changes.",
  },
);
export const CancelEventBody = Strict({
  reason: Type.String({ minLength: 5, maxLength: 300, description: "Every ticket holder is told" }),
});

export const EventParams = Strict({ id: ObjectIdString });
export const BusinessEventsParams = Strict({ id: ObjectIdString });

const Photo = Nullable(Strict({ url: Type.String(), width: Type.Integer(), height: Type.Integer() }));
const Venue = Strict({ name: Type.String(), address: Type.String(), city: Type.String(), point: Nullable(Point) });

export const Visibility = Type.Union([Type.Literal("public"), Type.Literal("members")], {
  description: "public: listed and open to everyone. members: only the community's members see it and book; business events are always public",
});
const Business = Strict({ id: ObjectIdString, name: Type.String() });
const BusinessOrNull = Nullable(Business, { description: "The events business running it. Null on a community's event: see `host`" });
export const EventHost = Strict(
  {
    kind: Type.Union([Type.Literal("business"), Type.Literal("community")]),
    business: Nullable(Business),
    community: Nullable(
      Strict({
        id: ObjectIdString,
        name: Type.String(),
        slug: Type.String(),
        kind: Type.Union([Type.Literal("general"), Type.Literal("college"), Type.Literal("club")]),
        institutionId: Nullable(ObjectIdString, { description: "The institution of a college community or club, which gets the ticket money" }),
      }),
    ),
  },
  { description: "Who runs it, to show “by …”: an events business, or a community (its admins and posters)" },
);
export type EventHost = Static<typeof EventHost>;

const cardFields = {
  id: ObjectIdString,
  title: Type.String(),
  kind: EventKind,
  business: BusinessOrNull,
  host: EventHost,
  visibility: Visibility,
  photo: Photo,
  startsAt: DateTime,
  endsAt: DateTime,
  city: Nullable(Type.String()),
  venueName: Nullable(Type.String()),
  online: Type.Boolean(),
  team: Type.Boolean({ description: "Team entries: the price is per team" }),
  priceFrom: Paise,
  free: Type.Boolean({ description: "Every ticket type is free" }),
  soldOut: Type.Boolean(),
  left: Type.Integer({ minimum: 0, description: "Tickets (or teams) left across every type" }),
};
export const EventCard = Strict(cardFields);
export type EventCard = Static<typeof EventCard>;
export const EventList = ListEnvelope(EventCard);
export const EventsQuery = Strict({
  ...PageQuery,
  city: Type.Optional(Type.String({ minLength: 2, maxLength: 60 })),
  kind: Type.Optional(EventKind),
  q: Type.Optional(Type.String({ minLength: 1, maxLength: 60, description: "Words in the title or the organiser's name" })),
  institutionId: Type.Optional(ObjectIdString),
  from: Type.Optional(Type.String({ pattern: "^\\d{4}-\\d{2}-\\d{2}$", description: "On this day or later, in India" })),
  to: Type.Optional(Type.String({ pattern: "^\\d{4}-\\d{2}-\\d{2}$", description: "On this day or earlier, in India" })),
  price: Type.Optional(Type.Union([Type.Literal("free"), Type.Literal("paid")])),
});
export const EventCollegeList = ListEnvelope(Strict({ id: ObjectIdString, name: Type.String(), city: Type.String() }));
export const EventAlert = Strict({ id: ObjectIdString, city: Type.String() });
export const EventAlertList = ListEnvelope(EventAlert);
export const EventAlertOne = Envelope(EventAlert);
export const AlertBody = Strict({ city: Type.String({ minLength: 2, maxLength: 60 }) });

const TierView = Strict({
  id: Type.String(),
  name: Type.String(),
  price: Paise,
  left: Type.Integer({ minimum: 0, description: "Tickets (or teams) that can be bought now" }),
  soldOut: Type.Boolean(),
});
const Question = Strict({ id: Type.String(), label: Type.String(), required: Type.Boolean() });
const RefundRule = Strict({
  policy: Refunds,
  until: Nullable(DateTime, { description: "Cancel before this for a full refund; null with no refunds" }),
  hours: Type.Integer({ description: "Hours before the start that refunds stop" }),
});

const MyWait = Strict({
  id: ObjectIdString,
  tierId: Type.String(),
  quantity: Type.Integer(),
  status: Type.Union([Type.Literal("waiting"), Type.Literal("offered")]),
  position: Nullable(Type.Integer({ description: "1 is next; null once seats are offered" })),
  offeredUntil: Nullable(DateTime, { description: "Book before this, or the seats go to the next person" }),
});

export const EventDetail = Strict({
  ...cardFields,
  description: Nullable(Type.String()),
  venue: Nullable(Venue),
  onlineLink: Nullable(Type.String({ description: "Only for people with a confirmed ticket" })),
  teamSize: Nullable(Strict({ min: Type.Integer(), max: Type.Integer() })),
  tiers: Type.Array(TierView),
  questions: Type.Array(Question),
  refunds: RefundRule,
  platformFee: Paise,
  status: Type.Union([Type.Literal("live"), Type.Literal("cancelled"), Type.Literal("ended")]),
  cancelReason: Nullable(Type.String()),
  canBuy: Type.Boolean(),
  whyNot: Nullable(Type.String({ description: "Why tickets can't be bought now" })),
  myOrders: Type.Array(
    Strict({ id: ObjectIdString, orderNo: Type.Integer(), status: Type.String(), tickets: Type.Integer() }),
    { description: "Your orders for it, newest first" },
  ),
  myWaits: Type.Array(MyWait),
  maxPerOrder: Type.Integer(),
  rating: Type.Optional(Rating),
});
export type EventDetail = Static<typeof EventDetail>;
export const EventOne = Envelope(EventDetail);

const VendorTier = Strict({
  id: Type.String(),
  name: Type.String(),
  price: Paise,
  capacity: Type.Integer(),
  sold: Type.Integer({ description: "Paid or free tickets (or teams) confirmed" }),
  held: Type.Integer({ description: "Waiting for payment, or held for someone on the waitlist" }),
  left: Type.Integer(),
});
export const VendorEvent = Strict({
  ...cardFields,
  description: Nullable(Type.String()),
  venue: Nullable(Venue),
  onlineLink: Nullable(Type.String()),
  teamSize: Nullable(Strict({ min: Type.Integer(), max: Type.Integer() })),
  tiers: Type.Array(VendorTier),
  questions: Type.Array(Question),
  refunds: Refunds,
  status: Type.Union([Type.Literal("draft"), Type.Literal("live"), Type.Literal("cancelled"), Type.Literal("ended")]),
  publishedAt: Nullable(DateTime),
  cancellation: Nullable(Strict({ by: Type.Union([Type.Literal("vendor"), Type.Literal("staff")]), reason: Type.String(), at: DateTime })),
  counts: Strict({
    tickets: Type.Integer({ description: "Confirmed tickets, one per person" }),
    checkedIn: Type.Integer({ description: "Tickets checked in today" }),
    waiting: Type.Integer({ description: "People on the waitlist" }),
  }),
  money: Strict({
    sales: Paise,
    share: Paise,
    commissionBps: Type.Integer(),
  }),
  missing: Type.Array(Type.String(), { description: "What publishing still needs, in words" }),
  createdAt: DateTime,
  updatedAt: DateTime,
});
export type VendorEvent = Static<typeof VendorEvent>;
export const VendorEventOne = Envelope(VendorEvent);
export const VendorEventList = ListEnvelope(VendorEvent);

const BookingTicket = Strict({
  id: ObjectIdString,
  name: Type.String(),
  phone: Nullable(Type.String()),
  tier: Type.String(),
  code: Type.String(),
  answers: Type.Array(Strict({ label: Type.String(), answer: Type.String() })),
  status: Type.Union([Type.Literal("awaiting_payment"), Type.Literal("valid"), Type.Literal("cancelled")]),
  lastIn: Nullable(DateTime),
});
export const Booking = Strict({
  id: ObjectIdString,
  orderNo: Type.Integer(),
  status: Type.Union([Type.Literal("awaiting_payment"), Type.Literal("confirmed"), Type.Literal("cancelled")]),
  team: Nullable(Type.String()),
  total: Paise,
  share: Paise,
  refunded: Paise,
  tickets: Type.Array(BookingTicket),
  createdAt: DateTime,
});
export type Booking = Static<typeof Booking>;
export const BookingList = ListEnvelope(Booking);
export const BookingsQuery = Strict({
  ...PageQuery,
  status: Type.Optional(Type.Union([Type.Literal("confirmed"), Type.Literal("cancelled")])),
});

// A community's events, run by its admins and posters.

const PAID_RULE =
  "Paid ticket types only in a college community or one of its clubs, while the institution is verified, not on hold, and has a bank " +
  "account set: the organiser's share goes to the institution. Anywhere else every ticket type is free.";
export const CommunityEventBody = Strict({ ...eventFields, visibility: Type.Optional(Visibility) }, { description: PAID_RULE });
export const CommunityEventPatch = Strict(
  { ...UpdateEventBody.properties, visibility: Type.Optional(Visibility) },
  { minProperties: 1, description: `Send only what changes, as with an organiser's event. ${PAID_RULE}` },
);
export const CommunityEventParams = Strict({ id: ObjectIdString, eventId: ObjectIdString });
export const CommunityEventCard = Strict({
  ...cardFields,
  status: Type.Union([Type.Literal("draft"), Type.Literal("live"), Type.Literal("cancelled"), Type.Literal("ended")], {
    description: "Drafts are listed for the community's admins and posters only",
  }),
});
export const CommunityEventList = ListEnvelope(CommunityEventCard);
export const CheckInBody = Strict(
  {
    qr: Type.Optional(Type.String({ minLength: 1, maxLength: 200, description: "What the camera read" })),
    code: Type.Optional(Type.String({ minLength: 6, maxLength: 6, description: "The ticket's six letters, typed in: recorded as by hand" })),
  },
  { minProperties: 1, maxProperties: 1, description: "The QR code read, or the six letters" },
);

export const EventRulesView = Strict({
  refundHours: Type.Integer(),
  waitlistHours: Type.Integer(),
  maxTicketTypes: Type.Integer(),
  maxQuestions: Type.Integer(),
  maxPerOrder: Type.Integer(),
  maxDays: Type.Integer(),
  commissionBps: Type.Integer(),
  platformFee: Paise,
});
export const EventRulesOne = Envelope(EventRulesView);

// The customer's side.

const ReturnTo = Type.String({
  maxLength: 500,
  description: "Where the checkout page sends the customer afterwards: this site, or the app's own link. `order=<id>` is added.",
});
const HolderBody = Strict({
  tierId: Type.String({ maxLength: 40, description: "Ignored for team entries: the team's ticket type is used" }),
  name: Type.String({ minLength: 2, maxLength: 60 }),
  phone: Phone,
  username: Type.Optional(Type.String({ minLength: 3, maxLength: 21, description: "Share the ticket with this person on Ruxstar once it's booked" })),
  answers: Type.Optional(Type.Array(Strict({ id: Type.String({ maxLength: 40 }), answer: Type.String({ minLength: 1, maxLength: 200 }) }), { maxItems: 10 })),
});
export const CreateTicketsBody = Strict({
  tickets: Type.Array(HolderBody, { minItems: 1, maxItems: 50, description: "One per person, or per player for a team entry" }),
  team: Type.Optional(Strict({ tierId: Type.String({ maxLength: 40 }), name: Type.String({ minLength: 2, maxLength: 60 }) })),
  waitlistId: Type.Optional(ObjectIdString),
  coupon: Type.Optional(Type.String({ minLength: 3, maxLength: 20, description: "A coupon code for the tickets; free tickets ignore it" })),
  returnTo: ReturnTo,
});
export const PayTicketsBody = Strict({ returnTo: ReturnTo });
export const EventOffersQuery = Strict({
  items: Type.Optional(
    Type.Integer({ minimum: 0, maximum: MAX_TICKET_PRICE * MAX_PER_ORDER, description: "Paise of the tickets picked, before the platform fee; the cheapest paid ticket when left out" }),
  ),
  code: Type.Optional(Type.String({ minLength: 3, maxLength: 20, description: "Check this code too" })),
});
export const EventOffersOne = Envelope(
  Strict({
    offers: Type.Array(Offer),
    checked: Nullable(Strict({ code: Type.String(), discount: Paise, problem: Nullable(Type.String()) }), { description: "With `code`" }),
  }),
);
export const JoinWaitlistBody = Strict({
  tierId: Type.String({ maxLength: 40 }),
  quantity: Type.Integer({ minimum: 1, maximum: MAX_PER_ORDER }),
});
export const WaitParams = Strict({ id: ObjectIdString });

const TicketView = Strict({
  id: ObjectIdString,
  name: Type.String(),
  phone: Nullable(Type.String()),
  tier: Type.String(),
  team: Nullable(Type.String()),
  code: Type.String({ description: "Six letters the gate can type in instead of scanning" }),
  qr: Nullable(Type.String({ description: "What the QR code holds; only on valid tickets" })),
  status: Type.Union([Type.Literal("awaiting_payment"), Type.Literal("valid"), Type.Literal("cancelled")]),
  checkedInAt: Nullable(DateTime, { description: "The latest entry" }),
  sharedWith: Nullable(Strict({ name: Type.String(), username: Nullable(Type.String()) }), { description: "Who the buyer shared it with" }),
});
export const ShareTicketBody = Strict({ username: Type.String({ minLength: 3, maxLength: 21 }) });
export const TicketOrder = Strict({
  id: ObjectIdString,
  orderNo: Type.Integer(),
  status: Type.Union([Type.Literal("awaiting_payment"), Type.Literal("confirmed"), Type.Literal("cancelled")]),
  event: Strict({
    id: ObjectIdString,
    title: Type.String(),
    startsAt: DateTime,
    endsAt: DateTime,
    venueName: Nullable(Type.String()),
    address: Nullable(Type.String()),
    city: Nullable(Type.String()),
    online: Type.Boolean(),
    onlineLink: Nullable(Type.String()),
    photo: Photo,
    cancelled: Type.Boolean(),
  }),
  business: BusinessOrNull,
  host: EventHost,
  lines: Type.Array(Strict({ tierId: Type.String(), name: Type.String(), quantity: Type.Integer(), unitPrice: Paise })),
  team: Nullable(Type.String()),
  price: Strict({ items: Paise, platformFee: Paise, total: Paise, discount: Type.Optional(Paise) }),
  coupon: Type.Optional(Nullable(AppliedCoupon)),
  refund: Nullable(Strict({ amount: Paise, status: Type.Union([Type.Literal("pending"), Type.Literal("done")]), reason: Nullable(Type.String()) })),
  reason: Nullable(Type.String()),
  canCancel: Type.Boolean(),
  cancelUntil: Nullable(DateTime, { description: "Cancel before this for a full refund" }),
  payBy: Nullable(DateTime, { description: "Unpaid orders give their seats back after this" }),
  paymentPending: Type.Boolean({ description: "The bank is still confirming the last payment. Don't offer to pay again; look again shortly" }),
  tickets: Type.Array(TicketView),
  sharedBy: Nullable(Type.String(), {
    description: "Set when someone else bought it and shared a ticket with you: only your tickets are listed, prices are 0 and only they can cancel",
  }),
  invoices: InvoiceRefs,
  ...ReviewEligibility,
  createdAt: DateTime,
});
export type TicketOrder = Static<typeof TicketOrder>;
export const TicketOrderOne = Envelope(TicketOrder);
export const TicketOrderList = ListEnvelope(TicketOrder);
export const PlacedTickets = Envelope(
  Strict({ order: TicketOrder, checkoutUrl: Nullable(Type.String({ description: "Null when it was free and is confirmed already" })) }),
);
export const CheckoutLinkOne = Envelope(Strict({ checkoutUrl: Type.String() }));
export const MyTicketsQuery = Strict({
  ...PageQuery,
  view: Type.Optional(Type.Union([Type.Literal("upcoming"), Type.Literal("past")], { default: "upcoming" })),
});
export const WaitOne = Envelope(MyWait);

// The gate.

export const StaffPermission = Type.Union(
  [
    Type.Literal("scan.entry"),
    Type.Literal("scan.exit"),
    Type.Literal("counts"),
    Type.Literal("guests"),
    Type.Literal("sales"),
    Type.Literal("refunds"),
    Type.Literal("staff"),
  ],
  {
    description:
      "scan.entry: let people in. scan.exit: record people leaving. counts: the live gate dashboard and scan history. guests: the guest list and ticket problems. " +
      "sales: money collected, to look at. refunds: refund a booking in full. staff: add and change staff, giving only what they have themselves",
  },
);
const Gate = Strict({ id: Type.String(), name: Type.String() });
export const GateSetup = Strict({
  gates: Type.Array(Gate),
  exits: Type.Boolean({ description: "People are scanned out too, and a second entry while inside is refused" }),
  reentry: Type.Boolean({ description: "With exits: people who left can come back in" }),
});
export const MAX_GATES = 20;
export const GateSetupBody = Strict({
  gates: Type.Array(Strict({ id: Type.Optional(Type.String({ maxLength: 40, description: "Keep it to rename a gate" })), name: Type.String({ minLength: 1, maxLength: 40 }) }), {
    maxItems: MAX_GATES,
  }),
  exits: Type.Boolean(),
  reentry: Type.Boolean(),
});
export const GateSetupOne = Envelope(GateSetup);

export const DeskEvent = Strict({
  id: ObjectIdString,
  title: Type.String(),
  business: BusinessOrNull,
  host: EventHost,
  startsAt: DateTime,
  endsAt: DateTime,
  venueName: Nullable(Type.String()),
  photo: Photo,
  today: Type.Boolean({ description: "Tickets can be checked in today" }),
  days: Type.Array(Type.String({ description: "YYYY-MM-DD, in India" })),
  counts: Strict({ tickets: Type.Integer(), inToday: Type.Integer() }),
  canSeeGuests: Type.Boolean(),
  role: Type.Union([Type.Literal("owner"), Type.Literal("team")]),
  can: Type.Array(StaffPermission, { description: "What you may do at this event" }),
  gate: GateSetup,
  mine: Nullable(
    Strict({
      id: ObjectIdString,
      gateId: Nullable(Type.String(), { description: "The only gate you can scan at; null for any" }),
      from: Nullable(DateTime),
      until: Nullable(DateTime),
      dutySince: Nullable(DateTime, { description: "On duty since; null when off" }),
    }),
    { description: "Your place when you were added to this event only; null for its organiser and the business's team" },
  ),
});
export const DeskEventList = ListEnvelope(DeskEvent);
export const DeskEventOne = Envelope(DeskEvent);

const ScanTicket = Strict({ id: ObjectIdString, name: Type.String(), tier: Type.String(), team: Nullable(Type.String()), code: Type.String() });
export const ScanResult = Strict({
  result: Type.Union(
    [
      Type.Literal("ok"),
      Type.Literal("inside"),
      Type.Literal("wrong_event"),
      Type.Literal("wrong_day"),
      Type.Literal("cancelled"),
      Type.Literal("unknown"),
    ],
    {
      description:
        "ok (green): let them in. inside (amber): already checked in today, let them back in. wrong_event, wrong_day, cancelled, unknown (red): don't",
    },
  ),
  ticket: Nullable(ScanTicket),
  firstAt: Nullable(DateTime, { description: "With inside: when they first came in today" }),
  message: Type.String(),
  admit: Type.Boolean({ description: "Let them in. With exits scanned, `inside` means don't" }),
  counts: Strict({ tickets: Type.Integer(), inToday: Type.Integer() }),
});
export const ScanResultOne = Envelope(ScanResult);
const GateId = Type.Optional(Nullable(Type.String({ maxLength: 40 }), { description: "The gate you're at. Someone assigned to a gate always scans there" }));
export const ScanBody = Strict({ qr: Type.String({ minLength: 1, maxLength: 200, description: "What the camera read" }), gateId: GateId });
export const ByHandBody = Type.Optional(Nullable(Strict({ gateId: GateId })));
export const ExitResult = Strict({
  result: Type.Union([Type.Literal("ok"), Type.Literal("not_inside"), Type.Literal("wrong_event"), Type.Literal("unknown")]),
  ticket: Nullable(ScanTicket),
  message: Type.String(),
  counts: Strict({ tickets: Type.Integer(), inToday: Type.Integer() }),
});
export const ExitResultOne = Envelope(ExitResult);
export const LookupQuery = Strict({
  q: Type.String({ minLength: 4, maxLength: 20, description: "A ticket's six letters, or a phone number's 10 digits" }),
});
export const LookupList = ListEnvelope(
  Strict({
    ...ScanTicket.properties,
    phone: Type.String({ description: "The last four digits only" }),
    status: Type.Union([Type.Literal("awaiting_payment"), Type.Literal("valid"), Type.Literal("cancelled")]),
    inToday: Nullable(DateTime),
    inside: Type.Boolean({ description: "In now, as far as the gates know" }),
  }),
);
export const TicketParams = Strict({ id: ObjectIdString, ticketId: ObjectIdString });

export const OfflineList = Envelope(
  Strict({
    eventId: ObjectIdString,
    day: Type.String(),
    at: DateTime,
    gate: GateSetup,
    tickets: Type.Array(
      Strict({
        h: Type.String({ description: "SHA-256 of the QR text, hex" }),
        id: ObjectIdString,
        c: Type.String({ description: "The six letters" }),
        n: Type.String({ description: "The holder's name" }),
        t: Type.String({ description: "The ticket type" }),
        p: Type.String({ description: "SHA-256 of the phone's 10 digits, hex, for looking up by phone" }),
        s: Type.Union([Type.Literal("v"), Type.Literal("x")], { description: "v: valid. x: cancelled" }),
        i: Nullable(DateTime, { description: "When they first came in today" }),
        o: Type.Boolean({ description: "They left and are outside now" }),
      }),
    ),
  }),
);
export const SyncBody = Strict({
  scans: Type.Array(
    Strict({
      ticketId: ObjectIdString,
      at: DateTime,
      manual: Type.Boolean(),
      fresh: Type.Boolean({ description: "This phone showed green: it thought they were coming in for the first time today" }),
      kind: Type.Optional(Type.Union([Type.Literal("entry"), Type.Literal("exit")], { default: "entry" })),
      gateId: GateId,
    }),
    { minItems: 1, maxItems: 500 },
  ),
});
export const SyncResult = Envelope(
  Strict({
    saved: Type.Integer(),
    clashes: Type.Array(Strict({ ticketId: ObjectIdString, name: Type.String(), code: Type.String(), firstAt: DateTime }), {
      description: "Let in as new on two phones while offline",
    }),
    counts: Strict({ tickets: Type.Integer(), inToday: Type.Integer() }),
  }),
);

export const GuestsQuery = Strict({
  ...PageQuery,
  view: Type.Optional(
    Type.Union([Type.Literal("all"), Type.Literal("arrived"), Type.Literal("not_arrived"), Type.Literal("inside"), Type.Literal("doubles")], {
      default: "all",
      description: "inside: in now, for events that scan exits. doubles: let in as new on two phones while offline",
    }),
  ),
});
export const GuestList = ListEnvelope(
  Strict({
    ...ScanTicket.properties,
    phone: Nullable(Type.String()),
    inToday: Nullable(DateTime),
    by: Nullable(Type.String({ description: "Who checked them in today" })),
    manual: Type.Boolean(),
    clash: Type.Boolean({ description: "Let in as new on two phones while offline" }),
    inside: Type.Boolean({ description: "In now, as far as the gates know" }),
  }),
);

// The people an organiser adds to one event.

const Person = Strict({ id: ObjectIdString, name: Type.String(), username: Nullable(Type.String()), avatar: Nullable(Type.String()) });
const Window = {
  from: Type.Optional(Nullable(DateTime, { description: "Their access starts then; null for at once" })),
  until: Type.Optional(Nullable(DateTime, { description: "Their access ends then; null for never" })),
};
const Permissions = Type.Array(StaffPermission, { minItems: 1, maxItems: 7, uniqueItems: true });
export const AddStaffBody = Strict({ username: Type.String({ minLength: 3, maxLength: 21 }), permissions: Permissions, gateId: GateId, ...Window });
export const ChangeStaffBody = Strict({ permissions: Type.Optional(Permissions), gateId: GateId, ...Window }, { minProperties: 1 });
export const StaffParams = Strict({ id: ObjectIdString, staffId: ObjectIdString });
export const EventStaffView = Strict({
  id: ObjectIdString,
  person: Person,
  status: Type.Union([Type.Literal("invited"), Type.Literal("active")]),
  permissions: Type.Array(StaffPermission),
  gateId: Nullable(Type.String()),
  from: Nullable(DateTime),
  until: Nullable(DateTime),
  needsVerification: Type.Boolean({ description: "Something they were given works only once they're verified" }),
  signedIn: Type.Boolean({ description: "Their phone asked for this event in the last 3 minutes" }),
  dutySince: Nullable(DateTime),
  scans: Strict({ let: Type.Integer(), out: Type.Integer(), duplicates: Type.Integer(), refused: Type.Integer() }),
  canChange: Type.Boolean({ description: "You may change or remove them" }),
});
export type EventStaffView = Static<typeof EventStaffView>;
export const EventStaffOne = Envelope(EventStaffView);
export const EventStaffList = ListEnvelope(EventStaffView);
export const EventInvite = Strict({
  id: ObjectIdString,
  event: Strict({ id: ObjectIdString, title: Type.String(), startsAt: DateTime, endsAt: DateTime, venueName: Nullable(Type.String()), by: Type.String() }),
  permissions: Type.Array(StaffPermission),
  gate: Nullable(Type.String()),
  from: Nullable(DateTime),
  until: Nullable(DateTime),
});
export const EventInviteList = ListEnvelope(EventInvite);
export const InviteParams = Strict({ inviteId: ObjectIdString });
export const DutyBody = Strict({ on: Type.Boolean() });
export const StaffHistoryList = ListEnvelope(
  Strict({ id: ObjectIdString, at: DateTime, by: Type.String(), person: Type.String(), what: Type.String({ description: "A sentence, ready to show" }) }),
);

const Tally = { first: Type.Integer(), reentries: Type.Integer(), exits: Type.Integer(), duplicates: Type.Integer(), refused: Type.Integer() };
export const LiveGates = Strict({
  at: DateTime,
  day: Type.String(),
  exits: Type.Boolean(),
  totals: Strict({ ...Tally, inside: Type.Integer({ description: "First entries + re-entries − exits, across the whole venue" }), tickets: Type.Integer() }),
  gates: Type.Array(
    Strict({
      id: Nullable(Type.String(), { description: "Null: scanned without picking a gate" }),
      name: Type.String(),
      ...Tally,
      staff: Strict({ assigned: Type.Integer(), signedIn: Type.Integer(), onDuty: Type.Integer() }),
      lastSyncAt: Nullable(DateTime),
      delayed: Type.Boolean({ description: "Someone is on duty there but nothing was heard for 10 minutes" }),
    }),
  ),
  doubles: Type.Integer({ description: "Let in on two phones while offline; look at them in the guest list" }),
  notOut: Type.Integer({ description: "The event is over and these were never scanned out" }),
  estimate: Type.Boolean({ description: "A device is behind, a ticket was let in twice, or exits were missed, so inside is an estimate" }),
});
export const LiveGatesOne = Envelope(LiveGates);

export const ScansQuery = Strict({
  ...PageQuery,
  by: Type.Optional(ObjectIdString),
  gateId: Type.Optional(Type.String({ maxLength: 40 })),
  kind: Type.Optional(
    Type.Union([Type.Literal("entry"), Type.Literal("reentry"), Type.Literal("exit"), Type.Literal("duplicate"), Type.Literal("refused")]),
  ),
});
export const ScanList = ListEnvelope(
  Strict({
    id: ObjectIdString,
    at: DateTime,
    kind: Type.Union([Type.Literal("entry"), Type.Literal("reentry"), Type.Literal("exit"), Type.Literal("duplicate"), Type.Literal("refused")]),
    name: Nullable(Type.String()),
    gate: Nullable(Type.String()),
    by: Type.String(),
    reason: Nullable(Type.String()),
    manual: Type.Boolean(),
    offline: Type.Boolean(),
  }),
);

export const EventSales = Strict({
  bookings: Type.Integer({ description: "Confirmed" }),
  tickets: Type.Integer(),
  collected: Paise,
  refunded: Paise,
  share: Type.Integer({ description: "Paise. The organiser's part of what's collected, after Ruxstar's commission" }),
  tiers: Type.Array(Strict({ id: Type.String(), name: Type.String(), price: Paise, sold: Type.Integer() })),
  released: Type.Boolean({ description: "The money went to the organiser, so nothing can be refunded here" }),
});
export const EventSalesOne = Envelope(EventSales);
export const DeskBookingsQuery = Strict({
  ...PageQuery,
  q: Type.Optional(Type.String({ minLength: 4, maxLength: 20, description: "A booking number, a ticket's six letters or a phone number" })),
});
export const DeskBooking = Strict({
  id: ObjectIdString,
  orderNo: Type.Integer(),
  status: Type.Union([Type.Literal("confirmed"), Type.Literal("cancelled")]),
  total: Paise,
  refunded: Paise,
  reason: Nullable(Type.String()),
  tickets: Type.Array(Strict({ name: Type.String(), phone: Type.String({ description: "The last four digits only" }), tier: Type.String(), in: Type.Boolean() })),
  canRefund: Type.Boolean(),
  createdAt: DateTime,
});
export const DeskBookingOne = Envelope(DeskBooking);
export const DeskBookingList = ListEnvelope(DeskBooking);
export const DeskRefundBody = Strict({ reason: Type.String({ minLength: 5, maxLength: 300, description: "The customer is told" }) });
export const DeskOrderParams = Strict({ id: ObjectIdString, orderId: ObjectIdString });
