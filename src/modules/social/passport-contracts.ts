import { Type, type Static, type TSchema } from "typebox";
import { DateTime, Envelope, ListEnvelope, ObjectIdString, PageQuery, Strict } from "../../contracts/common.js";
import { CertificateCard, CertificateMarks, CertificatePdf, CertificateStatus, CertificateVersionEntry, CollegeRecordKind } from "./college-contracts.js";

const Nullable = <T extends TSchema>(schema: T, options?: { description?: string }) => Type.Union([schema, Type.Null()], options);
const IsoDate = Type.String({ pattern: "^\\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\\d|3[01])$", description: "YYYY-MM-DD" });
const SafeUrl = Type.String({ maxLength: 500, pattern: "^https?://\\S+$", description: "An http:// or https:// link" });

export const PASSPORT_SECTIONS = ["education", "career", "skills", "achievements", "projects", "portfolio"] as const;
export const PassportSection = Type.Union(
  [
    Type.Literal("education"),
    Type.Literal("career"),
    Type.Literal("skills"),
    Type.Literal("achievements"),
    Type.Literal("projects"),
    Type.Literal("portfolio"),
  ],
  { description: "Passport section: education, career, skills, achievements, projects or portfolio" },
);

export const PassportVerification = Type.Union([Type.Literal("self_added"), Type.Literal("institution_verified")], {
  description: "`self_added` entries are written by the student; `institution_verified` records are issued directly by a verified institution.",
});

export const PassportPrivacyVisibility = Type.Union([Type.Literal("private"), Type.Literal("selected")], {
  description: "`private` (the default) hides all Passport entries from public profiles; `selected` shows only entries you marked `shown: true`.",
});

export const PassportAttachmentView = Strict({
  name: Type.String(),
  contentType: Type.Union([Type.Literal("application/pdf"), Type.Literal("image/jpeg"), Type.Literal("image/png")]),
  bytes: Type.Integer(),
});

export const PassportFileUploadResult = Envelope(
  Strict({
    id: ObjectIdString,
    ...PassportAttachmentView.properties,
  }),
);

export const PassportEntryParams = Strict({ id: ObjectIdString });
export const PassportFileQuery = Strict({
  download: Type.Optional(Type.Literal("1")),
});

const Tag = Type.String({ minLength: 1, maxLength: 40 });
const Tags = Type.Array(Tag, { maxItems: 15, description: "Optional short labels such as skills or technologies" });

export const PassportEntryCreate = Strict({
  section: PassportSection,
  title: Type.String({ minLength: 2, maxLength: 120 }),
  organization: Type.Optional(Nullable(Type.String({ minLength: 1, maxLength: 120 }))),
  subtitle: Type.Optional(Nullable(Type.String({ minLength: 1, maxLength: 120 }))),
  description: Type.Optional(Type.String({ maxLength: 2000 })),
  startDate: Type.Optional(Nullable(IsoDate)),
  endDate: Type.Optional(Nullable(IsoDate)),
  ongoing: Type.Optional(Type.Boolean({ description: "True while still in progress; when true, `endDate` must be null or omitted." })),
  url: Type.Optional(Nullable(SafeUrl)),
  tags: Type.Optional(Tags),
  attachmentId: Type.Optional(Nullable(ObjectIdString, { description: "A private file uploaded with POST /v1/social/me/passport/files" })),
  shown: Type.Optional(Type.Boolean({ description: "Defaults to false. Only shown publicly when Passport privacy is also set to `selected`." })),
});

export const PassportEntryPatch = Strict(
  {
    section: Type.Optional(PassportSection),
    title: Type.Optional(Type.String({ minLength: 2, maxLength: 120 })),
    organization: Type.Optional(Nullable(Type.String({ minLength: 1, maxLength: 120 }))),
    subtitle: Type.Optional(Nullable(Type.String({ minLength: 1, maxLength: 120 }))),
    description: Type.Optional(Type.String({ maxLength: 2000 })),
    startDate: Type.Optional(Nullable(IsoDate)),
    endDate: Type.Optional(Nullable(IsoDate)),
    ongoing: Type.Optional(Type.Boolean()),
    url: Type.Optional(Nullable(SafeUrl)),
    tags: Type.Optional(Tags),
    attachmentId: Type.Optional(Nullable(ObjectIdString, { description: "A private file uploaded with POST /v1/social/me/passport/files; null removes it" })),
    shown: Type.Optional(Type.Boolean()),
  },
  { minProperties: 1 },
);

