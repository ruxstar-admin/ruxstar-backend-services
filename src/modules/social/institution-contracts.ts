import { Type, type Static, type TSchema } from "typebox";
import { DateTime, Envelope, ListEnvelope, ObjectIdString, PageQuery, Paise, Strict } from "../../contracts/common.js";
import { Photo } from "./contracts.js";

const Nullable = <T extends TSchema>(schema: T, options?: { description: string }) => Type.Union([schema, Type.Null()], options);

export const PROOF_PHOTOS_MAX = 4;
export const DEFAULT_SHARE_PERCENT = 20;
export const DEFAULT_WINDOW_DAYS = 730;

export const InstitutionType = Type.Union([Type.Literal("school"), Type.Literal("college"), Type.Literal("university"), Type.Literal("coaching"), Type.Literal("other")], {
  description: "`coaching` is a coaching institute; `other` any other place of learning",
});
export const InstitutionStatus = Type.Union([Type.Literal("pending"), Type.Literal("verified"), Type.Literal("rejected"), Type.Literal("suspended")], {
  description: "`pending` waits for Ruxstar. Only `verified` institutions are public, take students and earn a share.",
});
export const RepStatus = Type.Union([Type.Literal("pending"), Type.Literal("verified"), Type.Literal("rejected"), Type.Literal("revoked")]);

const Name = Type.String({ minLength: 3, maxLength: 120 });
const City = Type.String({ minLength: 2, maxLength: 60 });
const Address = Type.String({ minLength: 5, maxLength: 300 });
const About = Type.String({ maxLength: 2000 });
const Website = Type.String({ maxLength: 200, pattern: "^https?://\\S+$" });
const RegistrationNo = Type.String({ minLength: 2, maxLength: 60, description: "Affiliation or registration number" });
const Designation = Type.String({ minLength: 2, maxLength: 80, description: "Their role there, like Principal or Placement officer" });
const OfficialEmail = Type.String({ format: "email", maxLength: 120, description: "Their address at the institution" });
const Proof = Type.String({ minLength: 5, maxLength: 1000, description: "What proves they speak for the institution: an ID card number, a letter, where to check" });
const PhotoId = Type.Union([ObjectIdString, Type.Null()], { description: "A photo uploaded with POST /social/media; null removes it" });
const ProofPhotoIds = Type.Array(ObjectIdString, {
  maxItems: PROOF_PHOTOS_MAX,
  uniqueItems: true,
  description: "Photos of an ID card or letter, uploaded with POST /social/media. Only the Ruxstar team sees them.",
});

export const InstitutionCreate = Strict({
  name: Name,
  type: InstitutionType,
  city: City,
  address: Address,
  about: Type.Optional(About),
  website: Type.Optional(Website),
  registrationNo: Type.Optional(RegistrationNo),
  logoId: Type.Optional(ObjectIdString),
  coverId: Type.Optional(ObjectIdString),
  designation: Designation,
  officialEmail: Type.Optional(OfficialEmail),
  proof: Proof,
  proofPhotoIds: Type.Optional(ProofPhotoIds),
});
export const InstitutionPatch = Strict(
  {
    name: Type.Optional(Name),
    type: Type.Optional(InstitutionType),
    city: Type.Optional(City),
    address: Type.Optional(Address),
    about: Type.Optional(About),
    website: Type.Optional(Nullable(Website)),
    registrationNo: Type.Optional(Nullable(RegistrationNo)),
    logoId: Type.Optional(PhotoId),
    coverId: Type.Optional(PhotoId),
  },
  { minProperties: 1 },
);
export const InstitutionParams = Strict({ id: ObjectIdString });
export const InstitutionRequestParams = Strict({ id: ObjectIdString, requestId: ObjectIdString });
export const InstitutionStudentParams = Strict({ id: ObjectIdString, userId: ObjectIdString });
export const InstitutionMonthParams = Strict({ id: ObjectIdString, month: Type.String({ pattern: "^\\d{4}-(0[1-9]|1[0-2])$", description: "A month in India, like 2026-12" }) });
export const InstitutionListQuery = Strict({
  ...PageQuery,
  q: Type.Optional(Type.String({ maxLength: 120, description: "Institutions whose name starts with this" })),
  city: Type.Optional(Type.String({ maxLength: 60 })),
  type: Type.Optional(InstitutionType),
});

export const Person = Strict({ id: ObjectIdString, name: Type.String(), username: Nullable(Type.String()), avatarUrl: Nullable(Type.String()) });

export const InstitutionCard = Strict({
  id: ObjectIdString,
  name: Type.String(),
  type: InstitutionType,
  city: Type.String(),
  logo: Nullable(Photo),
  status: InstitutionStatus,
  communityId: Nullable(ObjectIdString, { description: "Its college community, made when Ruxstar verifies it. Null before." }),
});
export type InstitutionCard = Static<typeof InstitutionCard>;

