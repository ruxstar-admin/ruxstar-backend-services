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
export const ShareRuleScope = Type.Union(
  [Type.Literal("module"), Type.Literal("business"), Type.Literal("state"), Type.Literal("city"), Type.Literal("pincode")],
  {
    description:
      "What a share rule matches on a purchase: `module` the selling business's module, `business` the business itself, `state`, `city` " +
      "or `pincode` where the business is. The most specific active rule wins: business, pincode, city, state, module, then the institution's own share.",
  },
);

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

// Students & consent.

const IsoDate = Type.String({ pattern: "^\\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\\d|3[01])$", description: "YYYY-MM-DD" });

export const PASSPORT_CONSENT_SCOPES = ["profile", "academic_records", "achievements", "reviews"] as const;
export const PassportConsentScope = Type.Union(
  [Type.Literal("profile"), Type.Literal("academic_records"), Type.Literal("achievements"), Type.Literal("reviews")],
  { description: "What data the student consents for the college to access while linked" },
);
export const StudentDepartureKind = Type.Union([Type.Literal("alumni"), Type.Literal("former")], {
  description: "`alumni` for graduates; `former` for other departures",
});
export const StudentEndReason = Type.Union([
  Type.Literal("left"),
  Type.Literal("removed"),
  Type.Literal("switched"),
  Type.Literal("graduated"),
  Type.Literal("course_ended"),
]);

export const RosterMatchStatus = Type.Union([
  Type.Literal("match"),
  Type.Literal("mismatch"),
  Type.Literal("ambiguous"),
  Type.Literal("no_roster"),
]);

export const RosterMatch = Strict({
  status: RosterMatchStatus,
  matchedEntryId: Nullable(ObjectIdString),
  studentName: Nullable(Type.String()),
  courseEndDate: Nullable(Type.String()),
  mismatchedFields: Type.Array(Type.String()),
  candidateCount: Type.Integer(),
  reason: Nullable(Type.String()),
});

export const JoinBody = Strict({
  rollNo: Type.Optional(Type.String({ minLength: 1, maxLength: 40 })),
  course: Type.Optional(Type.String({ minLength: 1, maxLength: 80 })),
  batch: Type.Optional(Type.String({ minLength: 1, maxLength: 40, description: "Academic batch, e.g. 2023-2027" })),
  year: Type.Optional(Type.Integer({ minimum: 1, maximum: 10, description: "Year of study" })),
  enrollmentStart: Type.Optional(IsoDate),
  enrollmentEnd: Type.Optional(IsoDate),
  consentScope: Type.Optional(
    Type.Array(PassportConsentScope, { minItems: 1, maxItems: 4, uniqueItems: true, description: "Student-chosen consent scope; defaults to profile and academic_records" }),
  ),
  consentExpiresAt: Type.Optional(Nullable(DateTime, { description: "Optional student-chosen expiry timestamp for general college access" })),
});

export const StudentRequestPatch = Strict(
  {
    rollNo: Type.Optional(Nullable(Type.String({ minLength: 1, maxLength: 40 }))),
    course: Type.Optional(Nullable(Type.String({ minLength: 1, maxLength: 80 }))),
    batch: Type.Optional(Nullable(Type.String({ minLength: 1, maxLength: 40 }))),
    year: Type.Optional(Nullable(Type.Integer({ minimum: 1, maximum: 10 }))),
    enrollmentStart: Type.Optional(Nullable(IsoDate)),
    enrollmentEnd: Type.Optional(Nullable(IsoDate)),
    consentScope: Type.Optional(Type.Array(PassportConsentScope, { minItems: 1, maxItems: 4, uniqueItems: true })),
    consentExpiresAt: Type.Optional(Nullable(DateTime)),
  },
  { minProperties: 1 },
);

export const ApproveRequestBody = Type.Optional(
  Type.Union([
    Strict({
      courseEndDate: Type.Optional(Nullable(IsoDate, { description: "Verified course end date (YYYY-MM-DD); defaults to matched roster row when omitted" })),
    }),
    Type.Null(),
  ]),
);

export const RequestCorrectionBody = Strict({
  reason: Type.String({ minLength: 5, maxLength: 300, description: "What the student needs to fix" }),
  fields: Type.Optional(
    Type.Array(
      Type.Union([
        Type.Literal("rollNo"),
        Type.Literal("course"),
        Type.Literal("batch"),
        Type.Literal("year"),
        Type.Literal("enrollmentStart"),
        Type.Literal("enrollmentEnd"),
        Type.Literal("consentScope"),
      ]),
      { maxItems: 7, uniqueItems: true },
    ),
  ),
});