export const PassportEntry = Strict({
  id: ObjectIdString,
  section: PassportSection,
  title: Type.String(),
  organization: Nullable(Type.String()),
  subtitle: Nullable(Type.String()),
  description: Type.String(),
  startDate: Nullable(Type.String()),
  endDate: Nullable(Type.String()),
  ongoing: Type.Boolean(),
  url: Nullable(Type.String()),
  tags: Type.Array(Type.String()),
  attachment: Nullable(PassportAttachmentView, { description: "Private attachment metadata; download via GET /v1/social/me/passport/entries/:id/file" }),
  verification: Type.Literal("self_added"),
  shown: Type.Boolean(),
  createdAt: DateTime,
  updatedAt: DateTime,
});
export type PassportEntry = Static<typeof PassportEntry>;
export const PassportEntryResult = Envelope(PassportEntry);
export const PassportEntryList = ListEnvelope(PassportEntry);
export const PassportEntryQuery = Strict({
  ...PageQuery,
  section: Type.Optional(PassportSection),
});

export const PassportVerifiedRecord = Strict({
  ...CertificateCard.properties,
  verification: Type.Literal("institution_verified"),
  section: PassportSection,
  period: Nullable(Type.String()),
  eventOrCourse: Nullable(Type.String()),
  marks: Nullable(CertificateMarks),
  feedback: Nullable(Type.String(), { description: "Feedback shared with the student by the issuing college" }),
  pdf: Nullable(CertificatePdf, { description: "Private PDF metadata; read via GET /v1/social/me/passport/records/:id/file" }),
  status: CertificateStatus,
  version: Type.Integer(),
  versions: Type.Array(CertificateVersionEntry),
  shown: Type.Boolean(),
  revokedAt: Nullable(DateTime),
  revokeReason: Nullable(Type.String()),
  createdAt: DateTime,
});
export type PassportVerifiedRecord = Static<typeof PassportVerifiedRecord>;
export const PassportVerifiedRecordResult = Envelope(PassportVerifiedRecord);
export const PassportVerifiedRecordList = ListEnvelope(PassportVerifiedRecord);
export const PassportRecordQuery = Strict({
  ...PageQuery,
  kind: Type.Optional(CollegeRecordKind),
  status: Type.Optional(CertificateStatus),
});

export const PassportTimelineItem = Strict({
  id: ObjectIdString,
  itemType: Type.Union([Type.Literal("entry"), Type.Literal("record")]),
  verification: PassportVerification,
  section: PassportSection,
  recordKind: Nullable(CollegeRecordKind),
  title: Type.String(),
  organization: Nullable(Type.String()),
  subtitle: Nullable(Type.String()),
  date: Type.String({ description: "YYYY-MM-DD chronological sort date (issuedOn for verified records, endDate or startDate or created date for self-added entries)" }),
  startDate: Nullable(Type.String()),
  endDate: Nullable(Type.String()),
  ongoing: Type.Boolean(),
  status: Type.Union([Type.Literal("active"), Type.Literal("valid"), Type.Literal("revoked")]),
  credentialId: Nullable(Type.String()),
  shown: Type.Boolean(),
  hasAttachment: Type.Boolean(),
  createdAt: DateTime,
});
export type PassportTimelineItem = Static<typeof PassportTimelineItem>;
export const PassportTimelineQuery = Strict({
  ...PageQuery,
  section: Type.Optional(PassportSection),
  verification: Type.Optional(PassportVerification),
});
export const PassportTimelineList = ListEnvelope(PassportTimelineItem);

export const PassportPrivacy = Strict({
  visibility: PassportPrivacyVisibility,
  updatedAt: Nullable(DateTime),
});
export const PassportPrivacyPatch = Strict({
  visibility: PassportPrivacyVisibility,
});
export const PassportPrivacyResult = Envelope(PassportPrivacy);

export const PassportOverviewResult = Envelope(
  Strict({
    privacy: PassportPrivacy,
    counts: Strict({
      education: Type.Integer(),
      career: Type.Integer(),
      skills: Type.Integer(),
      achievements: Type.Integer(),
      projects: Type.Integer(),
      portfolio: Type.Integer(),
      verifiedRecords: Type.Integer(),
      total: Type.Integer(),
    }),
    sections: Strict({
      education: Type.Array(PassportEntry),
      career: Type.Array(PassportEntry),
      skills: Type.Array(PassportEntry),
      achievements: Type.Array(PassportEntry),
      projects: Type.Array(PassportEntry),
      portfolio: Type.Array(PassportEntry),
    }),
    verifiedRecords: Type.Array(PassportVerifiedRecord),
    timeline: Type.Array(PassportTimelineItem),
  }),
);

export const PublicPassportEntry = Strict({
  id: ObjectIdString,
  section: PassportSection,
  title: Type.String(),
  organization: Nullable(Type.String()),
  subtitle: Nullable(Type.String()),
  description: Type.String(),
  startDate: Nullable(Type.String()),
  endDate: Nullable(Type.String()),
  ongoing: Type.Boolean(),
  url: Nullable(Type.String()),
  tags: Type.Array(Type.String()),
  verification: Type.Literal("self_added"),
});

