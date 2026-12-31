import { Type, type Static, type TSchema } from "typebox";
import { DateTime, Envelope, ListEnvelope, ObjectIdString, PageQuery, Strict } from "../../contracts/common.js";
import { Photo } from "./contracts.js";
import { Person } from "./institution-contracts.js";

const Nullable = <T extends TSchema>(schema: T, options?: { description: string }) => Type.Union([schema, Type.Null()], options);

// Campus ambassadors.

export const AMBASSADOR_POSITIONS = ["campus_lead", "community_lead", "content_creator", "business_lead", "event_lead"] as const;
export const AmbassadorPosition = Type.Union(
  [Type.Literal("campus_lead"), Type.Literal("community_lead"), Type.Literal("content_creator"), Type.Literal("business_lead"), Type.Literal("event_lead")],
  { description: "One ambassador per position at each college. `event_lead` and `content_creator` can post in its college community and run its events." },
);
export const AmbassadorStatus = Type.Union(
  [Type.Literal("applied"), Type.Literal("approved"), Type.Literal("rejected"), Type.Literal("withdrawn"), Type.Literal("removed"), Type.Literal("ended")],
  {
    description:
      "`applied` waits for the college. `approved`: in the position. `withdrawn` by the student, `removed` by the college or Ruxstar, `ended` when their term or student link ended",
  },
);
export const AmbassadorApply = Strict({
  position: AmbassadorPosition,
  pitch: Type.String({ minLength: 20, maxLength: 600, description: "Why you, in a few lines. The college's representatives read it." }),
});
export const AmbassadorParams = Strict({ id: ObjectIdString, applicationId: ObjectIdString });
export const AmbassadorQuery = Strict({ ...PageQuery, status: Type.Optional(AmbassadorStatus) });
/** The last day of a term, in India time. */
const TermEnd = Type.String({ pattern: "^\\d{4}-\\d{2}-\\d{2}$", description: "The last day of their term, YYYY-MM-DD: after today, within 3 years" });
export const AmbassadorPick = Strict({
  userId: ObjectIdString,
  position: AmbassadorPosition,
  until: TermEnd,
  replaces: Type.Optional(Type.String({ pattern: "^[0-9a-f]{24}$", description: "The ambassador they take over from, by application id: that term ends in the same step" })),
});
export const AmbassadorTerm = Strict({ until: TermEnd });
export const AmbassadorCard = Strict({ position: AmbassadorPosition, user: Person });
export const Ambassador = Strict({
  id: ObjectIdString,
  position: AmbassadorPosition,
  user: Person,
  pitch: Type.String(),
  status: AmbassadorStatus,
  endorsements: Type.Array(Strict({ user: Person, at: DateTime }), { description: "The college's representatives who back it" }),
  reason: Nullable(Type.String(), { description: "Why it was turned down, or why they were removed" }),
  decidedAt: Nullable(DateTime),
  termEndsAt: Nullable(DateTime, { description: "When their term ends. Null when no end was set." }),
  endedAt: Nullable(DateTime),
  createdAt: DateTime,
});
export type Ambassador = Static<typeof Ambassador>;
export const AmbassadorResult = Envelope(Ambassador);
export const AmbassadorList = ListEnvelope(Ambassador);
export const AmbassadorCardList = ListEnvelope(AmbassadorCard);
export const ConsoleAmbassador = Strict({ ...Ambassador.properties, institution: Strict({ id: ObjectIdString, name: Type.String() }) });
export const ConsoleAmbassadorResult = Envelope(ConsoleAmbassador);
export const ConsoleAmbassadorList = ListEnvelope(ConsoleAmbassador);
export const ConsoleAmbassadorQuery = Strict({
  ...PageQuery,
  status: Type.Optional(AmbassadorStatus),
  institutionId: Type.Optional(ObjectIdString),
});
export const ConsoleAmbassadorParams = Strict({ id: ObjectIdString });
export const ProfileAmbassador = Nullable(
  Strict({ position: AmbassadorPosition, college: Strict({ id: ObjectIdString, name: Type.String(), communityId: Nullable(ObjectIdString) }) }),
  { description: "Their position as a campus ambassador, if they hold one" },
);