export const Institution = Strict({
  ...InstitutionCard.properties,
  address: Type.String(),
  about: Type.String(),
  website: Nullable(Type.String()),
  registrationNo: Nullable(Type.String()),
  cover: Nullable(Photo),
  reason: Nullable(Type.String(), { description: "Why Ruxstar turned it down or put it on hold" }),
  studentCount: Type.Integer(),
  clubCount: Type.Integer(),
  me: Strict({
    representative: Nullable(RepStatus, { description: "Your place among its representatives. Only verified ones manage the page." }),
    student: Nullable(Type.Union([Type.Literal("requested"), Type.Literal("active")]), { description: "`active`: you are its linked student" }),
    studentRejection: Nullable(Strict({ reason: Nullable(Type.String()), at: DateTime }), {
      description: "Your latest request to join was turned down, with the representatives' reason. Null once you ask again or were linked since.",
    }),
  }),
  createdAt: DateTime,
});
export type Institution = Static<typeof Institution>;
export const InstitutionResult = Envelope(Institution);
export const InstitutionList = ListEnvelope(InstitutionCard);

export const MyInstitutions = Envelope(
  Strict({
    student: Nullable(Strict({ institution: InstitutionCard, since: DateTime, rollNo: Nullable(Type.String()), course: Nullable(Type.String()), year: Nullable(Type.Integer()) }), {
      description: "The one institution you are a linked student of",
    }),
    requests: Type.Array(Strict({ id: ObjectIdString, institution: InstitutionCard, requestedAt: DateTime })),
    representing: Type.Array(Strict({ institution: InstitutionCard, status: RepStatus })),
    turnedDown: Type.Array(Strict({ id: ObjectIdString, institution: InstitutionCard, reason: Nullable(Type.String()), decidedAt: DateTime }), {
      description: "Up to 5 institutions whose representatives turned down your latest request to join, most recent first",
    }),
  }),
);

// Representatives.

export const RepAdd = Strict({
  userId: ObjectIdString,
  designation: Designation,
  officialEmail: Type.Optional(OfficialEmail),
  proof: Proof,
  proofPhotoIds: Type.Optional(ProofPhotoIds),
});
export const RepProof = Strict({
  designation: Designation,
  officialEmail: Type.Optional(Nullable(OfficialEmail)),
  proof: Proof,
  proofPhotoIds: Type.Optional(ProofPhotoIds),
});
export const Rep = Strict({
  id: ObjectIdString,
  user: Person,
  designation: Type.String(),
  officialEmail: Nullable(Type.String()),
  status: RepStatus,
  reason: Nullable(Type.String()),
  createdAt: DateTime,
});
export type Rep = Static<typeof Rep>;
export const RepResult = Envelope(Rep);
export const RepList = ListEnvelope(Rep);
export const MyRepResult = Envelope(
  Strict({
    ...Rep.properties,
    proof: Type.String({ description: "The proof you sent. Only you and the Ruxstar team see it." }),
    proofPhotos: Type.Array(Photo, { description: "Its photos. Only you and the Ruxstar team see them." }),
  }),
);

// Students.

export const JoinBody = Strict({
  rollNo: Type.Optional(Type.String({ minLength: 1, maxLength: 40 })),
  course: Type.Optional(Type.String({ minLength: 1, maxLength: 80 })),
  year: Type.Optional(Type.Integer({ minimum: 1, maximum: 10, description: "Year of study" })),
});
export const RejectBody = Strict({ reason: Type.Optional(Type.String({ maxLength: 300 })) });
export const StudentLink = Strict({
  id: ObjectIdString,
  user: Person,
  rollNo: Nullable(Type.String()),
  course: Nullable(Type.String()),
  year: Nullable(Type.Integer()),
  status: Type.Union([Type.Literal("requested"), Type.Literal("rejected"), Type.Literal("active"), Type.Literal("ended")]),
  requestedAt: DateTime,
  startAt: Nullable(DateTime),
  endAt: Nullable(DateTime),
  endReason: Nullable(Type.Union([Type.Literal("left"), Type.Literal("removed"), Type.Literal("switched")])),
  reason: Nullable(Type.String()),
});
export type StudentLink = Static<typeof StudentLink>;
export const StudentLinkResult = Envelope(StudentLink);
export const StudentLinkList = ListEnvelope(StudentLink);

// Money.

export const BankBody = Strict({
  holderName: Type.String({ minLength: 2, maxLength: 100, description: "The name on the institution's account" }),
  accountNumber: Type.String({ pattern: "^[0-9]{9,18}$" }),
  ifsc: Type.String({ pattern: "^[A-Z]{4}0[A-Z0-9]{6}$" }),
});
const Bank = Strict({ holderName: Type.String(), last4: Type.String(), ifsc: Type.String() });
export const Earnings = Strict({
  balance: Strict({
    pending: Type.Integer({
      description: "Paise booked this month and not closed yet, and ticket money for its communities' events not over yet. Can be below zero after a refund.",
    }),
    available: Type.Integer({ description: "Paise from closed months and events that have ended, not paid yet" }),
    paidOut: Paise,
  }),
  sharePercent: Type.Integer({ description: "Its share of Ruxstar's commission, never of the platform fee. Event tickets earn none." }),
  windowDays: Type.Integer({ description: "Days from a student's first link that their purchases earn a share" }),
  bank: Nullable(Bank),
});
export const EarningsResult = Envelope(Earnings);