export const CourseEndPatch = Strict({
  courseEndDate: IsoDate,
  reason: Type.String({ minLength: 5, maxLength: 300, description: "Why the enrollment end date is being set or extended" }),
});

export const ConsentBody = Strict({
  consentScope: Type.Array(PassportConsentScope, { minItems: 1, maxItems: 4, uniqueItems: true, description: "Everything the college may see from now on; replaces the earlier choice" }),
  consentExpiresAt: Type.Optional(
    Nullable(DateTime, { description: "When this consent ends. Null for no end; left out, the current end stays, and is required again if it has passed" }),
  ),
});

export const WithdrawConsentBody = Type.Optional(
  Type.Union([Strict({ reason: Type.Optional(Type.String({ maxLength: 300 })) }), Type.Null()]),
);
export const StudentExitBody = Type.Optional(
  Type.Union([
    Strict({
      graduated: Type.Optional(Type.Boolean({ description: "True if leaving as a graduate (`alumni`); defaults to false (`former`)" })),
    }),
    Type.Null(),
  ]),
);

export const RejectBody = Strict({ reason: Type.Optional(Type.String({ maxLength: 300 })) });
const StudentSearch = Type.Optional(Type.String({ minLength: 1, maxLength: 60, description: "Part of a name, username or roll number, in any case" }));
export const RequestListQuery = Strict({
  ...PageQuery,
  q: StudentSearch,
  status: Type.Optional(Type.Union([Type.Literal("requested"), Type.Literal("correction_requested"), Type.Literal("all")])),
});
export const StudentListQuery = Strict({
  ...PageQuery,
  q: StudentSearch,
  status: Type.Optional(
    Type.Union([Type.Literal("active"), Type.Literal("ended"), Type.Literal("all")], {
      description:
        "`active`, the default: linked now. `ended`: former students and alumni, whose link ended. " +
        "`all`: both. Each link is a row, so someone linked again shows once for each.",
    }),
  ),
});
export const StudentLink = Strict({
  id: ObjectIdString,
  user: Person,
  rollNo: Nullable(Type.String()),
  course: Nullable(Type.String()),
  batch: Nullable(Type.String()),
  year: Nullable(Type.Integer()),
  enrollmentStart: Nullable(Type.String()),
  enrollmentEnd: Nullable(Type.String()),
  status: Type.Union([
    Type.Literal("requested"),
    Type.Literal("correction_requested"),
    Type.Literal("rejected"),
    Type.Literal("active"),
    Type.Literal("ended"),
  ]),
  requestedAt: DateTime,
  startAt: Nullable(DateTime),
  endAt: Nullable(DateTime),
  endReason: Nullable(StudentEndReason),
  departureKind: Nullable(StudentDepartureKind),
  reason: Nullable(Type.String()),
  correctionFields: Type.Array(Type.String()),
  consentScope: Type.Array(PassportConsentScope),
  consentGrantedAt: Nullable(DateTime),
  consentExpiresAt: Nullable(DateTime),
  consentWithdrawnAt: Nullable(DateTime),
  courseEndAt: Nullable(DateTime),
  accessActive: Type.Boolean(),
  revenueEligible: Type.Boolean(),
  rosterMatch: Nullable(RosterMatch),
});
export type StudentLink = Static<typeof StudentLink>;
export const StudentLinkResult = Envelope(StudentLink);
export const StudentLinkList = ListEnvelope(StudentLink);

export const StudentAccessDetail = Envelope(
  Strict({
    link: StudentLink,
    consentedData: Strict({
      profile: Nullable(
        Strict({
          id: ObjectIdString,
          name: Type.String(),
          username: Nullable(Type.String()),
          avatarUrl: Nullable(Type.String()),
          rollNo: Nullable(Type.String()),
          course: Nullable(Type.String()),
          batch: Nullable(Type.String()),
          year: Nullable(Type.Integer()),
          enrollmentStart: Nullable(Type.String()),
          enrollmentEnd: Nullable(Type.String()),
        }),
      ),
      academicRecordsCount: Nullable(Type.Integer({ description: "Records issued by this institution, when `academic_records` is in consentScope" })),
      achievementsCount: Nullable(Type.Integer({ description: "Achievements issued by this institution, when `achievements` is in consentScope" })),
      reviewsCount: Nullable(Type.Integer({ description: "Academic reviews issued by this institution, when `reviews` is in consentScope" })),
    }),
  }),
);