// Welcome kit.

export const WelcomeKitStatus = Type.Union([Type.Literal("draft"), Type.Literal("ready"), Type.Literal("changes"), Type.Literal("approved")], {
  description:
    "`draft` while Ruxstar prepares it; the representatives see it once `ready`. `changes`: they asked for changes in `note`. `approved` posted the announcement in the college community",
});
export const WelcomeKit = Strict({
  institutionId: ObjectIdString,
  communityId: ObjectIdString,
  link: Type.String({ description: "The college community's page on the website. The QR code opens it." }),
  qr: Strict({ url: Type.String({ description: "A PNG" }), width: Type.Integer() }),
  announcement: Type.String({ description: "Posted in the college community when the representatives approve the kit" }),
  poster: Nullable(Photo),
  reelUrl: Nullable(Type.String(), { description: "A link to the reel. Videos aren't uploaded to Ruxstar." }),
  status: WelcomeKitStatus,
  note: Nullable(Type.String(), { description: "The changes the representatives asked for" }),
  sentAt: Nullable(DateTime),
  decidedBy: Nullable(Person),
  decidedAt: Nullable(DateTime),
  postId: Nullable(ObjectIdString, { description: "The welcome post, once approved" }),
  updatedAt: DateTime,
});
export const WelcomeKitResult = Envelope(WelcomeKit);
export const WELCOME_TEXT_MAX = 500;
export const WelcomeKitPut = Strict({ announcement: Type.String({ minLength: 20, maxLength: WELCOME_TEXT_MAX }) });
export const WelcomeKitPoster = Strict({
  photoId: Nullable(ObjectIdString, { description: "A photo you uploaded with POST /social/media; null takes the poster off" }),
});
export const WelcomeKitReel = Strict({
  url: Nullable(Type.String({ maxLength: 300, pattern: "^https://\\S+$", description: "Where the reel is, like an Instagram or YouTube link; null takes it off" })),
});
export const ChangesBody = Strict({ note: Type.String({ minLength: 3, maxLength: 500, description: "What to change" }) });

// Certificates.

const IssuerName = Type.String({ minLength: 2, maxLength: 80, description: "Like Department of CSE or Coding Club" });
export const IssuerCreate = Strict({ name: IssuerName, logoId: Type.Optional(ObjectIdString) });
export const IssuerPatch = Strict(
  { name: Type.Optional(IssuerName), logoId: Type.Optional(Nullable(ObjectIdString, { description: "A photo uploaded with POST /social/media; null removes it" })) },
  { minProperties: 1 },
);
export const IssuerParams = Strict({ id: ObjectIdString, issuerId: ObjectIdString });
export const Issuer = Strict({ id: ObjectIdString, name: Type.String(), logo: Nullable(Photo), createdAt: DateTime });
export const IssuerResult = Envelope(Issuer);
export const IssuerList = ListEnvelope(Issuer);

export const COLLEGE_RECORD_KINDS = ["certificate", "marksheet", "achievement", "academic_review"] as const;
export const CollegeRecordKind = Type.Union(
  [Type.Literal("certificate"), Type.Literal("marksheet"), Type.Literal("achievement"), Type.Literal("academic_review")],
  { description: "Type of institution-verified record" },
);

const IsoDate = Type.String({ pattern: "^\\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\\d|3[01])$", description: "YYYY-MM-DD, not in the future" });

export const CertificateSubjectMark = Strict({
  name: Type.String({ minLength: 1, maxLength: 80 }),
  score: Type.String({ minLength: 1, maxLength: 40 }),
  maxScore: Type.Optional(Nullable(Type.String({ minLength: 1, maxLength: 40 }))),
  grade: Type.Optional(Nullable(Type.String({ minLength: 1, maxLength: 20 }))),
});