export const StatementEntry = Strict({
  id: Type.String(),
  kind: Type.Union([Type.Literal("share"), Type.Literal("clawback"), Type.Literal("tickets")], {
    description:
      "`share`: its part of Ruxstar's commission on a student's purchase; event tickets earn none, whoever runs the event. `clawback` " +
      "takes back a share after a refund. `tickets`: the organiser's share of a booking for one of its communities' events, available since the event ended",
  }),
  module: Type.String({
    description:
      "Where the student bought: pod, coaching, stays, turf, shop, gigs, salon, clinic, halls, gym or grocery. `events` for tickets, and on shares booked on tickets before they stopped earning one",
  }),
  amount: Type.Integer({ description: "Paise, minus for a clawback" }),
  commission: Type.Integer({ description: "Ruxstar's commission it was worked out from, minus for a refund. On tickets, the commission Ruxstar kept" }),
  percent: Type.Integer({ description: "0 on tickets" }),
  purchasedAt: DateTime,
  at: DateTime,
  student: Nullable(Strict({ id: ObjectIdString, name: Type.String() }), { description: "For the Ruxstar team only. On tickets, the buyer" }),
  event: Nullable(
    Strict({ id: ObjectIdString, title: Type.String(), orderNo: Type.Integer(), community: Strict({ id: ObjectIdString, name: Type.String() }) }),
    { description: "On tickets: the event, the booking and the community that ran it. Null on shares and clawbacks" },
  ),
});
const Totals = Strict({
  shares: Paise,
  clawbacks: Paise,
  tickets: Paise,
  net: Type.Integer({ description: "Shares less clawbacks, plus tickets" }),
  count: Type.Integer(),
});
export const StatementMonth = Strict({
  month: Type.String(),
  status: Type.Union([Type.Literal("open"), Type.Literal("closed")], {
    description: "`closed`: its shares' net moved to the available balance. Ticket earnings are available as each event ends, open or closed",
  }),
  closedAt: Nullable(DateTime),
  totals: Totals,
});
export const StatementMonthList = ListEnvelope(StatementMonth);
export const Statement = Envelope(Strict({ ...StatementMonth.properties, entries: Type.Array(StatementEntry) }));
export const PaidOutList = ListEnvelope(
  Strict({
    id: ObjectIdString,
    amount: Paise,
    utr: Type.String({ description: "The bank transfer's reference, to find it in the institution's statement" }),
    paidAt: DateTime,
  }),
);

// The Ruxstar console.

export const ConsoleInstitutionQuery = Strict({
  ...PageQuery,
  status: Type.Optional(InstitutionStatus),
  q: Type.Optional(Type.String({ maxLength: 120, description: "Institutions whose name starts with this" })),
  city: Type.Optional(Type.String({ maxLength: 60 })),
});
export const ConsoleRepQuery = Strict({ ...PageQuery, status: Type.Optional(RepStatus) });
export const ReasonBody = Strict({ reason: Type.String({ minLength: 3, maxLength: 300 }) });
export const SharePatch = Strict(
  {
    sharePercent: Type.Optional(Type.Integer({ minimum: 0, maximum: 100 })),
    windowDays: Type.Optional(Type.Integer({ minimum: 1, maximum: 3650 })),
  },
  { minProperties: 1 },
);
export const ConsoleRep = Strict({
  ...Rep.properties,
  institution: Strict({ id: ObjectIdString, name: Type.String(), status: InstitutionStatus }),
  proof: Type.String(),
  proofPhotos: Type.Array(Photo),
  decidedAt: Nullable(DateTime),
});
export type ConsoleRep = Static<typeof ConsoleRep>;
export const ConsoleRepResult = Envelope(ConsoleRep);
export const ConsoleRepList = ListEnvelope(ConsoleRep);
export const ConsoleInstitution = Strict({
  ...Institution.properties,
  createdBy: Person,
  verifiedAt: Nullable(DateTime),
  ...Earnings.properties,
  representatives: Type.Array(ConsoleRep),
});
export const ConsoleInstitutionResult = Envelope(ConsoleInstitution);
export const ConsoleInstitutionList = ListEnvelope(Strict({ ...InstitutionCard.properties, createdAt: DateTime }));
export const BankFull = Envelope(Strict({ holderName: Type.String(), accountNumber: Type.String(), ifsc: Type.String() }));
export const MarkPaidBody = Strict({
  amount: Type.Integer({ minimum: 1, description: "Paise sent, at most the available balance" }),
  utr: Type.String({ minLength: 4, maxLength: 40, description: "The bank transfer's reference" }),
  note: Type.Optional(Type.String({ maxLength: 200 })),
});
export const InstitutionPayout = Strict({ id: ObjectIdString, amount: Paise, utr: Type.String(), note: Nullable(Type.String()), paidAt: DateTime });
export const InstitutionPayoutResult = Envelope(InstitutionPayout);
export const InstitutionPayoutList = ListEnvelope(InstitutionPayout);
export const RunResult = Envelope(Strict({ shares: Type.Integer(), clawbacks: Type.Integer(), closed: Type.Integer() }));