export const ManageInstitutionLink = Strict({
  id: ObjectIdString,
  institution: InstitutionCard,
  rollNo: Nullable(Type.String()),
  course: Nullable(Type.String()),
  batch: Nullable(Type.String()),
  year: Nullable(Type.Integer()),
  enrollmentStart: Nullable(Type.String()),
  enrollmentEnd: Nullable(Type.String()),
  status: Type.Union([
    Type.Literal("requested"),
    Type.Literal("correction_requested"),
    Type.Literal("rejected"),
    Type.Literal("active"),
    Type.Literal("ended"),
  ]),
  requestedAt: DateTime,
  startAt: Nullable(DateTime),
  endAt: Nullable(DateTime),
  endReason: Nullable(StudentEndReason),
  departureKind: Nullable(StudentDepartureKind),
  reason: Nullable(Type.String()),
  correctionFields: Type.Array(Type.String()),
  consentScope: Type.Array(PassportConsentScope),
  consentGrantedAt: Nullable(DateTime),
  consentExpiresAt: Nullable(DateTime),
  consentWithdrawnAt: Nullable(DateTime),
  courseEndAt: Nullable(DateTime),
  accessActive: Type.Boolean(),
  revenueEligible: Type.Boolean(),
});

export const ManageInstitutionsResult = Envelope(
  Strict({
    current: Nullable(ManageInstitutionLink),
    requests: Type.Array(ManageInstitutionLink),
    history: Type.Array(ManageInstitutionLink),
  }),
);

export const StudentExitResult = Envelope(
  Strict({
    alreadyEnded: Type.Boolean(),
    link: ManageInstitutionLink,
  }),
);

// College roster (private to verified representatives of the institution; never public).

export const RosterStatus = Type.Union([Type.Literal("active"), Type.Literal("graduated"), Type.Literal("inactive")]);
export const RosterEntryParams = Strict({ id: ObjectIdString, entryId: ObjectIdString });
export const RosterListQuery = Strict({
  ...PageQuery,
  q: Type.Optional(Type.String({ minLength: 1, maxLength: 60 })),
  course: Type.Optional(Type.String({ minLength: 1, maxLength: 80 })),
  batch: Type.Optional(Type.String({ minLength: 1, maxLength: 40 })),
  status: Type.Optional(RosterStatus),
});

export const RosterEntry = Strict({
  id: ObjectIdString,
  rollNo: Type.String(),
  course: Type.String(),
  batch: Type.String(),
  studentName: Nullable(Type.String()),
  courseEndDate: Nullable(Type.String()),
  status: RosterStatus,
  createdAt: DateTime,
  updatedAt: DateTime,
});
export const RosterEntryResult = Envelope(RosterEntry);
export const RosterEntryList = ListEnvelope(RosterEntry);

export const RosterRowInput = Strict({
  rollNo: Type.Optional(Type.String({ maxLength: 60 })),
  course: Type.Optional(Type.String({ maxLength: 100 })),
  batch: Type.Optional(Type.String({ maxLength: 60 })),
  studentName: Type.Optional(Nullable(Type.String({ maxLength: 120 }))),
  courseEndDate: Type.Optional(Nullable(Type.String({ maxLength: 20 }))),
  status: Type.Optional(Type.String({ maxLength: 20 })),
});

export const RosterUploadBody = Strict({
  rows: Type.Array(RosterRowInput, { minItems: 1, maxItems: 500 }),
});

export const RosterUploadResult = Envelope(
  Strict({
    summary: Strict({
      total: Type.Integer(),
      added: Type.Integer(),
      updated: Type.Integer(),
      errors: Type.Integer(),
    }),
    rows: Type.Array(
      Strict({
        rowIndex: Type.Integer(),
        status: Type.Union([Type.Literal("added"), Type.Literal("updated"), Type.Literal("error")]),
        id: Nullable(ObjectIdString),
        rollNo: Nullable(Type.String()),
        errors: Type.Array(Type.String()),
      }),
    ),
  }),
);