export const CertificateMarksInput = Strict({
  score: Type.String({ minLength: 1, maxLength: 40 }),
  maxScore: Type.Optional(Nullable(Type.String({ minLength: 1, maxLength: 40 }))),
  grade: Type.Optional(Nullable(Type.String({ minLength: 1, maxLength: 20 }))),
  percentage: Type.Optional(Nullable(Type.Number({ minimum: 0, maximum: 100 }))),
  subjects: Type.Optional(Type.Array(CertificateSubjectMark, { maxItems: 30 })),
});

export const CertificateMarks = Strict({
  score: Type.String(),
  maxScore: Nullable(Type.String()),
  grade: Nullable(Type.String()),
  percentage: Nullable(Type.Number()),
  subjects: Type.Array(
    Strict({
      name: Type.String(),
      score: Type.String(),
      maxScore: Nullable(Type.String()),
      grade: Nullable(Type.String()),
    }),
  ),
});

export const CertificatePdf = Strict({
  name: Type.String(),
  contentType: Type.Literal("application/pdf"),
  bytes: Type.Integer(),
});

export const CertificatePdfUploadResult = Envelope(
  Strict({
    id: ObjectIdString,
    ...CertificatePdf.properties,
  }),
);

export const CertificateVersionSnapshot = Strict({
  kind: CollegeRecordKind,
  title: Type.String(),
  description: Type.String(),
  issuedOn: Type.String(),
  period: Nullable(Type.String()),
  eventOrCourse: Nullable(Type.String()),
  marks: Nullable(CertificateMarks),
  feedback: Nullable(Type.String()),
  hasPhoto: Type.Boolean(),
  hasPdf: Type.Boolean(),
});

export const CertificateVersionEntry = Strict({
  version: Type.Integer(),
  action: Type.Union([Type.Literal("issued"), Type.Literal("corrected"), Type.Literal("revoked")]),
  reason: Nullable(Type.String()),
  actor: Person,
  at: DateTime,
  snapshot: CertificateVersionSnapshot,
});

export const CertificateIssue = Strict({
  issuerId: ObjectIdString,
  userId: ObjectIdString,
  kind: Type.Optional(CollegeRecordKind),
  title: Type.String({ minLength: 3, maxLength: 120 }),
  description: Type.Optional(Type.String({ maxLength: 1000 })),
  issuedOn: IsoDate,
  period: Type.Optional(Nullable(Type.String({ minLength: 1, maxLength: 80, description: "Academic period, e.g. Semester 4 or 2025-26" }))),
  eventOrCourse: Type.Optional(Nullable(Type.String({ minLength: 1, maxLength: 120, description: "Course or event name" }))),
  marks: Type.Optional(Nullable(CertificateMarksInput)),
  feedback: Type.Optional(Nullable(Type.String({ maxLength: 2000, description: "Feedback shared with the student (private, never shown publicly)" }))),
  internalNotes: Type.Optional(Nullable(Type.String({ maxLength: 2000, description: "Internal college notes; never visible to the student or publicly" }))),
  fileId: Type.Optional(ObjectIdString),
  pdfFileId: Type.Optional(Nullable(ObjectIdString, { description: "Private PDF uploaded with POST /institutions/:id/certificates/files" })),
  clientRef: Type.Optional(Type.String({ minLength: 1, maxLength: 80, description: "Optional caller-chosen reference to prevent duplicates on retry" })),
});

export const CertificateCorrect = Strict({
  reason: Type.String({ minLength: 5, maxLength: 300, description: "Why this record is being corrected, audited in version history" }),
  kind: Type.Optional(CollegeRecordKind),
  title: Type.Optional(Type.String({ minLength: 3, maxLength: 120 })),
  description: Type.Optional(Type.String({ maxLength: 1000 })),
  issuedOn: Type.Optional(IsoDate),
  period: Type.Optional(Nullable(Type.String({ minLength: 1, maxLength: 80 }))),
  eventOrCourse: Type.Optional(Nullable(Type.String({ minLength: 1, maxLength: 120 }))),
  marks: Type.Optional(Nullable(CertificateMarksInput)),
  feedback: Type.Optional(Nullable(Type.String({ maxLength: 2000 }))),
  internalNotes: Type.Optional(Nullable(Type.String({ maxLength: 2000 }))),
  fileId: Type.Optional(Nullable(ObjectIdString)),
  pdfFileId: Type.Optional(Nullable(ObjectIdString)),
});