export const PublicPassportResult = Envelope(
  Strict({
    visibility: PassportPrivacyVisibility,
    entries: Type.Array(PublicPassportEntry, { description: "Empty whenever visibility is `private`. Only entries explicitly marked `shown: true` when `selected`." }),
    certificates: Type.Array(CertificateCard, { description: "Valid certificates explicitly shown by the student on their public profile." }),
  }),
);

// Temporary QR & link sharing.

export const PassportShareStatus = Type.Union([
  Type.Literal("scheduled"),
  Type.Literal("active"),
  Type.Literal("expired"),
  Type.Literal("revoked"),
]);

export const PassportShareAccessAction = Type.Union([
  Type.Literal("view"),
  Type.Literal("view_file"),
  Type.Literal("download_file"),
  Type.Literal("denied_download"),
]);

export const PassportShareParams = Strict({ shareId: ObjectIdString });
export const PassportShareTokenParams = Strict({
  token: Type.String({ minLength: 16, maxLength: 128, pattern: "^[A-Za-z0-9_-]+$" }),
});
export const PassportShareFileParams = Strict({
  token: Type.String({ minLength: 16, maxLength: 128, pattern: "^[A-Za-z0-9_-]+$" }),
  id: ObjectIdString,
});

export const PassportShareCreate = Strict({
  label: Type.Optional(Type.String({ minLength: 1, maxLength: 100, description: "Optional label for this share, e.g. Placement Drive" })),
  entryIds: Type.Optional(Type.Array(ObjectIdString, { maxItems: 50, uniqueItems: true })),
  recordIds: Type.Optional(Type.Array(ObjectIdString, { maxItems: 50, uniqueItems: true })),
  startsAt: Type.Optional(DateTime),
  endsAt: DateTime,
  allowDownload: Type.Optional(Type.Boolean({ description: "Defaults to false (view-only). When false, file downloads are rejected and logged." })),
});

export const PassportShareRevokeBody = Type.Optional(
  Type.Union([Strict({ reason: Type.Optional(Type.String({ maxLength: 300 })) }), Type.Null()]),
);

export const PassportShare = Strict({
  id: ObjectIdString,
  label: Nullable(Type.String()),
  entryIds: Type.Array(ObjectIdString),
  recordIds: Type.Array(ObjectIdString),
  startsAt: DateTime,
  endsAt: DateTime,
  allowDownload: Type.Boolean(),
  status: PassportShareStatus,
  revokedAt: Nullable(DateTime),
  revokeReason: Nullable(Type.String()),
  viewCount: Type.Integer(),
  lastViewedAt: Nullable(DateTime),
  createdAt: DateTime,
});
export type PassportShare = Static<typeof PassportShare>;
export const PassportShareResult = Envelope(PassportShare);
export const PassportShareList = ListEnvelope(PassportShare);

export const PassportShareCreatedResult = Envelope(
  Strict({
    share: PassportShare,
    token: Type.String({ description: "Returned once at creation; only its SHA-256 hash is stored on the server." }),
    shareUrl: Type.String({ description: "Full website share link encoded in the QR code." }),
    qrDataUrl: Type.String({ description: "Inline PNG data URL (`data:image/png;base64,...`) encoding `shareUrl`; never stored in public storage." }),
  }),
);

export const PassportShareAccessLog = Strict({
  id: ObjectIdString,
  shareId: ObjectIdString,
  action: PassportShareAccessAction,
  itemType: Type.Union([Type.Literal("share"), Type.Literal("entry"), Type.Literal("record")]),
  itemId: Nullable(ObjectIdString),
  viewerUserId: Nullable(ObjectIdString),
  viewerName: Nullable(Type.String()),
  ip: Nullable(Type.String()),
  userAgent: Nullable(Type.String()),
  at: DateTime,
});
export const PassportShareAccessLogList = ListEnvelope(PassportShareAccessLog);

export const PassportShareWatermark = Strict({
  text: Type.String(),
  screenshotNotice: Type.String(),
});

export const SharedPassportViewResult = Envelope(
  Strict({
    share: Strict({
      id: ObjectIdString,
      label: Nullable(Type.String()),
      startsAt: DateTime,
      endsAt: DateTime,
      allowDownload: Type.Boolean(),
    }),
    owner: Strict({
      id: ObjectIdString,
      name: Type.String(),
      username: Nullable(Type.String()),
      avatarUrl: Nullable(Type.String()),
    }),
    entries: Type.Array(PassportEntry),
    records: Type.Array(PassportVerifiedRecord),
    watermark: PassportShareWatermark,
  }),
);