export const RosterEntryPatch = Strict(
  {
    rollNo: Type.Optional(Type.String({ minLength: 1, maxLength: 40 })),
    course: Type.Optional(Type.String({ minLength: 1, maxLength: 80 })),
    batch: Type.Optional(Type.String({ minLength: 1, maxLength: 40 })),
    studentName: Type.Optional(Nullable(Type.String({ minLength: 1, maxLength: 120 }))),
    courseEndDate: Type.Optional(Nullable(IsoDate)),
    status: Type.Optional(RosterStatus),
  },
  { minProperties: 1 },
);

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
  rule: Nullable(Strict({ id: ObjectIdString, version: Type.Integer(), scope: ShareRuleScope, value: Type.String() }), {
    description: "The version of the Ruxstar share rule that set `percent`. Null when the institution's own share did, and on tickets",
  }),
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
export const ReasonBody = Strict({ reason: Type.String({ minLength: 5, maxLength: 300, description: "Shown to the person, so be clear" }) });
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

// Share rules, for every institution.

const SharePercent = Type.Integer({ minimum: 0, maximum: 100, description: "Of Ruxstar's commission, never the platform fee. 0 shares nothing on matching purchases." });
const RuleNote = Type.String({ maxLength: 200, description: "Why, for the Ruxstar team" });
export const ShareRuleCreate = Strict({
  scope: ShareRuleScope,
  value: Type.String({
    minLength: 1,
    maxLength: 80,
    description: "A module (pod, events, coaching, stays, turf, shop, gigs, salon, clinic, halls, gym or grocery), a business id, a state, a city, or a 6-digit pincode",
  }),
  percent: SharePercent,
  active: Type.Optional(Type.Boolean({ description: "An inactive rule is skipped. Defaults to true." })),
  effectiveFrom: Type.Optional(Nullable(DateTime, { description: "This version counts from this moment, at the release a share is booked. Null or omitted: no start." })),
  effectiveTo: Type.Optional(Nullable(DateTime, { description: "This version stops counting at this moment. A share booked earlier keeps its percent. Null or omitted: no end." })),
  note: Type.Optional(RuleNote),
});
export const ShareRulePatch = Strict(
  {
    percent: Type.Optional(SharePercent),
    active: Type.Optional(Type.Boolean()),
    effectiveFrom: Type.Optional(Nullable(DateTime)),
    effectiveTo: Type.Optional(Nullable(DateTime)),
    note: Type.Optional(Nullable(RuleNote)),
  },
  { minProperties: 1 },
);
export const ShareRuleParams = Strict({ id: ObjectIdString });
export const ShareRuleQuery = Strict({
  ...PageQuery,
  scope: Type.Optional(ShareRuleScope),
  removed: Type.Optional(Type.Boolean({ description: "Removed rules instead of current ones" })),
});
const ShareRuleVersion = Strict({
  version: Type.Integer(),
  percent: Type.Integer(),
  active: Type.Boolean(),
  effectiveFrom: Nullable(DateTime),
  effectiveTo: Nullable(DateTime),
  note: Nullable(Type.String()),
  by: Person,
  at: DateTime,
  endedAt: Nullable(DateTime, { description: "When the next version replaced it or the rule was removed. Null on the current one" }),
});
export const ShareRule = Strict({
  id: ObjectIdString,
  version: Type.Integer({ description: "Its latest version. Shares name the version that set their percent" }),
  scope: ShareRuleScope,
  value: Type.String({ description: "As matched: a module, a business id, a state or city in lower case, or a pincode" }),
  label: Type.String({ description: "As typed" }),
  business: Nullable(Strict({ id: ObjectIdString, name: Type.String(), module: Type.String() }), { description: "On a `business` rule" }),
  percent: Type.Integer(),
  active: Type.Boolean(),
  effectiveFrom: Nullable(DateTime, { description: "Counts from this moment when a share is booked. Null: no start." }),
  effectiveTo: Nullable(DateTime, { description: "Stops counting at this moment. Shares already booked are left as they are." }),
  note: Nullable(Type.String()),
  removed: Type.Boolean(),
  by: Person,
  updatedAt: DateTime,
  createdAt: DateTime,
});
export type ShareRule = Static<typeof ShareRule>;
export const ShareRuleList = ListEnvelope(ShareRule);
export const ShareRuleResult = Envelope(Strict({ ...ShareRule.properties, versions: Type.Array(ShareRuleVersion, { description: "Newest first" }) }));