export const CertificatePreviewResult = Envelope(
  Strict({
    recipient: Person,
    issuer: Strict({ id: ObjectIdString, name: Type.String(), logo: Nullable(Photo) }),
    college: Strict({ id: ObjectIdString, name: Type.String() }),
    studentVisible: Strict({
      kind: CollegeRecordKind,
      title: Type.String(),
      description: Type.String(),
      issuedOn: Type.String(),
      period: Nullable(Type.String()),
      eventOrCourse: Nullable(Type.String()),
      marks: Nullable(CertificateMarks),
      feedback: Nullable(Type.String()),
      hasPhoto: Type.Boolean(),
      hasPdf: Type.Boolean(),
      pdfName: Nullable(Type.String()),
    }),
    internalNotes: Nullable(Type.String()),
    duplicate: Type.Boolean(),
    existingRecordId: Nullable(ObjectIdString),
  }),
);

export const CertificateBulkRowInput = Strict({
  userId: Type.Optional(Type.String({ maxLength: 40 })),
  rollNo: Type.Optional(Type.String({ maxLength: 40 })),
  kind: Type.Optional(Type.String({ maxLength: 40 })),
  title: Type.Optional(Type.String({ maxLength: 200 })),
  description: Type.Optional(Type.String({ maxLength: 1200 })),
  issuedOn: Type.Optional(Type.String({ maxLength: 20 })),
  period: Type.Optional(Nullable(Type.String({ maxLength: 100 }))),
  eventOrCourse: Type.Optional(Nullable(Type.String({ maxLength: 160 }))),
  marks: Type.Optional(Nullable(CertificateMarksInput)),
  feedback: Type.Optional(Nullable(Type.String({ maxLength: 2000 }))),
  internalNotes: Type.Optional(Nullable(Type.String({ maxLength: 2000 }))),
  clientRef: Type.Optional(Type.String({ maxLength: 80 })),
});

export const CertificateBulkBody = Strict({
  issuerId: ObjectIdString,
  rows: Type.Array(CertificateBulkRowInput, { minItems: 1, maxItems: 200 }),
});

export const CertificateBulkPreviewRow = Strict({
  rowIndex: Type.Integer(),
  status: Type.Union([Type.Literal("ready"), Type.Literal("error"), Type.Literal("unmatched"), Type.Literal("ambiguous"), Type.Literal("duplicate")]),
  student: Nullable(Person),
  rollNo: Nullable(Type.String()),
  title: Nullable(Type.String()),
  kind: Nullable(CollegeRecordKind),
  errors: Type.Array(Type.String()),
  existingRecordId: Nullable(ObjectIdString),
});

export const CertificateBulkPreviewResult = Envelope(
  Strict({
    issuer: Strict({ id: ObjectIdString, name: Type.String(), logo: Nullable(Photo) }),
    summary: Strict({
      total: Type.Integer(),
      ready: Type.Integer(),
      duplicates: Type.Integer(),
      unmatched: Type.Integer(),
      ambiguous: Type.Integer(),
      errors: Type.Integer(),
    }),
    rows: Type.Array(CertificateBulkPreviewRow),
  }),
);

export const CertificateBulkIssueRow = Strict({
  rowIndex: Type.Integer(),
  status: Type.Union([Type.Literal("issued"), Type.Literal("duplicate"), Type.Literal("unmatched"), Type.Literal("ambiguous"), Type.Literal("error")]),
  recordId: Nullable(ObjectIdString),
  credentialId: Nullable(Type.String()),
  student: Nullable(Person),
  rollNo: Nullable(Type.String()),
  errors: Type.Array(Type.String()),
});

export const CertificateBulkIssueResult = Envelope(
  Strict({
    summary: Strict({
      total: Type.Integer(),
      issued: Type.Integer(),
      duplicates: Type.Integer(),
      unmatched: Type.Integer(),
      ambiguous: Type.Integer(),
      errors: Type.Integer(),
    }),
    rows: Type.Array(CertificateBulkIssueRow),
  }),
);

export const CertificateParams = Strict({ id: ObjectIdString, certificateId: ObjectIdString });
export const CertificateFileQuery = Strict({ download: Type.Optional(Type.Literal("1")) });
export const CertificateQuery = Strict({
  ...PageQuery,
  userId: Type.Optional(ObjectIdString),
  kind: Type.Optional(CollegeRecordKind),
  status: Type.Optional(Type.Union([Type.Literal("valid"), Type.Literal("revoked")])),
});
export const RevokeBody = Strict({ reason: Type.String({ minLength: 5, maxLength: 300, description: "Why, for the student and the college's records" }) });
export const CertificateStatus = Type.Union([Type.Literal("valid"), Type.Literal("revoked")]);
const CredentialId = Type.String({ description: "Its public credential ID, like RX-7K2M-9QHD-W4TP. Anyone can check it." });

export const CertificateCard = Strict({
  id: ObjectIdString,
  credentialId: CredentialId,
  kind: CollegeRecordKind,
  title: Type.String(),
  description: Type.String(),
  issuedOn: Type.String({ description: "YYYY-MM-DD" }),
  file: Nullable(Photo, { description: "A picture of the certificate" }),
  issuer: Strict({ id: ObjectIdString, name: Type.String(), logo: Nullable(Photo) }),
  college: Strict({ id: ObjectIdString, name: Type.String() }),
});
export type CertificateCard = Static<typeof CertificateCard>;
export const MyCertificate = Strict({
  ...CertificateCard.properties,
  shown: Type.Boolean({ description: "On your public profile. New certificates are hidden until you show them." }),
});
export const MyCertificateResult = Envelope(MyCertificate);
export const MyCertificateList = ListEnvelope(MyCertificate);
export const MyCertificateParams = Strict({ id: ObjectIdString });
export const VisibilityBody = Strict({ shown: Type.Boolean() });
export const RepCertificate = Strict({
  ...CertificateCard.properties,
  student: Person,
  period: Nullable(Type.String()),
  eventOrCourse: Nullable(Type.String()),
  marks: Nullable(CertificateMarks),
  feedback: Nullable(Type.String()),
  internalNotes: Nullable(Type.String(), { description: "Internal college notes; never visible to the student or publicly." }),
  pdf: Nullable(CertificatePdf, { description: "Private PDF metadata; read via GET /institutions/:id/certificates/:certificateId/file" }),
  shown: Type.Boolean(),
  status: CertificateStatus,
  version: Type.Integer(),
  versions: Type.Array(CertificateVersionEntry),
  deliveryStatus: Type.Literal("delivered"),
  revokedAt: Nullable(DateTime),
  revokeReason: Nullable(Type.String()),
  createdAt: DateTime,
});
export const RepCertificateResult = Envelope(RepCertificate);
export const RepCertificateList = ListEnvelope(RepCertificate);
export const VerifyParams = Strict({ credentialId: Type.String({ minLength: 6, maxLength: 24, pattern: "^[A-Za-z0-9-]+$" }) });
export const CertificateCheck = Envelope(
  Strict({
    credentialId: CredentialId,
    kind: CollegeRecordKind,
    status: Type.Union([Type.Literal("valid"), Type.Literal("revoked")], { description: "`revoked`: the college took it back" }),
    version: Type.Integer(),
    title: Type.String(),
    description: Type.String(),
    student: Strict({ name: Type.String(), username: Nullable(Type.String()) }),
    college: Strict({ id: ObjectIdString, name: Type.String() }),
    issuer: Strict({ name: Type.String(), logo: Nullable(Photo) }),
    issuedOn: Type.String({ description: "YYYY-MM-DD" }),
    revokedAt: Nullable(DateTime),
  }),
);
