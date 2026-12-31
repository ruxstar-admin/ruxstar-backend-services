import { MongoClient, type ClientSession, type Db, type ObjectId } from "mongodb";
import type { Static } from "typebox";
import type { ModuleName } from "../contracts/common.js";
import type { BusinessType, PodProduct } from "../modules/vendor/catalog.js";

export type SwitchableModule = Static<typeof ModuleName>;

/** Every stored document carries these. Bump `schemaVersion` when a document's shape changes. */
export interface Stamped {
  createdAt: Date;
  updatedAt: Date;
  schemaVersion: number;
}

export interface UserRoles {
  vendor?: boolean;
  vendorStaff?: boolean;
  delivery?: boolean;
  ruxstarStaff?: boolean;
  admin?: boolean;
}

export type KycState = "none" | "pending" | "approved" | "rejected" | "expired";

export interface UserDoc extends Stamped {
  _id: ObjectId;
  /** E.164, for example +919876543210. */
  phone: string;
  /** Unique only once verified, so typing someone else's address blocks nobody. */
  email?: string;
  emailVerified?: boolean;
  passwordHash?: string;
  /** The two hashes before the current one, newest first. None of the three can be reused. */
  passwordHistory?: string[];
  name?: string;
  username?: string;
  dob?: string | null;
  gender?: "female" | "male" | "other" | null;
  /** Public URL of the profile photo. */
  avatar?: string | null;
  /** Bucket object behind `avatar`, kept so a replaced or removed photo can be deleted. */
  avatarKey?: string | null;
  bio?: string | null;
  status: "active" | "locked" | "deleted";
  /**
   * Set when the user deletes the account. Phone, username and email move here so others can take
   * them; `purgeAt` (a TTL index) removes the whole record.
   */
  deletion?: { at: Date; phone: string; username: string | null; email: string | null };
  purgeAt?: Date;
  /** Who a delivery partner calls in an emergency, shown only to them. Goes with the account. */
  emergencyContact?: { name: string; phone: string };
  roles: UserRoles;
  kyc: { base?: KycState; vendor?: KycState; delivery?: KycState };
  lock?: { failedCount: number; lockedUntil: Date | null };
  consent?: { termsVersion: string; acceptedAt: Date };
  home?: { city: string | null };
  prefs?: Record<string, unknown>;
  /** Counters kept by Social: live posts, and likes plus comments those posts have received. */
  social?: { posts?: number; engagements?: number; followers?: number; following?: number };
  /** The Ruxstar Card, issued when identity KYC is approved. `id` looks like RUX-1A2B-3C4D. */
  card?: { id: string; issuedAt: Date };
  /** Why the Ruxstar team put the account on hold (`status: "locked"`). Removed when it is unlocked. */
  suspension?: { by: ObjectId; at: Date; reason: string };
  /** When they last had the app or website open, to the minute. People they chat with see "Active 5m ago". */
  activeAt?: Date;
  /** Activity status off: `activeAt` isn't kept, and they don't see anyone else's either. */
  hideActivity?: boolean;
  /** Phone alerts turned off, by kind. Missing is on. Orders, bookings and account notices can't be turned off. */
  mutedAlerts?: AlertKind[];
  /** What they picked to see more of. Missing or empty: nothing picked. */
  interests?: BusinessModule[];
}

/** The phone alerts someone can turn off. */
export type AlertKind = "community" | "messages" | "offers";

export type KycTrack = "base" | "vendor" | "delivery";

/** Bikes and scooters only (decision 57). */
export type VehicleType = "bike" | "scooter";
/** `locked` follows the third rejection; only support can reopen it. */
export type KycCaseStatus = "in_progress" | "submitted" | "approved" | "rejected" | "locked";
export type KycStepStatus = "pending" | "verified" | "failed";

export interface KycAddress {
  line1: string;
  line2: string | null;
  city: string;
  state: string;
  pincode: string;
}

/**
 * One verification track for one user. Only Cashfree's references, the last 4 Aadhaar digits and a
 * masked PAN are kept; the Aadhaar photo is held only until the face match uses it.
 */
export interface KycCaseDoc extends Stamped {
  _id: ObjectId;
  userId: ObjectId;
  track: KycTrack;
  status: KycCaseStatus;
  /** Rejections so far. The third locks the case. */
  rejections: number;
  steps: {
    aadhaar?: {
      status: KycStepStatus;
      verificationId: string;
      referenceId: string | null;
      name: string | null;
      last4: string | null;
      /** Base64 JPEG, removed once the face match passes or the case is decided. */
      photo?: string;
      reason: string | null;
      tries: number;
      at: Date;
    };
    pan?: {
      status: KycStepStatus;
      masked: string;
      /** Keyed hash of the full PAN, so one PAN cannot verify two accounts. */
      hash: string;
      registeredName: string | null;
      nameMatch: string | null;
      reason: string | null;
      tries: number;
      at: Date;
    };
    face?: { status: KycStepStatus; livenessScore: number | null; matchScore: number | null; reason: string | null; tries: number; at: Date };
    business?: {
      name: string;
      address: KycAddress;
      gstin: { number: string; legalName: string | null; status: string | null } | null;
      tries: number;
      at: Date;
    };
    /** Delivery track: the driving licence and the vehicle. Photos are JPEGs in the private print files bucket under `kyc/`. */
    licence?: { number: string | null; photo: { key: string; bytes: number } | null; at: Date };
    vehicle?: { type: VehicleType | null; number: string | null; photo: { key: string; bytes: number } | null; at: Date };
  };
  submittedAt: Date | null;
  /** The latest decision. Earlier ones are in the audit log. */
  review: { by: ObjectId; at: Date; decision: "approved" | "rejected"; reason: string | null } | null;
}

/** The modules a vendor can open a business in. Each business is in exactly one. */
export type BusinessModule = "pod" | "events" | "coaching" | "stays" | "turf" | "shop" | "gigs" | "salon" | "clinic" | "halls" | "gym" | "grocery";
/** The modules run on the local shop engine: their businesses, products and orders share its collections. */
export type ShopModule = "shop" | "grocery";

export interface BusinessPhoto extends PostPhoto {
  id: string;
}

/** Where a business is, as in the v1 picker: state and city always, the rest when the vendor gives it. */
export interface BusinessLocation {
  state: string;
  city: string;
  doorNo: string | null;
  building: string | null;
  street: string | null;
  area: string | null;
  pincode: string | null;
  /** From "Use current location". */
  point: { lat: number; lng: number } | null;
}

/** One print product's prices, in paise. `per_unit` uses `basePrice`; `per_page` (documents) uses `bw` and `color`. */
export interface PodPrice {
  product: PodProduct;
  model: "per_unit" | "per_page";
  minQuantity: number;
  /** Overrides the business's turnaround for this product. */
  turnaroundDays: number | null;
  basePrice: number | null;
  bw: number | null;
  color: number | null;
  /** Extra charge per unit (or per page) for an option value, such as size XL or spiral binding. */
  extras: { option: string; value: string; price: number }[];
  /** What customers can choose, by option. An option the shop never set has the catalog's usual values. */
  offered?: { option: string; values: string[] }[];
  /** Packed weight of one unit (or page), in grams. With it, customers outside the Ruxstar area can pick their courier. */
  unitGrams?: number | null;
  /** From this many units (or pages) the unit price becomes `unitPrice`. */
  tiers: { from: number; unitPrice: number }[];
}

/** What a shop charges to deliver, in paise: `base` covers the first `includedKm`, then `perKm` for each km after. All 0 is free. */
export interface DeliveryFee {
  base: number;
  includedKm: number;
  perKm: number;
}

/** A print on demand business's setup: what it prints, where, and for how much. */
export interface PodSetup {
  products: PodProduct[];
  serveAll: boolean;
  /** Lower case. */
  cities: string[];
  turnaroundDays: number;
  /** Paise. */
  minOrder: number;
  notes: string | null;
  prices: PodPrice[];
  /** Missing on shops from before it: free. */
  deliveryFee?: DeliveryFee;
  /** Customers can collect from the shop and see its street address. Missing is no. */
  pickup?: boolean;
  /** Delivers with its own people, so it isn't held to Ruxstar's delivery areas. Missing is yes. */
  ownDelivery?: boolean;
}

/** A local shop's delivery, pickup and returns. Same-city only. */
export interface ShopSetup {
  /** Delivers in its city, by its own team or Ruxstar partners. */
  delivery: boolean;
  /** Delivers with its own people, so it isn't held to Ruxstar's delivery areas. Missing is yes. */
  ownDelivery?: boolean;
  /** Customers can collect from the shop. */
  pickup: boolean;
  /** Road km from the shop it delivers to; null for anywhere in its city. */
  radiusKm: number | null;
  deliveryFee: DeliveryFee;
  /** Paise of items; 0 for none. */
  minOrder: number;
  /** Takes returns within Ruxstar's return days; false is "No returns". */
  returns: boolean;
  notes: string | null;
  /** The owner is warned when a size or pack has this many left or fewer. Missing is 5. */
  lowStockAt?: number;
}

/** A weekly delivery window at a grocery store, such as Mondays 07:00 to 09:00 for up to 20 orders. */
export interface GrocerySlot {
  id: string;
  /** 0 is Sunday, as in `Date.getDay`. */
  day: number;
  /** "HH:MM", India time. */
  start: string;
  end: string;
  /** Orders it takes on one date. */
  capacity: number;
}

/** A grocery store's delivery windows and ASAP, on top of its `shop` setup (delivery, pickup, fee, minimum order, returns). */
export interface GrocerySetup {
  slots: GrocerySlot[];
  /** A slot closes this many minutes before it starts. */
  cutoffMinutes: number;
  /** Delivers as soon as it can, while open and within `hours`. */
  asap: boolean;
  /** "HH:MM" India time; ASAP orders are taken between them. */
  hours: { from: string; to: string };
}

/** A freelancer's profile, on their `gigs` business. The business's name is their display name and its description the bio. */
export interface FreelancerProfile {
  /** One line, up to 80 characters. */
  headline: string;
  /** A key of the freelancers module's categories. */
  category: string;
  skills: string[];
  languages: string[];
  /** Lower case; null when they don't say. */
  city: string | null;
  /** Up to 12 photos and links together. */
  portfolio: { photos: BusinessPhoto[]; links: { id: string; title: string; url: string }[] };
}

/** A business a vendor started adding, as typed. `_id` is the vendor: one each. Kept 90 days. */
export interface SignupDraftDoc {
  _id: ObjectId;
  module: BusinessDoc["module"] | null;
  type: BusinessDoc["type"] | null;
  values: {
    name: string;
    phone: string;
    description: string;
    state: string;
    city: string;
    doorNo: string;
    building: string;
    street: string;
    area: string;
    pincode: string;
    point: { lat: number; lng: number } | null;
  };
  updatedAt: Date;
}

/** One device's openings of a business's public page on one day in India. Kept 13 months. */
export interface BusinessVisitDoc {
  _id: ObjectId;
  businessId: ObjectId;
  vendorId: ObjectId;
  day: string;
  /** A random code the website or app made for the device. */
  device: string;
  /** Who was signed in, once they were. */
  userId?: ObjectId;
  views: number;
  firstAt: Date;
  at: Date;
}

/** One device's visits to one business post on a day in India. Kept for 400 days. */
export interface PostVisitDoc {
  _id: ObjectId;
  postId: ObjectId;
  businessId: ObjectId;
  vendorId: ObjectId;
  day: string;
  device: string;
  /** Who was signed in, once they were. */
  userId?: ObjectId;
  /** Times it was seen, its item opened, and its shop opened. */
  view?: number;
  product?: number;
  shop?: number;
  /** When its item or shop was opened, the last 20. */
  opens?: Date[];
  at: Date;
}

export type OfferAction = "buy" | "cart" | "customize" | "enroll" | "demo" | "rooms" | "slot" | "hire" | "book" | "dates" | "join";

export interface BusinessDoc extends Stamped {
  _id: ObjectId;
  ownerId: ObjectId;
  module: BusinessModule;
  type: BusinessType;
  name: string;
  /** Up to 500 characters. */
  description: string | null;
  /** 10 digits. */
  phone: string | null;
  location: BusinessLocation | null;
  /** Print on demand businesses only. */
  pod: PodSetup | null;
  /** Local shops only; missing until the owner sets delivery and returns. */
  shop?: ShopSetup | null;
  /** Grocery stores only, with `shop`; missing until the owner sets delivery slots. */
  grocery?: GrocerySetup | null;
  /** Freelancer profiles only: one per person, made with "Start freelancing". */
  freelancer?: FreelancerProfile | null;
  gstin: { number: string; legalName: string | null; status: string | null } | null;
  photos: BusinessPhoto[];
  /** `draft` until the vendor publishes it. Only drafts can be deleted. */
  status: "draft" | "live";
  /** Whether a live business is taking orders and bookings right now. */
  open: boolean;
  publishedAt: Date | null;
  /** Set while the Ruxstar team holds the business; customers can't see it. Removed on restore. */
  suspension?: { by: ObjectId; at: Date; reason: string };
  /** Live reviews, counted again on every change to one (decision 55). Missing before the first. */
  rating?: { count: number; sum: number };
}

/**
 * Where a vendor is paid, or in `rider_payout_methods` a Ruxstar delivery partner. One each, checked with Cashfree before
 * it is saved; someone who is both keeps two.
 */
export interface PayoutMethodDoc extends Stamped {
  _id: ObjectId;
  userId: ObjectId;
  kind: "bank" | "upi";
  /** The name the bank has for the account. */
  holderName: string | null;
  nameMatch: string | null;
  /** `number` is sealed with the payout key; only the last 4 digits are ever shown. */
  bank?: { number: string; last4: string; ifsc: string; bankName: string | null };
  upi?: { vpa: string };
  verifiedAt: Date;
}

/**
 * A withdrawal of everything available. `amount` leaves the vendor's balance; `fee` is Ruxstar's and `amount - fee`
 * reaches the bank. A person has at most one pending at a time, as a vendor or as a partner. A failed one puts `amount` back.
 */
export interface PayoutDoc extends Stamped {
  _id: ObjectId;
  /** Who is paid: the vendor, or the delivery partner when `payee` is "rider". */
  vendorId: ObjectId;
  /** Missing: a vendor's withdrawal. "rider": a Ruxstar delivery partner's, out of `rider:<id>` (decision 59). */
  payee?: "rider";
  /** Paise. */
  amount: number;
  /** Paise, the payout fee in force when it was asked for. */
  fee: number;
  status: "pending" | "paid" | "failed";
  /** How it was sent, for example "Bank ••1191" or "asha@upi". */
  to: string;
  /** Where it goes, copied when asked for, so a later change of account can't redirect it. */
  destination: { name: string; bank?: { number: string; ifsc: string }; upi?: { vpa: string } };
  /** Cashfree's `transfer_id`. */
  transferId: string;
  utr: string | null;
  paidAt: Date | null;
  /** Cashfree's reason code once it failed. */
  failure: string | null;
  /** Times it was sent to Cashfree; a transfer Cashfree never got is sent again, up to a limit. */
  attempts: number;
  checkedAt: Date | null;
}

export type PostKind = "personal" | "business";

export interface PostPhotoFile {
  key: string;
  url: string;
  width: number;
  height: number;
}

export interface PostPhoto extends PostPhotoFile {
  /** Narrower copies, narrowest first. Missing on photos uploaded before they were made. */
  smaller?: PostPhotoFile[];
}

/** Authors are read from `users` when posts are shown, so a new name or photo shows everywhere at once. */
export interface PostDoc extends Stamped {
  _id: ObjectId;
  authorId: ObjectId;
  kind: PostKind;
  text: string;
  media: PostPhoto[];
  counts: { likes: number; comments: number };
  /** The business a business post is for. Posts linked to a live print shop show an Order button. */
  businessId?: ObjectId | null;
  /** The event the post is about, put on by the same business or community: the post links to it. */
  eventId?: ObjectId | null;
  /** What the business sells that the post is about, and its button. `id` is the item's id, or a print product's key. */
  tag?: { id: string; action: OfferAction };
  /** The community a personal post was made in. Only its admins and granted posters can post there. */
  communityId?: ObjectId | null;
  /**
   * `members`: only the community's current members see it, checked at every read, so leaving or being removed takes it
   * away at once. Only in a community. Missing is `public`.
   */
  visibility?: "public" | "members";
  /** Marked by the community's admins as an announcement. */
  announcement?: boolean;
  /** When its community's members were told about it as an announcement: once, however often it is marked again. */
  announcedAt?: Date;
  /** `removed` is a takedown by the Ruxstar team; its photos are deleted like a deleted post's. */
  status: "live" | "deleted" | "removed";
  editedAt: Date | null;
  removal?: { by: ObjectId; at: Date; reason: string };
}

/** A photo uploaded for a post. Unused ones are deleted a day later, on the uploader's next upload. */
export interface PostMediaDoc extends PostPhoto {
  _id: ObjectId;
  userId: ObjectId;
  postId: ObjectId | null;
  createdAt: Date;
}

export interface PostReactionDoc {
  _id?: ObjectId;
  postId: ObjectId;
  userId: ObjectId;
  /** `hide`: not interested, so it leaves their feed and its author shows less. */
  kind: "like" | "save" | "hide";
  createdAt: Date;
}

export interface PostCommentDoc extends Stamped {
  _id: ObjectId;
  postId: ObjectId;
  authorId: ObjectId;
  text: string;
  status: "live" | "deleted";
  editedAt?: Date | null;
}

export type CommunityRole = "admin" | "poster" | "member";

/**
 * `general`: anyone starts and joins one. `college`: a verified institution's own community, one per institution, whose
 * admins are its verified representatives and members its linked students. `club`: a smaller community inside a college's.
 */
export type CommunityKind = "general" | "college" | "club";

/** A public community. Anyone can read it and join; only its admins and members granted posting can post in it. */
export interface CommunityDoc extends Stamped {
  _id: ObjectId;
  name: string;
  /** The name in lower case, for search by its start. */
  nameKey: string;
  /** Fixed when the community is made, so its address never changes. Unique. */
  slug: string;
  about: string;
  createdBy: ObjectId;
  memberCount: number;
  /** `closed` when its last member, an admin, left. Its name stays taken so old links never point somewhere new. */
  status: "live" | "closed" | "removed";
  /** Missing on communities made before kinds, until the startup migration sets it: kindOf() reads those. */
  kind?: CommunityKind;
  /** The institution of a college community or a club. A club is only for its linked students and verified representatives. */
  institutionId?: ObjectId | null;
  /** A club's college community. */
  parentId?: ObjectId | null;
}

/** One person's place in a community. Admins manage members and roles; posters post; members read and join. */
export interface CommunityMemberDoc {
  _id?: ObjectId;
  communityId: ObjectId;
  userId: ObjectId;
  role: CommunityRole;
  joinedAt: Date;
  /** A college community's poster role that came with being an event lead or content creator ambassador, taken back when that ends. */
  ambassador?: boolean;
}

/**
 * A linked student's proposal for a club in their college community, for the institution's verified representatives to
 * answer. One waits per student per institution. Approving makes the club with its head as admin.
 */
export interface ClubProposalDoc extends Stamped {
  _id: ObjectId;
  institutionId: ObjectId;
  /** The college community the club would be in. */
  communityId: ObjectId;
  proposerId: ObjectId;
  name: string;
  about: string;
  status: "pending" | "approved" | "rejected";
  decidedBy: ObjectId | null;
  decidedAt: Date | null;
  /** Why the representatives turned it down. */
  reason: string | null;
  /** The club approving made. */
  clubId: ObjectId | null;
  /** Who runs that club: the proposer, unless the representative chose another student or representative. */
  headId: ObjectId | null;
}

/**
 * A club's money as its college writes it down: `budget` is what a representative gave it, `spent` what a head or
 * representative used. Only a record: nothing is paid through Ruxstar. Taking a line off keeps it, marked removed.
 */
export interface ClubMoneyDoc extends Stamped {
  _id: ObjectId;
  clubId: ObjectId;
  institutionId: ObjectId;
  kind: "budget" | "spent";
  amount: number;
  note: string;
  by: ObjectId;
  removedAt: Date | null;
  removedBy: ObjectId | null;
}

export type InstitutionType = "school" | "college" | "university" | "coaching" | "other";
/** `pending` waits for the Ruxstar console; only `verified` institutions are public, take students and earn a share. */
export type InstitutionStatus = "pending" | "verified" | "rejected" | "suspended";

/**
 * A school, college, university or coaching institute's page, asked for by a user and checked by the Ruxstar console. Its
 * linked students' purchases earn it `sharePercent` of Ruxstar's commission for `windowDays` from each student's first link;
 * event tickets earn none.
 */
export interface InstitutionDoc extends Stamped {
  _id: ObjectId;
  name: string;
  /** The name in lower case, for search by its start. */
  nameKey: string;
  type: InstitutionType;
  /** Lower case, for the city filter. */
  city: string;
  cityName: string;
  address: string;
  /**
   * Where it is on the map, looked up from its name and address the first time someone asks how far a PG is from it.
   * `of` is what was looked up, so a changed name or address is looked up again; a failed look-up is tried again after a day.
   */
  place?: { point: { lat: number; lng: number } | null; of: string; at: Date };
  about: string;
  website: string | null;
  /** Affiliation or registration number, as the institution gives it. */
  registrationNo: string | null;
  /**
   * The name and city without case, spaces, punctuation or the words "the", "of" and "and", and the registration number
   * without case, spaces or punctuation: a second institution with either of them waiting, verified or on hold is refused.
   * Missing on institutions asked for before they were kept, until the startup migration sets them.
   */
  matchKey?: string | null;
  registrationKey?: string | null;
  logo: PostPhoto | null;
  cover: PostPhoto | null;
  status: InstitutionStatus;
  /** Why the console turned it down or put it on hold. */
  reason: string | null;
  createdBy: ObjectId;
  verifiedAt: Date | null;
  /** When it was verified and not on hold. A purchase earns a share only inside one. */
  verifiedSpans: { from: Date; to: Date | null }[];
  sharePercent: number;
  windowDays: number;
  /** Where Ruxstar pays its share. The account number is sealed with the payout key. */
  bank: { holderName: string; number: string; last4: string; ifsc: string; setBy: ObjectId; at: Date } | null;
  /** Its college community, made when Ruxstar first verifies it. Set once its admins and members are in. */
  communityId?: ObjectId | null;
}

/** `revoked` by the console after being verified. Only `verified` representatives manage the page. */
export type InstitutionRepStatus = "pending" | "verified" | "rejected" | "revoked";

/** Someone who runs an institution's page: its creator, or someone a verified representative added. The console checks each one. */
export interface InstitutionRepDoc extends Stamped {
  _id: ObjectId;
  institutionId: ObjectId;
  userId: ObjectId;
  addedBy: ObjectId;
  designation: string;
  officialEmail: string | null;
  /** What they offer as proof: an ID card number, a letter, where to check. */
  proof: string;
  proofPhotos: PostPhoto[];
  status: InstitutionRepStatus;
  reason: string | null;
  decidedBy: ObjectId | null;
  decidedAt: Date | null;
}

export type PassportConsentScope = "profile" | "academic_records" | "achievements" | "reviews";
export type StudentDepartureKind = "alumni" | "former";
export type StudentEndReason = "left" | "removed" | "switched" | "graduated" | "course_ended";

export interface CourseEndExtensionDoc {
  from: Date | null;
  to: Date;
  reason: string;
  by: ObjectId;
  at: Date;
}

/**
 * A student's request to join an institution, and once approved their link to it. The link ends when they leave, are
 * removed, graduate, reach their verified course end date, or join another institution, and is kept with its window.
 * Legacy rows omit the consent/batch/courseEndAt fields and continue working unchanged.
 */
export interface InstitutionStudentDoc extends Stamped {
  _id: ObjectId;
  institutionId: ObjectId;
  userId: ObjectId;
  rollNo: string | null;
  course: string | null;
  batch?: string | null;
  year: number | null;
  /** Optional YYYY-MM-DD enrollment dates provided by the student. */
  enrollmentStart?: string | null;
  enrollmentEnd?: string | null;
  status: "requested" | "correction_requested" | "rejected" | "active" | "ended";
  requestedAt: Date;
  decidedBy: ObjectId | null;
  decidedAt: Date | null;
  reason: string | null;
  correctionFields?: string[] | null;
  startAt: Date | null;
  endAt: Date | null;
  endReason: StudentEndReason | null;
  departureKind?: StudentDepartureKind | null;
  /** Student-chosen consent scope; defaults to `["profile", "academic_records"]` for legacy links. */
  consentScope?: PassportConsentScope[];
  consentGrantedAt?: Date | null;
  consentExpiresAt?: Date | null;
  consentWithdrawnAt?: Date | null;
  /** Verified course end date; active links with `courseEndAt <= now` automatically end. Null/absent on legacy links. */
  courseEndAt?: Date | null;
  courseEndHistory?: CourseEndExtensionDoc[];
}

/** A verified institution's private student roster row, matched against student join requests on rollNo, course and batch. */
export interface InstitutionRosterDoc extends Stamped {
  _id: ObjectId;
  institutionId: ObjectId;
  rollNo: string;
  rollNoKey: string;
  course: string;
  courseKey: string;
  batch: string;
  batchKey: string;
  studentName: string | null;
  /** Expected course end date (YYYY-MM-DD); copied onto approved links when not overridden. */
  courseEndDate: string | null;
  status: "active" | "graduated" | "inactive";
  uploadedBy: ObjectId;
}

/**
 * One institution share of Ruxstar's commission on a release (`inst-share:<releaseTxnId>`), a clawback of it after a
 * refund (`inst-clawback:<refundTxnId>`), or the organiser's share of a ticket booking for one of its communities' events,
 * made available when the event ended (`inst-tickets:<releaseTxnId>`). `month` is the month in India it was booked in,
 * which its statement covers.
 */
export interface InstitutionShareDoc {
  _id: string;
  kind: "share" | "clawback" | "tickets";
  institutionId: ObjectId;
  /** The buyer. On `tickets`, the ticket buyer, who need not be a student. */
  studentId: ObjectId;
  /** Null on `tickets`. */
  linkId: ObjectId | null;
  /** On `tickets`: the event, and the community that ran it. */
  event?: { id: ObjectId; title: string; orderNo: number; communityId: ObjectId; communityName: string };
  source: { type: LedgerEntryDoc["source"]["type"]; id: ObjectId };
  /** The release or refund it follows. */
  txnId: string;
  purchasedAt: Date;
  /** Ruxstar's commission on the release, or the commission refunded; never the platform fee. On `tickets`, what Ruxstar kept as commission. */
  commission: number;
  /** 0 on `tickets`. */
  percent: number;
  /** The version of the console share rule that set `percent`, copied onto its clawbacks. Missing or null: the institution's own `sharePercent` did. */
  rule?: { id: ObjectId; version: number; scope: ShareRuleScope; value: string } | null;
  /** Signed: a clawback is minus. */
  amount: number;
  month: string;
  at: Date;
  /** When its month closed and it became withdrawable. A `tickets` row's money was withdrawable from `at`. */
  releasedAt: Date | null;
}

/** A closed month: its shares moved from pending to withdrawable (`inst-release:<institutionId>:<month>`). `_id` is `<institutionId>:<month>`. */
export interface InstitutionStatementDoc {
  _id: string;
  institutionId: ObjectId;
  month: string;
  net: number;
  closedAt: Date;
}

/** Ruxstar paying an institution its withdrawable share by bank transfer, marked paid in the console. */
export interface InstitutionPayoutDoc {
  _id: ObjectId;
  institutionId: ObjectId;
  amount: number;
  utr: string;
  note: string | null;
  by: ObjectId;
  paidAt: Date;
}

/** What a console share rule matches on a purchase: the selling business's module, the business itself, or where it is. */
export type ShareRuleScope = "module" | "business" | "state" | "city" | "pincode";

/**
 * One version of a share rule the Ruxstar console sets for every institution: the share of Ruxstar's commission on purchases
 * matching `scope` and `value`, instead of the institution's own. A change saves a new version under the same `ruleId` and
 * ends the one before; a removed rule's last version is ended with no new one. Only the `current` version of each rule counts.
 */
export interface InstitutionShareRuleDoc {
  _id: ObjectId;
  ruleId: ObjectId;
  /** 1 for the first. */
  version: number;
  /** The latest version of a rule that wasn't removed. One per `scope` and `value`. */
  current: boolean;
  scope: ShareRuleScope;
  /** A module name, a business id as hex, a state or city in lower case, or a 6-digit pincode. */
  value: string;
  /** `value` as typed, for display. */
  label: string;
  /** 0 to 100; 0 shares nothing. */
  percent: number;
  /** An inactive rule is skipped, as if it wasn't there. */
  active: boolean;
  /**
   * When this version starts and stops counting, at the moment a share is booked (the commission's release).
   * Missing or null means no bound. A share already booked keeps the percent it was given.
   */
  effectiveFrom?: Date | null;
  effectiveTo?: Date | null;
  note: string | null;
  by: ObjectId;
  createdAt: Date;
  /** When a newer version replaced it or the rule was removed. */
  endedAt: Date | null;
  endedBy: ObjectId | null;
  removed: boolean;
}

export type AmbassadorPosition = "campus_lead" | "community_lead" | "content_creator" | "business_lead" | "event_lead";

/**
 * A linked student's application to be one of an institution's campus ambassadors, and once Ruxstar approves it their time
 * in the position. One approved ambassador per position and institution, one position per person, and one open
 * application per person. `ended` when their student link ended.
 */
export interface AmbassadorDoc extends Stamped {
  _id: ObjectId;
  institutionId: ObjectId;
  userId: ObjectId;
  position: AmbassadorPosition;
  pitch: string;
  status: "applied" | "approved" | "rejected" | "withdrawn" | "removed" | "ended";
  /** Verified representatives who back the application. */
  endorsements: { userId: ObjectId; at: Date }[];
  decidedBy: ObjectId | null;
  decidedAt: Date | null;
  /** Why Ruxstar turned it down or removed them. */
  reason: string | null;
  endedAt: Date | null;
  /** The last moment of their term, as the college set it. Null or missing: no end set, as for those approved before terms. */
  termEndsAt?: Date | null;
}

/**
 * What Ruxstar gives a college when it is verified, one per institution: a QR code opening its college community, a drafted
 * welcome announcement and an optional poster and reel. Its representatives approve it, which posts the announcement in
 * the community, or ask for changes.
 */
export interface WelcomeKitDoc extends Stamped {
  _id: ObjectId;
  institutionId: ObjectId;
  communityId: ObjectId;
  /** The college community's page on the website, which the QR code opens. */
  link: string;
  /** A PNG in the post media bucket. */
  qr: { key: string; url: string; width: number };
  announcement: string;
  /** A photo the Ruxstar team uploaded with POST /social/media, held by the kit. */
  poster: PostPhoto | null;
  /** A link to the reel; video isn't uploaded to Ruxstar. */
  reelUrl: string | null;
  /** `draft` while the Ruxstar team prepares it, `ready` for the representatives, `changes` when they asked for changes. */
  status: "draft" | "ready" | "changes" | "approved";
  /** The representatives' request for changes. */
  note: string | null;
  sentBy: ObjectId | null;
  sentAt: Date | null;
  decidedBy: ObjectId | null;
  decidedAt: Date | null;
  /** The welcome post in the college community, once approved. */
  postId: ObjectId | null;
}

/** Who in an institution issues certificates, like its Department of CSE or Coding Club. Its verified representatives make them. */
export interface CertificateIssuerDoc extends Stamped {
  _id: ObjectId;
  institutionId: ObjectId;
  name: string;
  /** Lower case, one per institution. */
  nameKey: string;
  logo: PostPhoto | null;
  createdBy: ObjectId;
}

export type CollegeRecordKind = "certificate" | "marksheet" | "achievement" | "academic_review";

export interface CertificateSubjectMark {
  name: string;
  score: string;
  maxScore: string | null;
  grade: string | null;
}

export interface CertificateMarks {
  score: string;
  maxScore: string | null;
  grade: string | null;
  percentage: number | null;
  subjects: CertificateSubjectMark[];
}

export interface CertificateVersionSnapshot {
  kind: CollegeRecordKind;
  title: string;
  description: string;
  issuedOn: string;
  period: string | null;
  eventOrCourse: string | null;
  marks: CertificateMarks | null;
  feedback: string | null;
  hasPhoto: boolean;
  hasPdf: boolean;
}

/** One audited version entry of a college-issued record. Never stores `internalNotes`. */
export interface CertificateVersionDoc {
  version: number;
  action: "issued" | "corrected" | "revoked";
  reason: string | null;
  actorId: ObjectId;
  at: Date;
  snapshot: CertificateVersionSnapshot;
}

/**
 * A record (certificate, marksheet, achievement or academic review) an institution's issuer gave a student who is or
 * was linked to it. Anyone can check it by `credentialId` (with minimal disclosure — never marks, feedback or notes).
 * Legacy rows omit `kind`, `version`, etc. and default to `certificate` / version 1.
 */
export interface CertificateDoc extends Stamped {
  _id: ObjectId;
  /** Unique, like RX-7K2M-9QHD-W4TP. */
  credentialId: string;
  institutionId: ObjectId;
  issuerId: ObjectId;
  /** The institution's and issuer's names when it was issued, as checks show them. */
  institutionName: string;
  issuerName: string;
  userId: ObjectId;
  /** Defaults to `"certificate"` when omitted on legacy rows. */
  kind?: CollegeRecordKind;
  title: string;
  description: string;
  /** YYYY-MM-DD. */
  issuedOn: string;
  period?: string | null;
  eventOrCourse?: string | null;
  marks?: CertificateMarks | null;
  /** Feedback shared with the student; never exposed publicly. */
  feedback?: string | null;
  /** Private internal reviewer notes; visible only to the issuing institution's verified reps, never to the student. */
  internalNotes?: string | null;
  /** A photo of it, uploaded with POST /social/media and held by the certificate. */
  file: PostPhoto | null;
  /** Optional private PDF stored in the private files bucket, served only after an access check. */
  pdf?: PassportAttachment | null;
  /** On their public profile. */
  shown: boolean;
  status: "valid" | "revoked";
  issuedBy: ObjectId;
  revokedBy: ObjectId | null;
  revokedAt: Date | null;
  revokeReason: string | null;
  version?: number;
  versions?: CertificateVersionDoc[];
  deliveryStatus?: "delivered";
  notifiedAt?: Date | null;
  /** Optional deterministic deduplication key (per institution) to prevent duplicates on retry. */
  dedupKey?: string | null;
}

export type PassportSection = "education" | "career" | "skills" | "achievements" | "projects" | "portfolio";

export interface PassportAttachment {
  key: string;
  name: string;
  contentType: "application/pdf" | "image/jpeg" | "image/png";
  bytes: number;
}

/**
 * A private-by-default Student Passport entry authored by the student. Always marked `self_added`; never overwritten
 * or removed when the student changes colleges or employers.
 */
export interface PassportEntryDoc extends Stamped {
  _id: ObjectId;
  userId: ObjectId;
  section: PassportSection;
  title: string;
  organization: string | null;
  subtitle: string | null;
  description: string;
  /** YYYY-MM-DD, or null for undated entries such as skills. */
  startDate: string | null;
  /** YYYY-MM-DD, or null when ongoing or single-date. */
  endDate: string | null;
  ongoing: boolean;
  url: string | null;
  tags: string[];
  attachment: PassportAttachment | null;
  verification: "self_added";
  /** Only visible on the public passport view when passport settings also allow selected items. */
  shown: boolean;
}

/** One student's Passport privacy settings. Defaults to `private` when no row exists. */
export interface PassportSettingsDoc extends Stamped {
  _id: ObjectId;
  userId: ObjectId;
  visibility: "private" | "selected";
}

/** Private PDF or image uploaded for a Passport entry or college record, stored in the private files bucket. */
export interface PassportFileDoc {
  _id: ObjectId;
  userId: ObjectId;
  institutionId: ObjectId | null;
  ownerId: ObjectId | null;
  ownerKind: "passport_entry" | "certificate" | null;
  key: string;
  name: string;
  contentType: "application/pdf" | "image/jpeg" | "image/png";
  bytes: number;
  createdAt: Date;
}

/**
 * A student's temporary QR / link share of selected Academic Passport entries and verified records.
 * Only the SHA-256 hash of the random URL-safe token is stored; the raw token is returned once on creation.
 */
export interface PassportShareDoc extends Stamped {
  _id: ObjectId;
  userId: ObjectId;
  tokenHash: string;
  label: string | null;
  entryIds: ObjectId[];
  recordIds: ObjectId[];
  startsAt: Date;
  endsAt: Date;
  allowDownload: boolean;
  revokedAt: Date | null;
  revokeReason: string | null;
  viewCount: number;
  lastViewedAt: Date | null;
}

export type PassportShareAccessAction = "view" | "view_file" | "download_file" | "denied_download";

/** Access log row recorded whenever a temporary passport share or its files are opened or download is denied. */
export interface PassportShareAccessDoc {
  _id: ObjectId;
  shareId: ObjectId;
  ownerId: ObjectId;
  action: PassportShareAccessAction;
  itemType: "share" | "entry" | "record";
  itemId: ObjectId | null;
  viewerUserId: ObjectId | null;
  viewerName: string | null;
  ip: string | null;
  userAgent: string | null;
  at: Date;
}

export type ReportReason = "spam" | "fake" | "abuse" | "undelivered" | "other";

export interface ReportDoc {
  _id?: ObjectId;
  target: { type: "post"; id: ObjectId };
  userId: ObjectId;
  reason: ReportReason;
  status: "open" | "closed";
  createdAt: Date;
  /** Set when the Ruxstar team decides the post: kept up, or removed. */
  outcome?: "kept" | "removed";
  closedBy?: ObjectId;
  closedAt?: Date;
}

/** One person following another. Open: no request or approval. */
export interface FollowDoc {
  _id?: ObjectId;
  followerId: ObjectId;
  followeeId: ObjectId;
  createdAt: Date;
}

/** The two people stop seeing each other, and neither can follow, comment on or message the other. */
export interface BlockDoc {
  _id?: ObjectId;
  blockerId: ObjectId;
  blockedId: ObjectId;
  createdAt: Date;
}

export type UserReportReason = "spam" | "fake" | "abuse" | "scam" | "other";

/** A report about a person, one open report per reporter and person. Closed when the Ruxstar team decides. */
export interface UserReportDoc {
  _id?: ObjectId;
  userId: ObjectId;
  reporterId: ObjectId;
  reason: UserReportReason;
  note: string | null;
  status: "open" | "closed";
  createdAt: Date;
  outcome?: "dismissed" | "held";
  closedBy?: ObjectId;
  closedAt?: Date;
}

/** A 1:1 chat or a private group. Communities come later. */
export interface ConversationDoc extends Stamped {
  _id: ObjectId;
  kind: "dm" | "group";
  /** 1:1 chats only: both user ids, smaller first, joined by ":". Unique, so two people share one chat. */
  pairKey?: string;
  /** Groups only. */
  title: string | null;
  createdBy: ObjectId;
  /** Everyone in it, including people still deciding on an invite. At most 50. */
  memberIds: ObjectId[];
  /** Groups only. Never empty while anyone is left. */
  adminIds: ObjectId[];
  last: { messageId: ObjectId; senderId: ObjectId; kind: ChatMessageKind; text: string; at: Date } | null;
  /** When the name, people or admins last changed, so an open chat knows to fetch them again. */
  changedAt: Date;
  /** When anything an open chat shows last changed: typing, a reaction, Seen, an unsend. Wakes waiting /updates calls. */
  pulseAt?: Date;
}

/**
 * One person's side of a chat. `request` is a chat or group invite from someone they don't follow; it sits in
 * Requests until accepted. `declined` is a 1:1 request they turned down: hidden from them, and the sender can't send more.
 */
export interface ChatMemberDoc {
  _id?: ObjectId;
  conversationId: ObjectId;
  userId: ObjectId;
  kind: "dm" | "group";
  /** 1:1 chats only: the other person, so chats with blocked people can be left out. */
  peerId: ObjectId | null;
  state: "active" | "request" | "declined";
  addedBy: ObjectId;
  /** Groups show messages from here on. */
  joinedAt: Date;
  /** The latest message's time, for sorting the chat list. Null until the first message. */
  lastAt: Date | null;
  unread: number;
  /** When they last read the chat. In 1:1 chats this is the other person's "Seen". */
  readAt: Date | null;
  /** Muted chats don't count toward the unread badge. */
  muted: boolean;
  /** When they last sent something. Until the other person accepts a 1:1 request, the sender gets one message. */
  sentAt: Date | null;
  /** Shown as typing… to the others until then. Refreshed every few seconds while they type. */
  typingUntil?: Date | null;
}

export type ChatMessageKind = "text" | "post" | "photo" | "voice" | "event" | "quote";

/** One per person: reacting again swaps it. */
export interface ChatReaction {
  userId: ObjectId;
  emoji: string;
  at: Date;
}

/** Kept until the sender unsends it or deletes their account. */
export interface ChatMessageDoc {
  _id: ObjectId;
  conversationId: ObjectId;
  senderId: ObjectId;
  /** `event` is a line the group shows, like "Asha added Ravi", written when it happened. */
  kind: ChatMessageKind;
  text: string;
  /** A shared post. */
  postId: ObjectId | null;
  /** In the private chat bucket; only the API reads it. */
  photo: { key: string; width: number; height: number } | null;
  /** An AAC voice message in MP4, in the private chat bucket. `levels` are 0-100 loudness bars for its waveform. */
  voice?: { key: string; durationMs: number; levels: number[] } | null;
  /** The message this one answers. */
  replyToId?: ObjectId | null;
  /** A freelancer's custom offer, in `gig_quotes`. */
  quoteId?: ObjectId | null;
  reactions?: ChatReaction[];
  /** When its reactions or its offer last changed, so open chats pick that up. */
  touchedAt?: Date;
  status: "live" | "unsent";
  createdAt: Date;
  unsentAt: Date | null;
}

export type NotificationType =
  | "user.followed"
  | "post.like"
  | "post.comment"
  | "post.removed"
  | "post.mention"
  | "report.resolved"
  | "kyc.approved"
  | "kyc.rejected"
  | "business.suspended"
  | "business.restored"
  | "business.updated"
  | "order.placed"
  | "order.design"
  | "order.updated"
  | "payout.updated"
  | "team.invited"
  | "team.joined"
  | "team.ended"
  | "review.posted"
  | "review.replied"
  | "review.removed"
  | "delivery.offer"
  | "delivery.updated"
  | "support.replied"
  | "support.resolved"
  | "console.late"
  | "kyc.reopened"
  | "event.ticket"
  | "event.updated"
  | "coaching.enrolled"
  | "coaching.updated"
  | "turf.booked"
  | "turf.updated"
  | "stays.reserved"
  | "stays.updated"
  | "shop.ordered"
  | "shop.updated"
  | "invoice.issued"
  | "gigs.ordered"
  | "gigs.updated"
  | "appointment.booked"
  | "appointment.updated"
  | "hall.booked"
  | "hall.updated"
  | "hall.visit"
  | "institution.verified"
  | "institution.rejected"
  | "institution.rep_verified"
  | "institution.rep_rejected"
  | "institution.student_request"
  | "institution.student_approved"
  | "institution.student_rejected"
  | "institution.student_correction_requested"
  | "institution.student_graduated"
  | "institution.course_end_extended"
  | "institution.link_expired"
  | "institution.suspended"
  | "institution.restored"
  | "institution.rep_revoked"
  | "institution.paid_out"
  | "institution.ambassador_applied"
  | "institution.ambassador_approved"
  | "institution.ambassador_rejected"
  | "institution.ambassador_removed"
  | "institution.welcome_kit_ready"
  | "institution.welcome_kit_changes"
  | "institution.certificate_issued"
  | "institution.certificate_corrected"
  | "institution.certificate_revoked"
  | "gym.joined"
  | "gym.reminder"
  | "gym.updated"
  | "grocery.ordered"
  | "grocery.updated"
  | "community.announcement"
  | "community.club_proposal"
  | "community.club_approved"
  | "community.club_rejected"
  | "community.club_head";

export interface NotificationDoc {
  _id: ObjectId;
  userId: ObjectId;
  type: NotificationType;
  /** Who did it; for KYC decisions, the reviewer. */
  actorId: ObjectId;
  title: string;
  body: string;
  /**
   * `verification` opens the KYC screen (its id is the track); `business` opens a business in the vendor portal;
   * `order` opens a customer's print order and `shop_order` the same order in the vendor portal; `profile` opens a person (its id is theirs);
   * `payments` opens the vendor's Payments (its id is the payout); `work` opens the Work area (its id is the place on the team);
   * `team` opens a business's Team in the vendor portal (its id is the business); `reviews` a business's reviews there, and
   * `work_reviews` the same reviews in the Work area (its id is the place on the team). `delivery_job` opens a job in the
   * delivery app. `support` opens one of your help tickets. `event` opens an event's page, `event_order` a customer's tickets
   * for one (its id is the ticket order), and `vendor_event` an event in the vendor portal. `coaching_course` opens a course's
   * page, `coaching_order` a customer's enrolment or demo class, `vendor_course` a course in the vendor portal, and
   * `coaching_batch` a batch's classes for its owner or coaches. `turf_ground` opens a ground's page, `turf_order` a customer's
   * booking, and `vendor_ground` a ground's board for its owner or team. `stay_property` opens a PG or hostel's page,
   * `stay_order` a customer's reservation, and `vendor_property` a property's bed board for its owner or team. `store` opens a
   * local shop's page, `store_product` one of its products, `store_order` a customer's order, and `vendor_store_order` the same
   * order at the shop's desk. `gig` opens a gig's page, `gig_order` a customer's freelance order, `vendor_gig_order` the same
   * order for the freelancer, `freelance` the freelancer's own Freelancing home (its id is the business),
   * `freelance_payments` Payments in Freelancing for someone whose only businesses are freelancer ones (its id is the payout),
   * and `chat` a chat (a custom offer in it). `salon` and `clinic` open a salon's or clinic's page, `salon_order` and
   * `clinic_order` a customer's appointment there, and `vendor_salon` and `vendor_clinic` the place's day board for its owner or team.
   * `halls` opens a function hall venue's page, `hall_order` a customer's hall booking, and `vendor_halls` the venue's calendar
   * for its owner or team. `institution` opens an institution's page, and `institution_requests` its students' join requests
   * for its representatives, `institution_ambassadors` its ambassador applications and `institution_welcome_kit` its welcome
   * kit. `console_institution` opens an institution in the Ruxstar console, and `certificates` the student's own certificates.
   * `gym` opens a gym's page, `gym_order` a customer's membership, and `vendor_gym` the gym's desk for its owner or team.
   * `grocery` opens a grocery store's page, `grocery_product` one of its products, `grocery_order` a customer's order, and
   * `vendor_grocery_order` the same order at the store's desk.
   * `console_ticket` opens a help ticket in the console and `console_case` a review queue (its id is the kind of case).
   * `appeal` starts a help ticket about a post of yours Ruxstar removed.
   * `community` opens a community or club, and `club_proposals` a college community's club proposals (its id is the college community).
   */
  link: {
    screen:
      | "invoice"
      | "post"
      | "verification"
      | "business"
      | "order"
      | "shop_order"
      | "profile"
      | "payments"
      | "work"
      | "team"
      | "work_order"
      | "reviews"
      | "work_reviews"
      | "delivery_job"
      | "delivery_earnings"
      | "support"
      | "event"
      | "event_order"
      | "vendor_event"
      | "coaching_course"
      | "coaching_order"
      | "vendor_course"
      | "coaching_batch"
      | "turf_ground"
      | "turf_order"
      | "vendor_ground"
      | "stay_property"
      | "stay_order"
      | "vendor_property"
      | "store"
      | "store_product"
      | "store_order"
      | "vendor_store_order"
      | "gig"
      | "gig_order"
      | "vendor_gig_order"
      | "freelance"
      | "freelance_payments"
      | "salon"
      | "salon_order"
      | "vendor_salon"
      | "clinic"
      | "clinic_order"
      | "vendor_clinic"
      | "halls"
      | "hall_order"
      | "vendor_halls"
      | "institution"
      | "institution_requests"
      | "institution_ambassadors"
      | "institution_welcome_kit"
      | "console_institution"
      | "certificates"
      | "gym"
      | "gym_order"
      | "vendor_gym"
      | "grocery"
      | "grocery_product"
      | "grocery_order"
      | "vendor_grocery_order"
      | "community"
      | "club_proposals"
      | "console_ticket"
      | "console_case"
      | "appeal";
    id: string;
  };
  readAt: Date | null;
  createdAt: Date;
}

export interface SessionDoc extends Stamped {
  _id: ObjectId;
  userId: ObjectId;
  client: "web" | "app" | "delivery";
  deviceId?: string | null;
  /** A readable device name, for example "Chrome on Windows". */
  label?: string;
  refreshTokenHash?: string;
  /** The hash before the last rotation. Seeing it again means the token was stolen. */
  prevRefreshTokenHash?: string | null;
  rotatedAt?: Date | null;
  pushToken?: string | null;
  /** The rider app on this phone draws new offers itself, over the whole screen. */
  fullScreenOffers?: boolean;
  appVersion?: string | null;
  lastSeenAt?: Date;
  expiresAt: Date;
  revokedAt: Date | null;
}

/** `email` codes go to the user's email; their target is `<userId>:<email>`. */
export type OtpPurpose = "signup" | "reset" | "login" | "email";

export interface OtpDoc {
  _id: ObjectId;
  target: string;
  purpose: OtpPurpose;
  codeHash: string;
  attempts: number;
  resends: number;
  lastSentAt: Date;
  lockedUntil: Date | null;
  /** Set once the code is right; the matching verification token can be used once. */
  verifiedJti: string | null;
  createdAt: Date;
  expiresAt: Date;
}

export interface ModuleSettingsDoc extends Stamped {
  _id: ObjectId;
  module: SwitchableModule;
  live: boolean;
  signupsOpen: boolean;
  commissionBps: number;
  /** Paise the customer pays Ruxstar on each order, on top of the vendor's prices. Missing on older documents: 0. */
  platformFee?: number;
  /**
   * In paise: taken from each withdrawal, and the least that can be withdrawn. On the ledger module for vendors, on the
   * delivery module for Ruxstar partners. Missing: the defaults.
   */
  payoutFee?: number;
  minPayout?: number;
  /** Business modules: publishing needs a verified GSTIN. Missing: not needed. */
  gstinRequired?: boolean;
  /** The delivery module only. Missing: the defaults in the delivery module. */
  riderRate?: DeliveryFee;
  shopFeeMax?: { base: number; perKm: number };
  offerMinutes?: number;
  /** The delivery module only: lower-case cities and pincodes Ruxstar partners and couriers deliver in. Missing: the default. */
  areas?: string[];
  /** The delivery module only: shops on Automatic may be sent couriers, paid from Ruxstar's Shiprocket wallet. Missing is no. */
  couriers?: boolean;
  /** The delivery module only: couriers that get no new parcels, by a word in their name, in one city or pincode or (null) everywhere. */
  pausedCouriers?: { courier: string; area: string | null }[];
  /** The events module only. Missing: the defaults in the events module. */
  eventRules?: EventRules;
  /** The coaching module only. Missing: the defaults in the coaching module. */
  coachingRules?: CoachingRules;
  /** The turf module only. Missing: the defaults in the turf module. */
  turfRules?: TurfRules;
  /** The stays module only. Missing: the defaults in the stays module. */
  staysRules?: StaysRules;
  /** The shop module only. Missing: the defaults in the shop module. */
  shopRules?: ShopRules;
  /** The grocery module only. Missing: the defaults in the grocery module. */
  groceryRules?: GroceryRules;
  /** The freelancers module only. Missing: the defaults in the gigs module. */
  gigsRules?: GigsRules;
  /** The salon module only. Missing: the defaults in the appointments module. */
  salonRules?: ApptRules;
  /** The clinic module only. Missing: the defaults in the appointments module. */
  clinicRules?: ApptRules;
  /** The halls module only. Missing: the defaults in the halls module. */
  hallsRules?: HallsRules;
  /** People who can use the module while it's switched off, as Ruxstar staff always can. Missing: nobody else. */
  testers?: ModuleTester[];
  /** The gym module only. Missing: the defaults in the gym module. */
  gymRules?: GymRules;
  deliveryEnabled: boolean;
  permissionCatalog: string[];
  updatedBy: ObjectId | null;
}

export interface ModuleTester {
  userId: ObjectId;
  addedBy: ObjectId;
  addedAt: Date;
}

/** What Ruxstar sets for every event. */
export interface EventRules {
  /** Customers can cancel for a full refund until this many hours before the start, unless the organiser chose no refunds. */
  refundHours: number;
  /** Seats offered to the next person on a waitlist are held for them this long. */
  waitlistHours: number;
  /** Ticket types per event. */
  maxTicketTypes: number;
  /** Questions an organiser can ask each ticket holder. */
  maxQuestions: number;
}

/** What Ruxstar sets for coaching. */
export interface CoachingRules {
  /** The share of classes a student must attend for a certificate, until a course sets its own. */
  certificatePercent: number;
  /** A batch short of its minimum this many hours before its first class is cancelled and refunded. */
  minimumHours: number;
  maxBatchSize: number;
  /** Classes in one batch, extra ones included. */
  maxClasses: number;
  /** Batches running or to come in one course. */
  maxBatches: number;
  /** Paise, the most a demo class can cost. */
  maxDemoFee: number;
  /** Demo students in one class. */
  maxDemoSeats: number;
  /** An online class's link shows this many minutes before it starts. */
  joinMinutes: number;
}

/** What Ruxstar sets for sports grounds. Owners pick each ground's refund hours within the limits. */
export interface TurfRules {
  /** New grounds start with these: a full refund this many hours or more before the slot, `halfPercent` from `refundHalfHours`. */
  refundFullHours: number;
  refundHalfHours: number;
  /** The share refunded in the middle tier. */
  halfPercent: number;
  /** An owner's full-refund hours stay between these. */
  minFullHours: number;
  maxFullHours: number;
  /** A weekly repeat books this many weeks at most, the first included. */
  maxRepeatWeeks: number;
  /** Unpaid slots are held this long for the checkout. */
  holdMinutes: number;
  /** Slot lengths a court can use, in minutes. */
  slotLengths: number[];
  /** Back-to-back slots in one booking. */
  maxSlots: number;
  /** How far ahead the first slot can be, in days. */
  bookAheadDays: number;
  maxGrounds: number;
  maxCourts: number;
  maxAddOns: number;
}

/** What Ruxstar sets for salons, and separately for clinics. Owners pick each place's refund hours within the limits. */
export interface ApptRules {
  /** New places start with these: a full refund this many hours or more before the appointment, `halfPercent` from `refundHalfHours`. */
  refundFullHours: number;
  refundHalfHours: number;
  halfPercent: number;
  /** An owner's full-refund hours stay between these. */
  minFullHours: number;
  maxFullHours: number;
  /** Unpaid appointments hold the staff member's time this long for the checkout. */
  holdMinutes: number;
  /** How far ahead an appointment can be, in days. */
  bookAheadDays: number;
  /** The soonest an appointment can start, in minutes from now. */
  leadMinutes: number;
  /** Services in one appointment, done back to back. */
  maxServicesPerBooking: number;
  /** The longest gap a place can leave after each appointment. */
  maxBufferMinutes: number;
  maxPlaces: number;
  maxServices: number;
  maxStaff: number;
}

/** What Ruxstar sets for function halls. Owners pick each venue's advance, balance due days and refund days within the limits. */
export interface HallsRules {
  /** New venues start with this share of the booking paid online up front, and the limits owners pick theirs between. */
  advancePercent: number;
  minAdvancePercent: number;
  maxAdvancePercent: number;
  /** New venues start with the balance due this many days before the event, and the limits owners pick theirs between. */
  balanceDueDays: number;
  minBalanceDueDays: number;
  maxBalanceDueDays: number;
  /** New venues start with these: a full refund this many days or more before the event, `halfPercent` from `refundHalfDays`. */
  refundFullDays: number;
  refundHalfDays: number;
  halfPercent: number;
  /** An owner's full-refund days stay between these. */
  minFullDays: number;
  maxFullDays: number;
  /** Unpaid bookings hold the hall this long for the checkout of the advance. */
  holdMinutes: number;
  /** How far ahead an event can be, in days. */
  bookAheadDays: number;
  maxVenues: number;
  maxHalls: number;
  maxPackages: number;
  maxAddOns: number;
}

/** What Ruxstar sets for gyms and fitness centres. */
export interface GymRules {
  /** An unpaid membership waits this long for the checkout. */
  holdMinutes: number;
  /** How far ahead a membership can start, in days from today. */
  startAheadDays: number;
  /** A freeze starts at least this many days from today. */
  freezeLeadDays: number;
  /** The most freeze days a gym can give with one plan. */
  maxFreezeDays: number;
  /** The longest a trial can be, in days. */
  maxTrialDays: number;
  /** Members hear this many days before their membership ends, and on the day after it does. */
  reminderDays: number[];
  maxGyms: number;
  maxTrainers: number;
}

/** What Ruxstar sets for PG and hostel stays. Owners can only make the refund rule stricter. */
export interface StaysRules {
  /** A customer cancelling at least this many days before move-in gets everything back, unless the property is stricter. */
  refundDays: number;
  /** The most days a property's stricter rule can ask for. */
  maxRefundDays: number;
  /** After the owner marks "Moved in", the tenant can object for this long; the owner's money waits until then. */
  objectionHours: number;
  /** PG: months paid up front with a reservation, the first included. */
  maxMonths: number;
  /** Hostel: nights in one reservation. */
  maxNights: number;
  /** Unpaid reservations hold their beds this long for the checkout. */
  holdMinutes: number;
  /** How far ahead move-in can be, in days. */
  bookAheadDays: number;
  maxProperties: number;
  maxRooms: number;
  /** Beds in one room. */
  maxBeds: number;
}

/** What Ruxstar sets for local shops. */
export interface ShopRules {
  /** Shops that take returns take them for this many days after delivery. */
  returnDays: number;
  /** Option dimensions on one product, such as size and colour. */
  maxOptions: number;
  /** The shop's money is released this long after delivery, or when the return window ends if that is later. */
  releaseHours: number;
  /** An unpaid order's checkout link works this long. Stock is only taken when it's paid. */
  holdMinutes: number;
  /** A paid order the shop hasn't accepted in this long is cancelled and refunded. */
  acceptHours: number;
  maxProducts: number;
  /** Variants (option combinations) on one product. */
  maxVariants: number;
  /** Values of one option. */
  maxValues: number;
  /** Lines in one order. */
  maxLines: number;
  /** Of one variant in one order. */
  maxQuantity: number;
}

/** What Ruxstar sets for grocery stores: the shop rules without options, and delivery slots. */
export interface GroceryRules {
  /** Non-perishable items can be returned for this many days after delivery, at stores that take returns. */
  returnDays: number;
  releaseHours: number;
  holdMinutes: number;
  acceptHours: number;
  maxProducts: number;
  /** Pack sizes of one product, such as 500 g and 1 kg. */
  maxPacks: number;
  maxLines: number;
  maxQuantity: number;
  /** Customers pick a slot on today or one of the next days, this many in all. */
  slotDays: number;
  /** Weekly slots one store can set. */
  maxSlots: number;
}

/** One kind of freelance work. Keys never change once made; hidden ones take no new gigs. */
export interface GigCategory {
  key: string;
  label: string;
  hidden: boolean;
}

/** What Ruxstar sets for freelancers. Prices are paise. */
export interface GigsRules {
  /** A delivered order the customer doesn't answer is completed this many days later. */
  autoCompleteDays: number;
  /** A paid order the freelancer hasn't accepted in this long is cancelled and fully refunded. */
  acceptHours: number;
  /** A custom offer in a chat can be paid for this many days. */
  quoteDays: number;
  /** The most one delivery, or a customer's files with an order, can add up to. Never above 25. */
  deliveryMaxMb: number;
  /** Delivered files are deleted this many days after the order ends; the order and messages stay. */
  fileDays: number;
  maxGigs: number;
  maxPackages: number;
  minPrice: number;
  maxPrice: number;
  minDays: number;
  maxDays: number;
  maxRevisions: number;
  /** Photos and links on a profile's portfolio, together. */
  maxPortfolio: number;
  maxGigPhotos: number;
  /** Questions on one gig. */
  maxQuestions: number;
  /** Files on one order's brief or one delivery. */
  maxFiles: number;
  /** Links in one delivery. */
  maxLinks: number;
  /** Characters in one answer to a gig's question. */
  maxAnswer: number;
  /** Extensions that can be uploaded, each one the gigs module knows how to serve. */
  fileTypes: string[];
  categories: GigCategory[];
}

/** A file a customer uploaded to print. Unused ones are deleted a day later, on the uploader's next upload. */
export interface BookText {
  text: string;
  align: "left" | "center" | "right";
  /** From the top of the page, 0 to 1. */
  top: number;
  /** Points. */
  size: number;
}
export interface BookDesign {
  cover: {
    source: "page" | "artwork" | "template";
    page?: number;
    artworkId?: string;
    colour: "bw" | "color";
    college?: BookText;
    title?: BookText;
  };
  /** False takes the page used as the cover out of the book. */
  keepCoverPage: boolean;
  /** What the first inside sheet is: the PDF's own first page, or the cover design added before it or in its place. */
  first: { use: "pdf" | "insert" | "replace"; colour: "bw" | "color" };
  spine?: { text: string; direction: "down" | "up" };
  binding: string;
  doubleSided: boolean;
}
export interface PrintDesignDoc {
  mode: "bw" | "color" | "smart";
  pageRange: string | null;
  /** In the customer's own page numbers. */
  colourPages: string;
  book: BookDesign | null;
  made: ObjectId[];
  at: Date;
}
export interface BookCoverDoc {
  colour: "bw" | "color";
  binding: string;
  doubleSided: boolean;
  first: BookDesign["first"]["use"];
  spine: { text: string; direction: "down" | "up"; widthMm: number } | null;
}

export interface PrintFileDoc {
  _id: ObjectId;
  userId: ObjectId;
  key: string;
  /** As the customer named it, for the shop. */
  name: string;
  contentType: "application/pdf" | "image/jpeg" | "image/png";
  bytes: number;
  /** PDF pages; 1 for a photo. */
  pages: number;
  /** A password-protected PDF: its pages can't be taken apart, so all of them print. */
  locked?: boolean;
  /** The customer's page design (SCRUM-232). `made` are the print-ready files of a book, ordered instead of this one. */
  design?: PrintDesignDoc;
  /** Pages of this file to print in colour, the rest in black and white; "" for none. Missing: the order's colour. */
  colourPages?: string;
  /** Made by Ruxstar for a book: the outer cover, with its spine. */
  cover?: BookCoverDoc;
  /** Made by Ruxstar from the customer's file, whose pages are in the confirmed order. */
  madeFrom?: ObjectId;
  orderId: ObjectId | null;
  createdAt: Date;
}

export type PodOrderStatus =
  | "awaiting_payment"
  | "placed"
  | "accepted"
  | "printing"
  | "ready"
  | "out_for_delivery"
  | "delivered"
  | "rejected"
  | "cancelled"
  | "refunded";

/** Money sent back to the customer. Partial ones come out of the shop's share; a full one undoes the whole order. */
/** A payment set up at Cashfree. */
export interface PaymentDoc {
  gatewayOrderId: string;
  sessionId: string;
  paymentId: string | null;
  paidAt: Date | null;
  /** Since when the bank has been deciding on the last attempt; none or null when nothing is waiting. */
  pendingAt?: Date | null;
  /** How it was paid, as Cashfree names it (upi, credit_card...), once paid. */
  method?: string | null;
}

/** A webhook for a payment no order here has, kept for staff. One per payment and kind of event. */
export interface PaymentEventDoc {
  _id: string;
  gatewayOrderId: string;
  type: string;
  /** Paise, when the event says. */
  amount: number | null;
  count: number;
  firstAt: Date;
  lastAt: Date;
}

/** How a refund is going at Cashfree. A refund with `failedAt` was turned down and waits for staff to send it again. */
export interface RefundTries {
  /** The latest attempt's ID at Cashfree, once it isn't the refund's own. */
  id?: string | null;
  /** Times it was sent. */
  count?: number;
  at?: Date | null;
  /** What went wrong last. */
  error?: string | null;
  failedAt?: Date | null;
}

export interface PodRefundDoc {
  refundId: string;
  amount: number;
  kind: "full" | "partial";
  reason: string | null;
  by: "customer" | "vendor" | "staff" | "system";
  status: "pending" | "done";
  tries?: RefundTries;
  at: Date;
}

export type PodProblemKind = "not_received" | "wrong_item" | "poor_quality" | "damaged" | "other";

export interface PodProblemDoc {
  kind: PodProblemKind;
  note: string;
  /** Re-encoded JPEGs in the print files bucket, under `problems/<orderId>/`. */
  photos: { id: ObjectId; key: string; bytes: number }[];
  status: "open" | "resolved";
  reportedAt: Date;
  resolution: { outcome: "refunded" | "partial" | "dismissed"; amount: number; note: string; by: ObjectId; at: Date } | null;
}

/**
 * `wanted` waits for the shop's picture, `sent` for the customer, `changes` for a new picture. Not answered after three daily
 * reminders and one more day, the order is cancelled (`expired`) and Ruxstar keeps the payment, as agreed at checkout.
 */
export interface DesignCheckDoc {
  state: "wanted" | "sent" | "changes" | "approved" | "expired";
  /** Every picture sent, the latest last. */
  pictures: { id: ObjectId; key: string; at: Date }[];
  /** What the customer asked to change last. */
  changes: string | null;
  sentAt: Date | null;
  /** While `sent`: when the next reminder, or the cancelling, is due. */
  nextAt: Date | null;
  reminded: number;
  answeredAt: Date | null;
}

export interface PodOrderDoc extends Stamped, OrderSending {
  _id: ObjectId;
  /** Readable, for example 1042. */
  orderNo: number;
  customerId: ObjectId;
  shopId: ObjectId;
  vendorId: ObjectId;
  shopName: string;
  product: PodProduct;
  productLabel: string;
  pricing: "per_unit" | "per_page";
  /** Option name to the value picked, for example size: "XL". */
  options: Record<string, string>;
  /** Documents only. */
  colour: "bw" | "color" | null;
  /** Units, or copies of the files for documents. */
  quantity: number;
  files: { id: ObjectId; key: string; name: string; contentType: PrintFileDoc["contentType"]; bytes: number; pages: number; pageRange?: string; colourPages?: string; cover?: BookCoverDoc }[];
  /** When the sweep deleted the files, once nobody could open them any more. */
  filesPurgedAt?: Date;
  /** Paise. `units` is pieces, or pages times copies for documents. */
  price: {
    units: number;
    unitPrice: number;
    extrasPerUnit: number;
    /** The chosen options `extrasPerUnit` adds up. Missing on orders before 29 Dec 2026. */
    extras?: { option: string; value: string; price: number }[];
    /** Documents with both kinds of page, or a book cover: what `items` adds up, before the extras. */
    parts?: { what: "bw" | "color" | "cover"; units: number; unitPrice: number }[];
    items: number;
    platformFee: number;
    /** Taken off `items` by the coupon. Missing on older orders: 0. */
    discount?: number;
    coupon?: { id: ObjectId; code: string; fundedBy: CouponDoc["fundedBy"] } | null;
    /** The shop's delivery fee; part of its share, with no commission on it. Missing on older orders: 0. */
    delivery?: number;
    /** From the shop to the customer, rounded up, when both are on the map. */
    deliveryKm?: number | null;
    /** `items` less the discount, plus delivery and the platform fee. */
    total: number;
    commissionBps: number;
    /** On `items`, or on `items` less the discount when the vendor pays for the coupon. */
    commission: number;
  };
  /** `point` from a pin or from looking the address up. `landmark` is a gate or block. Older orders may have no point. */
  address: { name: string; phone: string; line: string; landmark?: string | null; city: string; pincode: string; point?: { lat: number; lng: number } | null };
  /** Missing on delivered-to-the-door orders. On a pickup, `address` is who collects it and where the shop is. */
  method?: "pickup";
  /** Who is taking it to the customer, when not the shop itself (decision 57). Kept after a job is cancelled, until the next one. */
  delivery?: OrderDelivery | null;
  courier?: OrderCourier | null;
  handler?: OrderHandler | null;
  note: string | null;
  status: PodOrderStatus;
  timeline: { status: PodOrderStatus; at: Date; by: "customer" | "vendor" | "system" | "staff" }[];
  payment: PaymentDoc;
  /** Before 13 Nov 2026 an order held at most one full refund here; `refunds` replaced it. Read through `refundsOf`. */
  refund?: { refundId: string; amount: number; status: "pending" | "done"; tries?: RefundTries; at: Date } | null;
  refunds?: PodRefundDoc[];
  /** Why the shop turned it down, or why Ruxstar cancelled it. */
  reason: string | null;
  /** The product's "ready in" days when it was ordered. Missing on older orders. */
  turnaroundDays?: number;
  /** Cancelled with a full refund if the shop hasn't accepted by then. */
  acceptBy?: Date | null;
  acceptedAt?: Date | null;
  /** Accepted plus the ready-in days. Seven days after it, an order not marked delivered counts as delivered. */
  readyBy?: Date | null;
  /**
   * The shop needed longer. Everyone sees `to`, and the week after which the order counts as delivered runs from it; `readyBy` stays
   * what was promised, so the customer can still report the order late from then on.
   */
  readyMoved?: { to: Date; reason: string; at: Date } | null;
  /** The courier company the customer picked and paid for at checkout; `charge` is then `price.delivery`. */
  pickedCourier?: { id: number; name: string; charge: number; due: string | null };
  deliveredAt?: Date | null;
  /** The shop's share becomes available then, unless a problem is open. */
  releaseAt?: Date | null;
  releasedAt?: Date | null;
  /** Ruxstar released the share before its hold was over. */
  earlyRelease?: { by: ObjectId; reason: string; at: Date } | null;
  /** The customer asked to see the design before it is printed. Missing: print without asking. */
  designCheck?: DesignCheckDoc;
  problem?: PodProblemDoc | null;
  /** When the problem was reported; top level so the console can page by it. */
  problemAt?: Date | null;
  /** The GST documents issued for it, oldest first. Missing before 15 Nov 2026. */
  invoices?: InvoiceRefDoc[];
}

export type DeliveryJobStatus = "offered" | "accepted" | "picked_up" | "delivered" | "cancelled";

/** A courier company the Ruxstar team booked for an order, entered by hand. The order is then out for delivery with no rider's trip. */
export interface OrderCourier {
  name: string;
  /** The tracking (AWB) number. */
  reference: string;
  url: string | null;
  at: Date;
  /** Null when Ruxstar's automatic delivery booked it. */
  by: ObjectId | null;
}

export type AutoTurn = "team" | "partner" | "courier";

/** A ready order at a shop on Automatic. `stuck`: nobody could take it. `off`: someone took it over by hand. */
export interface OrderAuto {
  state: "running" | "stuck" | "off";
  tried: AutoTurn[];
  /** Why the last one couldn't. */
  why: string | null;
  at: Date;
}

/** A parcel at Shiprocket. The charge of `options[at]` is held out of the shop's share while `booking`, and taken once `booked`. */
export interface OrderShipment {
  /** Our order id there, the same on every retry. */
  key: string;
  state: "booking" | "booked" | "returning" | "returned" | "delivered" | "cancelled" | "failed";
  /** Couriers best first, and the one being used. */
  options: { id: number; name: string; charge: number; returnCharge: number; hours: number | null; score: number }[];
  at: number;
  orderId: number | null;
  shipmentId: number | null;
  awb: string | null;
  labelUrl: string | null;
  status: number | null;
  statusLabel: string | null;
  /** How the courier was chosen: every offer it was ranked against, and by which weights. */
  ranking?: {
    version: number;
    by: "auto" | "staff";
    offers: { id: number; name: string; charge: number; hours: number | null; pickup: number | null; onTime: number | null; returns: number | null; rating: number | null; score: number }[];
  };
  /** The courier's own arrival date, YYYY-MM-DD. */
  due?: string | null;
  /** The last failed delivery attempt everyone was told about. */
  failed?: { attempt: number; reason: string | null } | null;
  /** What the Ruxstar team told the courier after that attempt, once for each. */
  answer?: { attempt: number; do: "retry" | "return"; date: string | null; at: Date } | null;
  /** How the courier shows it was handed over. Null: delivered without any. */
  proof?: { how: "photo" | "code"; url: string | null } | null;
  /** One worker at a time. */
  lease: Date | null;
  checkedAt: Date | null;
  createdAt: Date;
}

/** What one courier booking cost: taken from the shop, and charged by Shiprocket in the end. For the staff's report only; it moves no money. */
export interface CourierChargeDoc {
  /** The shipment's key. */
  _id: string;
  kind: "print" | "shop" | "grocery";
  orderId: ObjectId;
  orderNo: number;
  business: string;
  courier: string;
  awb: string;
  shipmentId: number;
  /** Paise. */
  taken: number;
  charged: number | null;
  /** `charged` less `taken`; null until Shiprocket says. */
  gap: number | null;
  /** Delivered, and the courier has shown no photo or code for it yet. */
  noProof?: boolean;
  checkedAt: Date;
  createdAt: Date;
}

export interface CourierClaim {
  id: ObjectId;
  kind: "lost" | "damaged";
  courier: string;
  reference: string;
  note: string;
  status: "open" | "paid" | "refused";
  at: Date;
  by: string;
  /** Paise the courier paid Ruxstar, once `paid`. */
  amount: number | null;
  closed: { at: Date; by: string; note: string } | null;
}

/** Automatic delivery's part of an order. */
export interface OrderSending {
  /** Grams, and centimetres, from the shop when it packed it. */
  parcel?: { grams: number; length: number; breadth: number; height: number } | null;
  auto?: OrderAuto | null;
  shipment?: OrderShipment | null;
  /** Paise the courier cost so far, out of the shop's share. */
  courierCost?: number;
  /** The customer's rating of the delivery itself, apart from reviews. */
  deliveryRating?: { stars: number; text: string | null; at: Date } | null;
  /** What Ruxstar asked courier companies to pay for, apart from the customer's own case. A record only; it moves no money. */
  courierClaims?: CourierClaim[];
}

/** Who on the Ruxstar team is looking after an order's delivery. */
export interface OrderHandler {
  id: ObjectId;
  name: string;
  at: Date;
}

export interface OrderDelivery {
  jobId: ObjectId;
  carrier: "team" | "partner";
  status: DeliveryJobStatus;
  rider: { id: ObjectId; name: string; phone: string; avatar: string | null; vehicle: { type: VehicleType; number: string } } | null;
  /** Paise to a Ruxstar partner, out of the shop's share; 0 for the shop's own team. */
  pay: number;
  /** Set once the partner's pay moved to them, at delivery: pending until `releaseAt`. */
  paidAt: Date | null;
  /**
   * 48 hours after delivery the pay becomes withdrawable, unless a "not received" problem is open. Missing on deliveries
   * before 14 Nov 2026, whose pay was withdrawable at once.
   */
  releaseAt?: Date | null;
  releasedAt?: Date | null;
  /** Shown to the customer only, who gives it to the rider at the door. */
  dropCode: string;
  offerUntil: Date | null;
}

/**
 * One trip from a shop to a customer (decision 57). A team job is offered to one member with "Deliver orders"; a partner job to every
 * online Ruxstar partner in the shop's city, and the first to accept gets it. Cancelled ones stay for the history.
 */
export interface DeliveryJobDoc extends Stamped {
  _id: ObjectId;
  /** A local shop's order in `shop_orders`; missing for print orders. */
  orderType?: "shop_order";
  orderId: ObjectId;
  orderNo: number;
  shopId: ObjectId;
  vendorId: ObjectId;
  carrier: "team" | "partner";
  /** Lower case, for partner offers. */
  city: string;
  /** The team member it was offered to, or the partner who accepted it. */
  riderId: ObjectId | null;
  /** The team place, for team jobs. */
  placeId: ObjectId | null;
  status: DeliveryJobStatus;
  /** A partner offer nobody accepts by then is cancelled and the shop told. */
  offerUntil: Date | null;
  pickup: { name: string; phone: string; line: string; city: string; point: { lat: number; lng: number } | null };
  drop: { name: string; phone: string; line: string; landmark?: string | null; city: string; pincode: string; point: { lat: number; lng: number } | null };
  item: string;
  /** Pieces to carry: a print order's quantity, or every unit across a shop order's lines. Missing on jobs from before 15 Nov 2026. */
  itemCount?: number;
  distanceKm: number | null;
  pay: number;
  /** The customer reads it out at the door. */
  dropCode: string;
  proof: { key: string; bytes: number; at: Date } | null;
  /** The nearest free riders when a partner offer was made. Only they see it until `openAt`, which goes once everyone has been told. */
  first?: ObjectId[];
  openAt?: Date;
  /** Partners who passed on the offer, so it stops showing to them. */
  passedBy: ObjectId[];
  /** Set while accepted or picked up, so a rider has one trip at a time. */
  busy?: true;
  /** Wrong drop codes tried; after five the rider calls the customer or hands it back. */
  codeTries: number;
  cancel: { by: "rider" | "shop" | "system" | "staff"; reason: string; at: Date } | null;
  timeline: { status: DeliveryJobStatus; at: Date }[];
}

/** The road between two stops of a delivery, for the rider's map, kept so the router isn't asked on every location update. */
export interface DeliveryRouteDoc {
  /** `<jobId>:shop-drop`, or `<jobId>:here-<shop|drop>:<cell>` for the way from the rider's ~150 m grid cell. */
  _id: string;
  jobId: ObjectId;
  /** [lat, lng] pairs. */
  polyline: [number, number][];
  distanceM: number;
  durationS: number;
  provider: "google" | "osrm" | "straight";
  createdAt: Date;
  /** Deleted by a TTL index: road routes after a day, straight-line stand-ins sooner so the router is tried again. */
  expiresAt: Date;
}

/** Someone who asked to be told when Ruxstar partners start delivering where they are. `_id` is the user. Removed once they are told. */
export interface DeliveryWaitDoc {
  _id: ObjectId;
  city: string;
  pincode: string;
  at: Date;
}

/** A delivery partner's working state; one per partner, made the first time they go online. */
export interface RiderStateDoc {
  _id: ObjectId;
  online: boolean;
  /** Lower case. */
  city: string | null;
  point: { lat: number; lng: number } | null;
  /** Where `city` was last looked up, so it is looked up again only once the rider is well away from there. */
  cityPoint?: { lat: number; lng: number } | null;
  updatedAt: Date;
}

/**
 * One side of a money movement. Every `txnId`'s entries sum to zero. Accounts are `gateway` (money held at
 * Cashfree), `ruxstar` (commission and fees), `vendor:<userId>`, `rider:<userId>` and `institution:<institutionId>`.
 * `pending` becomes `withdrawable` 48 hours after delivery. An institution's account also takes the organiser's share of
 * tickets for its communities' events, with the same payment, release and refund lines a vendor's would.
 */
export interface LedgerEntryDoc {
  _id?: ObjectId;
  txnId: string;
  /**
   * `payout` takes a withdrawal out of the vendor's available balance; `payout_return` puts a failed one back. `rider_pay` moves a
   * Ruxstar partner's pay out of the shop's pending share at delivery. `courier` moves what a courier cost Ruxstar's wallet out of the
   * shop's pending share, and back when the booking is cancelled. `inst_share` moves an institution's share of Ruxstar's
   * commission on a student's purchase to the institution's pending balance, `inst_clawback` takes it back after a refund,
   * `forfeit` gives Ruxstar the shop's pending share of an order the customer never answered about.
   * `deposit` takes a hall booking's refundable deposit into the `deposits` account; `deposit_return` gives it back to the customer, less
   * what Ruxstar agreed the venue keeps for damage.
   * `inst_release` makes a closed month's shares withdrawable and `inst_payout` records Ruxstar paying the institution.
   */
  kind: "payment" | "refund" | "release" | "payout" | "payout_return" | "rider_pay" | "rider_release" | "courier" | "forfeit" | "deposit" | "deposit_return" | "inst_share" | "inst_clawback" | "inst_release" | "inst_payout";
  accountId: string;
  bucket: "pending" | "withdrawable";
  signedPaise: number;
  /**
   * On Ruxstar's lines of a release (and of a refund of money already released): the part of `signedPaise` that is
   * commission, with the same sign; the rest is the platform fee. Missing on releases written before it was kept.
   */
  commission?: number;
  source: {
    type:
      | "pod_order"
      | "event_order"
      | "coaching_order"
      | "turf_booking"
      | "stay_reservation"
      | "shop_order"
      | "gig_order"
      | "salon_booking"
      | "clinic_booking"
      | "hall_booking"
      | "gym_membership"
      | "grocery_order"
      | "payout"
      | "institution";
    id: ObjectId;
  };
  at: Date;
}

/** `show`: concerts and live shows; `sports`: matches and tournaments; `meetup`: workshops, talks and meetups. */
export type EventKind = "show" | "sports" | "meetup";

export interface EventTierDoc {
  id: string;
  name: string;
  /** Paise, per person; per team for team entries. 0 is free. */
  price: number;
  /** People, or teams for team entries. */
  capacity: number;
  /** Not sold, not waiting for payment and not held for someone on the waitlist. */
  left: number;
}

/**
 * The community running an event. Its admins and posters manage it. Paid tickets need a college community or one of its
 * clubs, whose institution is verified with a bank account: the organiser's share goes to the institution.
 */
export interface EventCommunity {
  id: ObjectId;
  kind: CommunityKind;
  name: string;
  slug: string;
  institutionId: ObjectId | null;
}

/**
 * One event from an events business or a community. Customers buy tickets once it is live; each person gets their own ticket
 * with a QR code, and a team entry gives every player one. Online events have a link instead of a venue and nothing to scan.
 */
export interface EventDoc extends Stamped {
  _id: ObjectId;
  /** The events business and its owner; null on a community's event. */
  businessId: ObjectId | null;
  vendorId: ObjectId | null;
  /** The organiser's name as shown: the business's, or the community's. */
  businessName: string;
  /** Set on a community's event. Missing on business events, made before communities hosted any. */
  community?: EventCommunity | null;
  /** `members`: only the community's members see it and book. Missing is `public`. */
  visibility?: "public" | "members";
  title: string;
  description: string | null;
  kind: EventKind;
  venue: { name: string; address: string; city: string; point: { lat: number; lng: number } | null } | null;
  /** Shown only to people with a ticket. */
  online: { link: string } | null;
  /** Lower case, for the city filter; null for online events. */
  city: string | null;
  startsAt: Date;
  endsAt: Date;
  /** Team entries: the captain pays once and names between `min` and `max` players. */
  team: { min: number; max: number } | null;
  tiers: EventTierDoc[];
  questions: { id: string; label: string; required: boolean }[];
  /** `standard`: full refund until Ruxstar's refund hours before the start. */
  refunds: "standard" | "none";
  photo: BusinessPhoto | null;
  status: "draft" | "live" | "cancelled";
  publishedAt: Date | null;
  cancellation: { by: "vendor" | "staff"; actorId: ObjectId; reason: string; at: Date } | null;
  /** Missing until the organiser sets the gates up. */
  gate?: EventGateSetup;
}

/**
 * How the gates work. With `exits`, people are scanned out too, a second entry while inside is refused, and coming back
 * after leaving needs `reentry`. Without it, a second scan on the same day lets them back in, as before gates.
 */
export interface EventGateSetup {
  gates: { id: string; name: string }[];
  exits: boolean;
  reentry: boolean;
}

/** Someone asked to hear about new events in a city. One per person and city; deleting it stops the alerts. */
/** Someone waiting for a place: in one full batch, or with no batch, for the course to open one. Removed as they are told, so they hear once. */
export interface CoachingWaitDoc {
  _id: ObjectId;
  courseId: ObjectId;
  batchId: ObjectId | null;
  userId: ObjectId;
  createdAt: Date;
}

export interface EventAlertDoc {
  _id: ObjectId;
  userId: ObjectId;
  /** Lower case, as events are matched, and as the person wrote it. */
  city: string;
  cityName: string;
  createdAt: Date;
}

export type EventStaffPermission = "scan.entry" | "scan.exit" | "counts" | "guests" | "sales" | "refunds" | "staff";

/** Someone the organiser added to one event, and what they may do there. Not the business's team, which works at all its events. */
export interface EventStaffDoc extends Stamped {
  _id: ObjectId;
  eventId: ObjectId;
  userId: ObjectId;
  status: "invited" | "active" | "declined" | "removed" | "left";
  /** Set while invited or active, so a person has one place per event. */
  current?: true;
  permissions: EventStaffPermission[];
  /** The only gate they can scan at; null for any. */
  gateId: string | null;
  /** Their access works between these; null for no limit. */
  from: Date | null;
  until: Date | null;
  addedBy: ObjectId;
  respondedAt: Date | null;
  endedAt: Date | null;
  /** On duty since; null when off. */
  dutySince: Date | null;
  /** The last time their phone asked for this event at the gate. */
  seenAt: Date | null;
}

/** One scan at a gate, let in or not. Kept for the organiser; the ticket itself says who is inside. */
export interface EventScanDoc {
  _id: ObjectId;
  eventId: ObjectId;
  ticketId: ObjectId | null;
  /** The ticket holder's name, when it was a ticket. */
  name: string | null;
  gateId: string | null;
  by: ObjectId;
  kind: "entry" | "reentry" | "exit" | "duplicate" | "refused";
  /** Why it was refused. */
  reason: string | null;
  manual: boolean;
  offline: boolean;
  /** The entry day it counts on, YYYY-MM-DD in India. */
  day: string;
  /** When it happened, and when it reached Ruxstar. */
  at: Date;
  receivedAt: Date;
}

export type EventOrderStatus = "awaiting_payment" | "confirmed" | "cancelled";

/** One checkout: tickets of one or more types for one event. Free orders are confirmed at once. */
export interface EventOrderDoc extends Stamped {
  _id: ObjectId;
  orderNo: number;
  eventId: ObjectId;
  /** Null when a community runs the event. */
  businessId: ObjectId | null;
  vendorId: ObjectId | null;
  /** A community's event: the organiser's share of a paid booking goes to `institution:<institutionId>`. */
  community?: { id: ObjectId; institutionId: ObjectId | null } | null;
  customerId: ObjectId;
  eventTitle: string;
  businessName: string;
  startsAt: Date;
  endsAt: Date;
  lines: { tierId: string; name: string; quantity: number; unitPrice: number }[];
  team: { name: string } | null;
  price: {
    items: number;
    platformFee: number;
    total: number;
    commissionBps: number;
    commission: number;
    /** Missing before event coupons (15 Nov 2026). */
    discount?: number;
    coupon?: { id: ObjectId; code: string; fundedBy: "ruxstar" | "vendor" } | null;
  };
  status: EventOrderStatus;
  timeline: { status: EventOrderStatus; at: Date; by: "customer" | "vendor" | "staff" | "system" }[];
  /** Null on free orders. */
  payment: PaymentDoc | null;
  /** Unpaid orders give their seats back after this. */
  holdUntil: Date | null;
  /** The waitlist offer it was bought from. */
  waitlistId: ObjectId | null;
  refund: { refundId: string; amount: number; reason: string | null; by: "customer" | "vendor" | "staff" | "system"; status: "pending" | "done"; tries?: RefundTries; at: Date } | null;
  reason: string | null;
  /** The organiser's share becomes available when the event ends. */
  releaseAt: Date | null;
  releasedAt: Date | null;
  /** The GST documents issued for it, oldest first. Missing before 15 Nov 2026. */
  invoices?: InvoiceRefDoc[];
}

export type InvoiceKind = "tax_invoice" | "bill_of_supply" | "credit_note";
/** Modules with GST rules. `turf` and `ecommerce` have defaults ready for when they are built. */
export type GstModule = "pod" | "events" | "coaching" | "stays" | "turf" | "ecommerce" | "gigs" | "salon" | "clinic" | "halls" | "gym" | "grocery";

/** A rate for one module, or for one product or kind of business in it. Units priced at or below `lowRate.upTo` use its rate. */
export interface GstRate {
  code: string;
  codeKind: "hsn" | "sac";
  rateBps: number;
  lowRate: { upTo: number; rateBps: number } | null;
}

/** What Ruxstar sets for GST in one module (decision A8). Missing fields use the defaults in the invoices module. */
export interface GstRules extends GstRate {
  enabled: boolean;
  /** `vendor`: the vendor sells and Ruxstar is the e-commerce operator. `ruxstar`: Ruxstar invoices the sale itself. */
  seller: "vendor" | "ruxstar";
  /** A vendor without a GSTIN: they issue a bill of supply, or Ruxstar issues the invoice and pays the tax (section 9(5)). */
  withoutGstin: "bill_of_supply" | "ruxstar";
  pricesIncludeTax: boolean;
  /** Tax the operator collects at source on a registered vendor's sales. */
  tcsBps: number;
  items: (GstRate & { key: string; label: string })[];
}

/** Ruxstar's own details, printed on its invoices and as the operator on vendors'. */
export interface GstSeller {
  legalName: string;
  tradeName: string;
  gstin: string | null;
  address: { line: string; city: string; state: string; pincode: string } | null;
  /** The platform fee's SAC and rate. */
  feeCode: string;
  feeRateBps: number;
}

export interface InvoiceParty {
  name: string;
  legalName: string | null;
  gstin: string | null;
  address: string | null;
  state: string | null;
  /** The two-digit GST state code. */
  stateCode: string | null;
}

export interface InvoiceLineDoc {
  description: string;
  code: string;
  codeKind: "hsn" | "sac";
  quantity: number;
  /** Paise per unit, as charged. */
  unitPrice: number;
  /** Paise off the line by the seller, such as their coupon. */
  discount: number;
  rateBps: number;
  taxable: number;
  cgst: number;
  sgst: number;
  igst: number;
  /** Taxable value plus tax. */
  total: number;
}

/**
 * A GST document, numbered once and never changed afterwards except `credited`. Everything printed on it is copied in when it
 * is issued, so later changes to settings, businesses or names never alter it.
 */
export interface InvoiceDoc extends Stamped {
  _id: ObjectId;
  /** One document per order part, or per refund and invoice: `pod_order:<id>:supply`, `credit:<invoice>:<refund>`. */
  key: string;
  kind: InvoiceKind;
  /** Up to 16 characters, consecutive within `series`. */
  number: string;
  /** The counter it was numbered from: one per seller, document type and Indian financial year. */
  series: string;
  /** For example 2026-27. */
  fy: string;
  issuer: "vendor" | "ruxstar";
  /** `supply`: what was bought; `fee`: Ruxstar's platform fee. */
  role: "supply" | "fee";
  module: GstModule;
  source: {
    type: "pod_order" | "event_order" | "coaching_order" | "turf_booking" | "stay_reservation" | "shop_order" | "gig_order" | "salon_booking" | "clinic_booking" | "hall_booking" | "gym_membership" | "grocery_order";
    id: ObjectId;
    orderNo: number;
  };
  /** The community's id on a community's event, which numbers its own documents. */
  businessId: ObjectId;
  businessName: string;
  /** Null on a community's event. */
  vendorId: ObjectId | null;
  customerId: ObjectId;
  seller: InvoiceParty;
  buyer: InvoiceParty;
  /** Ruxstar as the e-commerce operator, on documents a vendor issues. */
  operator: { name: string; gstin: string | null } | null;
  placeOfSupply: { state: string; code: string } | null;
  supply: "intra" | "inter";
  /** Ruxstar pays the tax as the operator on a vendor's sale (section 9(5)). */
  operatorPays: boolean;
  lines: InvoiceLineDoc[];
  totals: { taxable: number; cgst: number; sgst: number; igst: number; tax: number; total: number; ruxstarDiscount: number; payable: number };
  tcs: { rateBps: number; amount: number } | null;
  /** Credit notes: the invoice they reduce, and the refund behind them. */
  against: { id: ObjectId; number: string; issuedAt: Date } | null;
  refund: { id: string; reason: string | null } | null;
  /** Invoices: paise credited back so far. */
  credited: number;
  notes: string[];
  issuedAt: Date;
}

/** What an order keeps about each of its GST documents. */
export interface InvoiceRefDoc {
  id: ObjectId;
  kind: InvoiceKind;
  number: string;
  issuer: "vendor" | "ruxstar";
  role: "supply" | "fee";
  total: number;
  refundId: string | null;
  issuedAt: Date;
}

/** One person's entry. The QR code holds a signed token; only its SHA-256 is stored, and is what scanners check offline. */
export interface EventTicketDoc {
  _id: ObjectId;
  orderId: ObjectId;
  eventId: ObjectId;
  /** Null when a community runs the event. */
  businessId: ObjectId | null;
  customerId: ObjectId;
  tierId: string;
  tierName: string;
  holder: { name: string; phone: string | null };
  answers: { id: string; label: string; answer: string }[];
  team: string | null;
  /** Six letters, unique in the event, for looking a ticket up by hand. */
  code: string;
  hash: string;
  status: "awaiting_payment" | "valid" | "cancelled";
  /** One a day; `day` is the date in India. */
  checkIns: { day: string; at: Date; by: ObjectId; manual: boolean; offline: boolean; gateId?: string | null }[];
  /** Whether they are inside now. Missing before gates, and until the first scan. */
  inside?: { in: boolean; at: Date; gateId: string | null };
  /** The person the buyer shared it with: they see it and its QR code too, but only the buyer can cancel. */
  shared?: { userId: ObjectId; at: Date } | null;
  /** Scanned in on two phones while they were offline; the later one is kept here for the organiser. */
  clashes: { day: string; at: Date; by: ObjectId }[];
  createdAt: Date;
  updatedAt: Date;
}

/** First come, first served for one ticket type. An offer holds the seats until `offeredUntil`. */
export interface EventWaitDoc {
  _id: ObjectId;
  eventId: ObjectId;
  tierId: string;
  customerId: ObjectId;
  quantity: number;
  status: "waiting" | "offered" | "booked" | "expired" | "left" | "closed";
  /** Set while waiting or offered, so a person has one place per ticket type. */
  open?: true;
  offeredUntil: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export type CourseCategory = "tuition" | "exam_prep" | "music" | "dance" | "sports" | "fitness" | "art" | "languages" | "tech" | "other";

/** A course from a coaching business: taught at its venue or online live, in one or more batches. */
export interface CoachingCourseDoc extends Stamped {
  _id: ObjectId;
  businessId: ObjectId;
  vendorId: ObjectId;
  businessName: string;
  title: string;
  description: string | null;
  category: CourseCategory;
  mode: "offline" | "online";
  /** Offline courses only. */
  venue: { name: string; address: string; city: string; point: { lat: number; lng: number } | null } | null;
  /** Lower case, for the city filter; null for online courses. */
  city: string | null;
  /** One demo class per student per course, in any upcoming class with a demo place. A fee of 0 is free. */
  demo: { fee: number; seats: number } | null;
  /** The share of held classes a student must attend for the certificate. */
  certificatePercent: number;
  photo: BusinessPhoto | null;
  /** `removed`: taken down by the Ruxstar team. */
  status: "draft" | "live" | "removed";
  publishedAt: Date | null;
  removal: { actorId: ObjectId; reason: string; at: Date } | null;
}

/** A weekly class time. `day` is 0 for Sunday to 6 for Saturday; `start` is HH:MM in India. */
export interface CoachingSlot {
  day: number;
  start: string;
  minutes: number;
}

/** One group of students on a weekly schedule. The full fee is paid up front. */
export interface CoachingBatchDoc extends Stamped {
  _id: ObjectId;
  courseId: ObjectId;
  businessId: ObjectId;
  vendorId: ObjectId;
  name: string;
  /** Paise for the whole batch. */
  fee: number;
  capacity: number;
  /** Not taken by a paid enrolment or one waiting for payment. */
  seatsLeft: number;
  /** Cancelled with full refunds when fewer have enrolled `minimumHours` before the first class. */
  minStudents: number | null;
  /** Set once the minimum was checked, whatever the answer. */
  minimumCheckedAt: Date | null;
  slots: CoachingSlot[];
  /** YYYY-MM-DD in India. Classes run from here for `classes` classes, or until `endDate`. */
  startDate: string;
  classes: number | null;
  endDate: string | null;
  /** Online courses: the meeting link, shown to enrolled students shortly before each class. */
  onlineLink: string | null;
  /** Team members who teach it. */
  coachIds: ObjectId[];
  /** The first and last classes not cancelled, kept up to date as classes move. */
  firstAt: Date;
  firstEndsAt: Date;
  lastEndsAt: Date;
  status: "live" | "cancelled";
  cancellation: { by: "vendor" | "staff" | "system"; actorId: ObjectId | null; reason: string; at: Date } | null;
  /** When certificates were issued, after the last class. */
  certificatesAt: Date | null;
}

/** One class of a batch. Cancelled classes stay, so students see what happened. */
export interface CoachingSessionDoc extends Stamped {
  _id: ObjectId;
  batchId: ObjectId;
  courseId: ObjectId;
  businessId: ObjectId;
  startsAt: Date;
  endsAt: Date;
  status: "scheduled" | "cancelled";
  /** Added by hand, beyond the weekly schedule. */
  extra: boolean;
  /** Where it was before it was first moved. */
  movedFrom: { startsAt: Date; endsAt: Date } | null;
  cancellation: { by: ObjectId; reason: string; at: Date } | null;
  /** Demo students booked into it, paid or waiting for payment. */
  demos: number;
  markedAt: Date | null;
}

export type CoachingOrderStatus = "awaiting_payment" | "confirmed" | "cancelled";

/**
 * One student's place: a batch enrolment, or a demo class. The first class it covers sets both rules: a full refund until it
 * starts, and the institute's share released once it ends.
 */
export interface CoachingOrderDoc extends Stamped {
  _id: ObjectId;
  orderNo: number;
  kind: "batch" | "demo";
  courseId: ObjectId;
  batchId: ObjectId;
  /** Demo classes only. */
  sessionId: ObjectId | null;
  businessId: ObjectId;
  vendorId: ObjectId;
  /** Who pays and sees it: the student, or their parent. */
  customerId: ObjectId;
  student: { childId: ObjectId | null; name: string };
  /** `self:<user>` or `child:<child>`. */
  studentKey: string;
  /** One open place per student: `batch:<batch>:<student>` or `demo:<course>:<student>`. Removed when cancelled. */
  seat?: string;
  courseTitle: string;
  batchName: string;
  businessName: string;
  firstAt: Date;
  firstEndsAt: Date;
  price: {
    items: number;
    platformFee: number;
    total: number;
    commissionBps: number;
    commission: number;
    discount?: number;
    coupon?: { id: ObjectId; code: string; fundedBy: "ruxstar" | "vendor" } | null;
  };
  status: CoachingOrderStatus;
  timeline: { status: CoachingOrderStatus; at: Date; by: "customer" | "vendor" | "staff" | "system" }[];
  payment: PaymentDoc | null;
  holdUntil: Date | null;
  refund: { refundId: string; amount: number; reason: string | null; by: "customer" | "vendor" | "staff" | "system"; status: "pending" | "done"; tries?: RefundTries; at: Date } | null;
  reason: string | null;
  releaseAt: Date | null;
  releasedAt: Date | null;
  invoices?: InvoiceRefDoc[];
}

/** A parent's child, who can be enrolled as a student. */
export interface CoachingChildDoc extends Stamped {
  _id: ObjectId;
  parentId: ObjectId;
  name: string;
  birthYear: number | null;
}

/** Whether a student came to a class. One per class and enrolment or demo. */
export interface CoachingAttendanceDoc {
  _id: ObjectId;
  sessionId: ObjectId;
  batchId: ObjectId;
  orderId: ObjectId;
  present: boolean;
  by: ObjectId;
  at: Date;
}

/** A file or link for a batch's students, or every batch of the course. Files are in the private files bucket. */
export interface CoachingMaterialDoc {
  _id: ObjectId;
  courseId: ObjectId;
  /** Null: every batch of the course. */
  batchId: ObjectId | null;
  businessId: ObjectId;
  title: string;
  kind: "file" | "link";
  file: { key: string; name: string; contentType: "application/pdf" | "image/jpeg" | "image/png"; bytes: number } | null;
  url: string | null;
  addedBy: ObjectId;
  createdAt: Date;
}

/** A message from the institute to everyone in a batch. */
export interface CoachingMessageDoc {
  _id: ObjectId;
  batchId: ObjectId;
  courseId: ObjectId;
  authorId: ObjectId;
  authorName: string;
  text: string;
  at: Date;
}

/** Issued once a batch ends, to each student who attended enough of its classes. */
export interface CoachingCertificateDoc {
  _id: ObjectId;
  orderId: ObjectId;
  courseId: ObjectId;
  batchId: ObjectId;
  businessId: ObjectId;
  customerId: ObjectId;
  /** Eight letters printed on it, to check it with the institute. */
  code: string;
  studentName: string;
  courseTitle: string;
  batchName: string;
  businessName: string;
  attended: number;
  classes: number;
  issuedAt: Date;
}

/** A sport grounds can offer. Ruxstar keeps the list; inactive ones stay on courts that have them but can't be picked. */
export interface TurfSportDoc extends Stamped {
  /** Lower case letters and underscores, for example `box_cricket`. Never changes. */
  _id: string;
  name: string;
  active: boolean;
  order: number;
}

export type TurfAmenity =
  | "parking"
  | "washrooms"
  | "changing_rooms"
  | "showers"
  | "drinking_water"
  | "floodlights"
  | "seating"
  | "cafe"
  | "first_aid"
  | "equipment"
  | "lockers"
  | "wifi";

/** A venue of a turf business: one or more courts at one address. Customers book its courts' slots. */
export interface TurfGroundDoc extends Stamped {
  _id: ObjectId;
  businessId: ObjectId;
  vendorId: ObjectId;
  businessName: string;
  name: string;
  description: string | null;
  venue: { address: string; city: string; pincode: string | null; point: { lat: number; lng: number } | null };
  /** The venue's city in lower case, for the listing. */
  city: string;
  amenities: TurfAmenity[];
  photos: BusinessPhoto[];
  /** This ground's refund tiers, within Ruxstar's limits. Each booking keeps the ones it was made under. */
  refunds: { fullHours: number; halfHours: number };
  /** The sports of its live courts, and the lowest base price among them, kept for the listing. */
  sports: string[];
  priceFrom: number | null;
  status: "draft" | "live" | "removed";
  publishedAt: Date | null;
  removal: { actorId: ObjectId; reason: string; at: Date } | null;
}

/** A peak window: these days, these hours, this price per slot. Peak beats the weekend price, which beats the base price. */
export interface TurfPeak {
  days: number[];
  start: string;
  end: string;
  price: number;
}

export interface TurfAddOn {
  id: string;
  name: string;
  price: number;
  /** `booking`: once per booking. `slot`: for each slot booked. */
  per: "booking" | "slot";
}

/** One playing area of a ground: a pitch, a court, a net. Its slots are made from its hours, every `slotMinutes` from opening. */
export interface TurfCourtDoc extends Stamped {
  _id: ObjectId;
  groundId: ObjectId;
  businessId: ObjectId;
  vendorId: ObjectId;
  name: string;
  /** Keys of `turf_sports`. */
  sports: string[];
  slotMinutes: number;
  /** Minutes kept free after every slot, to clean up and change over. Missing: none. */
  gapMinutes?: number;
  /** Opening hours per weekday, 0 Sunday … 6 Saturday; a missing day is closed. `close` may be "24:00". */
  hours: { day: number; open: string; close: string }[];
  /** Paise per slot. A null weekend price means the base price on Saturday and Sunday too. */
  prices: { base: number; weekend: number | null; peak: TurfPeak[] };
  addOns: TurfAddOn[];
  /** `paused`: shown on the ground but not bookable. `removed`: deleted by the owner, kept for old bookings. */
  status: "live" | "paused" | "removed";
  order: number;
}

/**
 * One slot of one court that isn't free: held for a checkout, booked, or blocked by the ground. The unique court and start
 * is what stops two people booking the same slot. Free slots have no document.
 */
export interface TurfSlotDoc {
  _id: ObjectId;
  courtId: ObjectId;
  groundId: ObjectId;
  businessId: ObjectId;
  startAt: Date;
  endAt: Date;
  status: "held" | "booked" | "blocked";
  bookingId: ObjectId | null;
  /** Held slots: when the checkout gives them back. */
  holdUntil: Date | null;
  /** Blocks: why, and who. */
  note: string | null;
  by: ObjectId | null;
  createdAt: Date;
}

export type TurfBookingStatus = "awaiting_payment" | "confirmed" | "cancelled";
export type TurfActor = "customer" | "vendor" | "staff" | "system";

/** One date of a booking: its back-to-back slots on the court, and its share of the money. */
export interface TurfOccurrenceDoc {
  n: number;
  startAt: Date;
  endAt: Date;
  slots: { startAt: Date; endAt: Date; price: number; peak: boolean }[];
  /** Paise: slots and add-ons, this date's share of the discount and platform fee, what was paid for it, and the split. */
  items: number;
  discount: number;
  platformFee: number;
  paid: number;
  vendorShare: number;
  ruxstarShare: number;
  status: "booked" | "cancelled";
  cancellation: { by: TurfActor; actorId: ObjectId | null; reason: string; percent: number; refund: number; vendorBack: number; at: Date } | null;
  arrival: { status: "arrived" | "no_show"; by: ObjectId; at: Date } | null;
  /** The ground's share of it moved to withdrawable, once it ended. */
  releasedAt: Date | null;
}

/**
 * A booking of back-to-back slots on one court, with add-ons; a weekly repeat books the same slots for more weeks, all paid
 * together. Each date can be cancelled on its own, refunded by the ground's tiers when the customer cancels and in full when
 * the ground or Ruxstar does.
 */
export interface TurfBookingDoc extends Stamped {
  _id: ObjectId;
  orderNo: number;
  groundId: ObjectId;
  courtId: ObjectId;
  businessId: ObjectId;
  vendorId: ObjectId;
  customerId: ObjectId;
  customerName: string;
  groundName: string;
  courtName: string;
  businessName: string;
  sport: string | null;
  slotMinutes: number;
  /** Booked to play on after another booking of the same customer: each is paid for and cancelled on its own. */
  extends?: { id: ObjectId; orderNo: number };
  addOns: (TurfAddOn & { quantity: number })[];
  weeks: number;
  occurrences: TurfOccurrenceDoc[];
  firstAt: Date;
  lastEndsAt: Date;
  price: {
    items: number;
    platformFee: number;
    total: number;
    commissionBps: number;
    commission: number;
    discount?: number;
    coupon?: { id: ObjectId; code: string; fundedBy: "ruxstar" | "vendor" } | null;
  };
  /** The refund tiers when it was booked. */
  refundRule: { fullHours: number; halfHours: number; halfPercent: number };
  status: TurfBookingStatus;
  timeline: { status: TurfBookingStatus; at: Date; by: TurfActor }[];
  payment: PaymentDoc | null;
  holdUntil: Date | null;
  refunds: { refundId: string; occurrences: number[]; amount: number; reason: string; by: TurfActor; status: "pending" | "done"; tries?: RefundTries; at: Date }[];
  reason: string | null;
  /** The end of the next date whose share is still pending; null when none is. */
  releaseAt: Date | null;
  invoices?: InvoiceRefDoc[];
}

/** Salons and clinics: two modules on one appointments engine. Every document of it says which. */
export type ApptModule = "salon" | "clinic";
export type ApptActor = "customer" | "vendor" | "staff" | "system";

export type ApptAmenity =
  | "parking"
  | "wheelchair"
  | "air_conditioning"
  | "wifi"
  | "waiting_area"
  | "washrooms"
  | "drinking_water"
  | "cards_upi"
  | "pharmacy"
  | "lab"
  | "home_visits"
  | "emergency";

/** Opening or working hours for one weekday, 0 Sunday … 6 Saturday; a missing day is closed. `close` may be "24:00". */
export interface ApptHours {
  day: number;
  open: string;
  close: string;
}

/** A salon, spa or clinic at one address: its services, the people who do them, and their hours. Customers book a time with one of them. */
export interface ApptPlaceDoc extends Stamped {
  _id: ObjectId;
  module: ApptModule;
  businessId: ObjectId;
  vendorId: ObjectId;
  businessName: string;
  name: string;
  description: string | null;
  venue: { address: string; city: string; pincode: string | null; point: { lat: number; lng: number } | null };
  /** The venue's city in lower case, for the listing. */
  city: string;
  amenities: ApptAmenity[];
  photos: BusinessPhoto[];
  hours: ApptHours[];
  /** Minutes kept free after each appointment, for cleaning up or notes. */
  bufferMinutes: number;
  /** Customers can change an appointment's time once, up to this many hours before it. Null or missing: never. */
  changeHours?: 12 | 24 | null;
  /** This place's refund tiers, within Ruxstar's limits. Each appointment keeps the ones it was booked under. */
  refunds: { fullHours: number; halfHours: number };
  /** Same-day tokens. Missing: none online; the desk can still add walk-ins. */
  queue?: ApptQueueRules;
  /** Salons: who it serves. Null for clinics. */
  audience: "women" | "men" | "unisex" | null;
  /** Clinics: the registration number under the state's clinical establishments rules. Null for salons. */
  registration: string | null;
  /** The categories of its live services, and the lowest price among them, kept for the listing. */
  categories: string[];
  priceFrom: number | null;
  status: "draft" | "live" | "removed";
  publishedAt: Date | null;
  removal: { actorId: ObjectId; reason: string; at: Date } | null;
}

export interface ApptQueueRules {
  /** Customers can take a token themselves. */
  online: boolean;
  /** Online tokens a day for each person at the place. */
  perDay: number;
  /** Rough minutes for each customer, for the wait shown. */
  minutes: number;
}

/** One person's queue on a day in India: the last token number given, online ones, and why it's on hold. */
export interface ApptQueueDoc {
  _id: ObjectId;
  staffId: ObjectId;
  placeId: ObjectId;
  day: string;
  issued: number;
  online: number;
  /** How many times Next was pressed. */
  calls?: number;
  paused: string | null;
  createdAt: Date;
}

/** A place in someone's queue for a day. Free on Ruxstar: the customer pays at the place. Kept for 90 days. */
export interface ApptTokenDoc extends Stamped {
  _id: ObjectId;
  module: ApptModule;
  placeId: ObjectId;
  staffId: ObjectId;
  businessId: ObjectId;
  vendorId: ObjectId;
  day: string;
  number: number;
  /** Null for a walk-in the desk added. */
  customerId: ObjectId | null;
  name: string;
  phone: string | null;
  /** Seen first: the place marked it urgent. */
  urgent: boolean;
  status: "waiting" | "called" | "done" | "skipped" | "cancelled";
  /** Waiting, called or skipped: a customer has one of these at a time in a queue. */
  open: boolean;
  calledAt: Date | null;
  /** Told that their turn is near. */
  nearTold: boolean;
}

/** Something a place offers: a haircut, a facial, a consultation. */
export interface ApptServiceDoc extends Stamped {
  _id: ObjectId;
  placeId: ObjectId;
  module: ApptModule;
  businessId: ObjectId;
  vendorId: ObjectId;
  name: string;
  description: string | null;
  /** A key from the module's categories. */
  category: string;
  /** A multiple of 15. */
  minutes: number;
  price: number;
  /** Who can do it; empty for everyone at the place. */
  staffIds: ObjectId[];
  /** `paused`: shown but not bookable. `removed`: deleted by the owner, kept for old appointments. */
  status: "live" | "paused" | "removed";
  order: number;
}

/** A stylist, therapist or doctor at a place. Not a Ruxstar account: a name and hours customers book against. */
export interface ApptStaffDoc extends Stamped {
  _id: ObjectId;
  placeId: ObjectId;
  module: ApptModule;
  businessId: ObjectId;
  vendorId: ObjectId;
  name: string;
  /** "Senior stylist", or a doctor's qualifications and speciality. */
  title: string | null;
  about: string | null;
  /** When they work, inside the place's hours. */
  hours: ApptHours[];
  /** Customers at the same time, such as chairs or cabins. Missing: one. */
  seats?: number;
  status: "live" | "paused" | "removed";
  order: number;
}

/**
 * Fifteen minutes of one staff member's time that isn't free: held for a checkout, booked, or blocked by the place. The unique
 * staff member, start and seat is what stops two appointments overlapping. Free time has no document. The first seat is saved
 * without a number, as every seat was before people could take several customers at once.
 */
export interface ApptSlotDoc {
  _id: ObjectId;
  staffId: ObjectId;
  placeId: ObjectId;
  businessId: ObjectId;
  startAt: Date;
  endAt: Date;
  status: "held" | "booked" | "blocked";
  /** From 1 for the second customer at once. */
  seat?: number;
  bookingId: ObjectId | null;
  holdUntil: Date | null;
  note: string | null;
  by: ObjectId | null;
  createdAt: Date;
}

export type ApptBookingStatus = "awaiting_payment" | "confirmed" | "cancelled";

/** Who a clinic appointment is for. Only the customer and the clinic see it. */
export interface ApptPatient {
  name: string;
  age: number;
  gender: "female" | "male" | "other";
  forSelf: boolean;
  /** What it's about, in the customer's words. */
  reason: string | null;
}

/**
 * One appointment: services back to back with one staff member, paid in full up front. Refunded by the place's tiers when
 * the customer cancels and in full when the place or Ruxstar does; the place's share waits until it ends.
 */
export interface ApptBookingDoc extends Stamped {
  _id: ObjectId;
  orderNo: number;
  module: ApptModule;
  placeId: ObjectId;
  staffId: ObjectId;
  businessId: ObjectId;
  vendorId: ObjectId;
  customerId: ObjectId;
  customerName: string;
  placeName: string;
  staffName: string;
  businessName: string;
  /** The customer let the place pick whoever was free. */
  anyStaff: boolean;
  services: { id: ObjectId; name: string; category: string; minutes: number; price: number }[];
  minutes: number;
  startAt: Date;
  endAt: Date;
  /** Where the staff member's held time ends: the appointment and the place's buffer after it. */
  heldUntil: Date;
  /** Which of the person's seats it has, from 1 for the second. Missing: the first. */
  seat?: number;
  /** The place's rule for changing the time when this was booked. */
  changeHours?: 12 | 24 | null;
  /** The one change the customer made. */
  moved?: { from: Date; to: Date; at: Date } | null;
  note: string | null;
  patient: ApptPatient | null;
  price: {
    items: number;
    platformFee: number;
    total: number;
    commissionBps: number;
    commission: number;
    discount?: number;
    coupon?: { id: ObjectId; code: string; fundedBy: "ruxstar" | "vendor" } | null;
  };
  /** Paise: the place's share and Ruxstar's, of `price.total`. */
  vendorShare: number;
  ruxstarShare: number;
  refundRule: { fullHours: number; halfHours: number; halfPercent: number };
  status: ApptBookingStatus;
  timeline: { status: ApptBookingStatus; at: Date; by: ApptActor }[];
  payment: PaymentDoc | null;
  holdUntil: Date | null;
  refunds: { refundId: string; amount: number; reason: string; by: ApptActor; status: "pending" | "done"; tries?: RefundTries; at: Date }[];
  cancellation: { by: ApptActor; actorId: ObjectId | null; reason: string; percent: number; refund: number; vendorBack: number; at: Date } | null;
  arrival: { status: "arrived" | "no_show"; by: ObjectId; at: Date } | null;
  reason: string | null;
  /** When the place's share moves to withdrawable: the end, while it's paid and not settled. */
  releaseAt: Date | null;
  releasedAt: Date | null;
  invoices?: InvoiceRefDoc[];
}

/** A hall is booked for a date and a session: the morning, the evening, or the whole day (both halves). */
export type HallSession = "morning" | "evening" | "full_day";
export type HallHalf = "am" | "pm";
export type HallActor = "customer" | "vendor" | "staff" | "system";

export type HallAmenity =
  | "parking"
  | "valet"
  | "air_conditioning"
  | "power_backup"
  | "wheelchair"
  | "lift"
  | "stage"
  | "sound_system"
  | "dining_hall"
  | "kitchen"
  | "bridal_room"
  | "guest_rooms"
  | "lawn"
  | "wifi";

/** One session a hall offers: its clock times in India and its price, with a Saturday and Sunday price if it differs. */
export interface HallSessionPrice {
  session: HallSession;
  start: string;
  end: string;
  price: number;
  weekendPrice: number | null;
}

/** A package customers pick at booking: the hall alone, or catering by the plate. Bookings keep a copy of the one they picked. */
export interface HallPackage {
  id: ObjectId;
  kind: "hall_only" | "catering";
  name: string;
  /** Catering only; null for hall only. */
  food: "veg" | "non_veg" | "both" | null;
  platePrice: number | null;
  minPlates: number | null;
  menu: string | null;
  status: "live" | "paused";
  order: number;
  /** Sound, a DJ, decoration and anything else: what the venue offers, and whether customers may bring their own. */
  services?: HallService[];
}

/** One service of a package. */
export interface HallService {
  id: ObjectId;
  name: string;
  description: string | null;
  /** The venue's own price for it, once per booking; null when it doesn't offer it. */
  price: number | null;
  /** May the customer bring someone else for it? */
  outside: "not_allowed" | "free" | "royalty";
  /** With `royalty`: what the venue charges for that, once per booking, and what it calls that. */
  royalty: number | null;
  basis: "event" | "session" | null;
  status: "live" | "paused";
}

/** Something extra at a flat price, once per booking: decoration, a DJ, rooms for the family. */
export interface HallAddOn {
  id: ObjectId;
  name: string;
  description: string | null;
  price: number;
  status: "live" | "paused";
  order: number;
}

/** A function hall or banquet venue at one address, with its halls, packages and add-ons, and its own payment and refund terms. */
export interface HallVenueDoc extends Stamped {
  _id: ObjectId;
  businessId: ObjectId;
  vendorId: ObjectId;
  businessName: string;
  name: string;
  description: string | null;
  venue: { address: string; city: string; pincode: string | null; point: { lat: number; lng: number } | null };
  /** The venue's city in lower case, for the listing. */
  city: string;
  amenities: HallAmenity[];
  photos: BusinessPhoto[];
  packages: HallPackage[];
  addOns: HallAddOn[];
  /** Paise added to every booking, whatever the package. Missing or null: included in the hall's price. */
  charges?: { electricity: number | null; cleaning: number | null };
  /** Paise held against damage and given back after the event. Missing or null: none. */
  deposit?: number | null;
  /** The share of a booking paid online up front, within Ruxstar's limits. */
  advancePercent: number;
  /** The balance is due this many days before the event. */
  balanceDueDays: number;
  /** This venue's refund tiers in days, within Ruxstar's limits. Each booking keeps the ones it was booked under. */
  refunds: { fullDays: number; halfDays: number };
  /** The largest floating capacity and the lowest session price among its live halls, kept for the listing. */
  capacity: number;
  priceFrom: number | null;
  status: "draft" | "live" | "removed";
  publishedAt: Date | null;
  removal: { actorId: ObjectId; reason: string; at: Date } | null;
}

/** One hall at a venue: its capacity and the sessions it is booked in. */
export interface HallDoc extends Stamped {
  _id: ObjectId;
  venueId: ObjectId;
  businessId: ObjectId;
  vendorId: ObjectId;
  name: string;
  description: string | null;
  photos: BusinessPhoto[];
  seated: number;
  floating: number;
  sessions: HallSessionPrice[];
  /** `paused`: shown but not bookable. `removed`: deleted by the owner, kept for old bookings. */
  status: "live" | "paused" | "removed";
  order: number;
}

/**
 * Half a day of one hall that isn't free: held for a checkout, booked, or blocked by the venue. A morning takes the `am` half,
 * an evening the `pm` half and a full day both. The unique hall, day and half is what stops two bookings overlapping.
 */
export interface HallSlotDoc {
  _id: ObjectId;
  hallId: ObjectId;
  venueId: ObjectId;
  businessId: ObjectId;
  /** YYYY-MM-DD in India. */
  day: string;
  half: HallHalf;
  /** The session booked or blocked, which may take both halves. */
  session: HallSession;
  status: "held" | "booked" | "blocked";
  bookingId: ObjectId | null;
  holdUntil: Date | null;
  note: string | null;
  by: ObjectId | null;
  createdAt: Date;
}

export type HallBookingStatus = "awaiting_payment" | "confirmed" | "cancelled";

/** One online payment on a booking: the advance (or everything, when the event is too near), then the balance. */
export interface HallPaymentDoc extends PaymentDoc {
  kind: "advance" | "balance" | "full";
  gatewayOrderId: string;
  sessionId: string;
  amount: number;
  /** What of `amount` is the venue's share. */
  vendorPart: number;
  /** What of `amount` is the refundable deposit: nobody's sale, and in no share. */
  deposit?: number;
  paymentId: string | null;
  paidAt: Date | null;
  createdAt: Date;
}

/**
 * The deposit of a hall booking. `due` until it's paid with the balance (or with everything up front), `held` until 48 hours after the
 * event, then `returned`, all of it. `claimed`: the venue reported damage in that time, and Ruxstar decides what the venue keeps.
 */
export interface HallDepositDoc {
  amount: number;
  state: "due" | "held" | "claimed" | "returned";
  gatewayOrderId: string | null;
  paidAt: Date | null;
  /** Held: when it goes back by itself. */
  returnAt: Date | null;
  claim: { amount: number; reason: string; actorId: ObjectId | null; at: Date } | null;
  /** Paise the venue was given of it, and Ruxstar's note, once settled. */
  kept: number;
  note: string | null;
  settledAt: Date | null;
}

/**
 * A hall booked for one date and session, with a package and add-ons. The advance is paid online at booking and the balance
 * online before the event. Refunded by the venue's day tiers when the customer cancels, or doesn't pay the balance and the
 * venue cancels, and in full when the venue or Ruxstar cancels; the venue's share waits until the event ends.
 */
export interface HallBookingDoc extends Stamped {
  _id: ObjectId;
  orderNo: number;
  venueId: ObjectId;
  hallId: ObjectId;
  businessId: ObjectId;
  vendorId: ObjectId;
  customerId: ObjectId;
  customerName: string;
  venueName: string;
  hallName: string;
  businessName: string;
  day: string;
  session: HallSession;
  halves: HallHalf[];
  startAt: Date;
  endAt: Date;
  guests: number | null;
  package: { id: ObjectId; kind: HallPackage["kind"]; name: string; food: HallPackage["food"]; platePrice: number | null; plates: number; menu: string | null } | null;
  addOns: { id: ObjectId; name: string; price: number }[];
  /** Services of the package as booked: the venue's own at its price, or someone the customer brings at the royalty (0: free). */
  services?: { id: ObjectId; name: string; by: "venue" | "outside"; price: number; basis: HallService["basis"] }[];
  /** The venue's charges as booked. */
  charges?: { kind: "electricity" | "cleaning"; price: number }[];
  /** The refundable deposit, apart from the price, what was `paid` and every invoice. */
  deposit?: HallDepositDoc;
  note: string | null;
  price: {
    hall: number;
    catering: number;
    addOns: number;
    services?: number;
    charges?: number;
    items: number;
    platformFee: number;
    total: number;
    commissionBps: number;
    commission: number;
    discount?: number;
    coupon?: { id: ObjectId; code: string; fundedBy: "ruxstar" | "vendor" } | null;
  };
  /** Paise: the venue's share and Ruxstar's, of `price.total`. */
  vendorShare: number;
  ruxstarShare: number;
  /** What is paid online up front (the platform fee and the advance share of the rest) and what later; the balance is 0 when it's all up front. */
  advance: number;
  balance: number;
  /** When the balance must be paid by; null when it's all up front. */
  balanceDueAt: Date | null;
  refundRule: { fullDays: number; halfDays: number; halfPercent: number };
  status: HallBookingStatus;
  timeline: { status: HallBookingStatus | "balance_paid"; at: Date; by: HallActor }[];
  payments: HallPaymentDoc[];
  /** Paise paid so far, and what of it is the venue's. */
  paid: number;
  vendorPaid: number;
  holdUntil: Date | null;
  /** Balance reminders sent, once each. */
  reminders: { kind: "due_soon" | "due"; at: Date }[];
  refunds: { refundId: string; gatewayOrderId: string; amount: number; reason: string; by: HallActor; status: "pending" | "done"; tries?: RefundTries; at: Date }[];
  cancellation: { by: HallActor; actorId: ObjectId | null; reason: string; percent: number; refund: number; vendorBack: number; unpaidBalance: boolean; at: Date } | null;
  reason: string | null;
  /** When the venue's share moves to withdrawable: the end, while it's paid and not settled. */
  releaseAt: Date | null;
  releasedAt: Date | null;
  invoices?: InvoiceRefDoc[];
}

/** A customer asking to see a venue before booking. Free; the venue accepts (maybe at another time) or declines. */
export interface HallVisitDoc extends Stamped {
  _id: ObjectId;
  venueId: ObjectId;
  businessId: ObjectId;
  vendorId: ObjectId;
  customerId: ObjectId;
  customerName: string;
  venueName: string;
  /** Shown to the venue. */
  phone: string;
  message: string | null;
  /** What the customer asked for, and what was agreed when accepted. */
  asked: { day: string; from: string; to: string };
  day: string;
  from: string;
  to: string;
  status: "requested" | "accepted" | "declined" | "cancelled";
  /** True while requested, or accepted and still to come: one open visit per customer and venue. */
  open?: true;
  note: string | null;
  decidedBy: ObjectId | null;
  decidedAt: Date | null;
}

export type GymActor = "customer" | "vendor" | "staff" | "system";
export type GymFacility =
  | "cardio"
  | "weights"
  | "crossfit"
  | "functional"
  | "yoga"
  | "zumba"
  | "pilates"
  | "martial_arts"
  | "swimming_pool"
  | "steam_sauna"
  | "personal_training"
  | "diet_counselling"
  | "lockers"
  | "showers"
  | "air_conditioning"
  | "parking"
  | "wifi";
/** Months of membership, a one-day pass, or a trial of a few days. */
export type GymPlanKind = "month_1" | "month_3" | "month_6" | "month_12" | "day_pass" | "trial";

export interface GymPlan {
  kind: GymPlanKind;
  /** Paise. At least ₹1, but a trial can be free. */
  price: number;
  enabled: boolean;
  /** Days a member can freeze the membership for, all freezes together. Month plans only; 0 for none. */
  freezeDays: number;
  /** Days covered: 1 for a day pass, the trial's length, 0 for month plans (they run by the calendar). */
  days: number;
}

/** Someone who trains members. Shown on the gym's page; not a Ruxstar account. */
export interface GymTrainer {
  id: string;
  name: string;
  speciality: string | null;
  about: string | null;
}

/** The trainer a member trains with, and when. Picked by the member or set by the gym. */
export interface GymTrainerPick {
  id: string;
  /** As named when picked. */
  name: string;
  every: "day" | "week" | "month";
  /** Weeks: the weekdays, 0 = Sunday. Months: one date, 1 to 28. Every day: empty. */
  days: number[];
  /** HH:MM in India. */
  time: string;
  by: "customer" | "vendor";
  at: Date;
}

/** A gym or fitness centre at one address, and the memberships it sells. */
export interface GymDoc extends Stamped {
  _id: ObjectId;
  businessId: ObjectId;
  vendorId: ObjectId;
  businessName: string;
  name: string;
  description: string | null;
  venue: { address: string; city: string; pincode: string | null; point: { lat: number; lng: number } | null };
  /** The venue's city in lower case, for the listing. */
  city: string;
  /** The venue's point for searches near a place. Missing without one. */
  geo?: { type: "Point"; coordinates: [number, number] };
  facilities: GymFacility[];
  photos: BusinessPhoto[];
  hours: ApptHours[];
  /** Only women can join. */
  womenOnly: boolean;
  trainers: GymTrainer[];
  /** At most one of each kind. */
  plans: GymPlan[];
  status: "draft" | "live" | "suspended";
  publishedAt: Date | null;
  suspension: { actorId: ObjectId; reason: string; at: Date } | null;
}

export type GymMembershipStatus = "awaiting_payment" | "confirmed" | "cancelled";

/**
 * One membership: a plan bought for a start date, paid in full up front (or free, for a free trial). Runs from the start of
 * `startDate` to the end of `endDate`, in India; freezes push the end back. The gym's share waits until the start date.
 */
export interface GymMembershipDoc extends Stamped {
  _id: ObjectId;
  orderNo: number;
  gymId: ObjectId;
  businessId: ObjectId;
  vendorId: ObjectId;
  customerId: ObjectId;
  customerName: string;
  gymName: string;
  businessName: string;
  /** The plan as bought. */
  plan: { kind: GymPlanKind; label: string; price: number; freezeDays: number; days: number };
  /** YYYY-MM-DD in India, both days included. */
  startDate: string;
  endDate: string;
  /** Midnight starting `startDate` and midnight ending `endDate`, in India. */
  startAt: Date;
  endAt: Date;
  price: {
    items: number;
    platformFee: number;
    total: number;
    commissionBps: number;
    commission: number;
    discount?: number;
    coupon?: { id: ObjectId; code: string; fundedBy: "ruxstar" | "vendor" } | null;
  };
  /** Paise: the gym's share and Ruxstar's, of `price.total`. */
  vendorShare: number;
  ruxstarShare: number;
  status: GymMembershipStatus;
  timeline: { status: GymMembershipStatus; at: Date; by: GymActor }[];
  /** Null for a free trial, and for a member who paid at the gym. */
  payment: PaymentDoc | null;
  /**
   * Added at the desk: paid at the gym, so no money, share or invoice goes through Ruxstar and `price` is 0. `phone` is what the gym
   * typed (+91…); `linked` once it's the membership of the account with that number.
   */
  offline?: { phone: string; paid: number | null; method: "cash" | "upi" | "card" | null; addedBy: ObjectId | null; linked: boolean };
  holdUntil: Date | null;
  refunds: { refundId: string; amount: number; reason: string; by: GymActor; status: "pending" | "done"; tries?: RefundTries; at: Date }[];
  cancellation: { by: GymActor; actorId: ObjectId | null; reason: string; refund: number; vendorBack: number; at: Date } | null;
  /** Days off, oldest first; at most one not over yet. `to` moves back to yesterday when a member comes back early. */
  freezes: { id: string; from: string; to: string; days: number; at: Date; endedAt: Date | null }[];
  frozenDays: number;
  visits: number;
  lastVisitAt: Date | null;
  /** Missing or null: no trainer picked. */
  trainer?: GymTrainerPick | null;
  /** Trials: `<gymId>:<customerId>`, unique, so a customer takes one trial per gym. Removed when cancelled. */
  trialKey?: string;
  /** The renewal reminders sent, as `<endDate>:<days before>`, and when the next one is due. */
  reminders: string[];
  remindAt: Date | null;
  reason: string | null;
  /** When the gym's share moves to withdrawable: the start, while it's paid and not settled. */
  releaseAt: Date | null;
  releasedAt: Date | null;
  invoices?: InvoiceRefDoc[];
}

/** A member at the gym on one day. One per member, gym and day. */
export interface GymCheckinDoc {
  _id: ObjectId;
  gymId: ObjectId;
  businessId: ObjectId;
  membershipId: ObjectId;
  customerId: ObjectId;
  customerName: string;
  orderNo: number;
  planLabel: string;
  /** YYYY-MM-DD in India. */
  day: string;
  at: Date;
  /** `pass`: the member's QR code scanned at the desk; `desk`: checked in by hand. */
  method: "pass" | "desk";
  by: ObjectId | null;
}

/** A facility a PG or hostel can list. Ruxstar keeps the list; inactive ones stay on properties that have them but can't be picked. */
export interface StayFacilityDoc extends Stamped {
  /** Lower case letters and underscores, for example `power_backup`. Never changes. */
  _id: string;
  name: string;
  active: boolean;
  order: number;
}

export type StayKind = "pg" | "hostel" | "coliving";
export type StayFor = "men" | "women" | "any";
export type StayOccupant = "students" | "working";
export type StayMeal = "breakfast" | "lunch" | "dinner";
/** PG and co-living rooms are priced per month, hostel beds per night; a room can offer both. */
export type StayUnit = "month" | "night";
export type StayRoomKind = "private" | "shared";
export type StayRoomFeature = "ac" | "attached_bath" | "balcony" | "furnished" | "window";
export type StayNearbyKind = "college" | "office" | "metro" | "other";

/** A PG, hostel or co-living house of a stays business: rooms with beds at one address. */
export interface StayPropertyDoc extends Stamped {
  _id: ObjectId;
  businessId: ObjectId;
  vendorId: ObjectId;
  businessName: string;
  kind: StayKind;
  name: string;
  description: string | null;
  address: { line: string; area: string | null; city: string; pincode: string | null; point: { lat: number; lng: number } | null };
  /** The city and area in lower case, for search. */
  city: string;
  area: string | null;
  for: StayFor;
  /** Empty: anyone. */
  occupants: StayOccupant[];
  food: { type: "veg" | "non_veg" | "none"; meals: StayMeal[] };
  /** Keys of `stays_facilities`. */
  facilities: string[];
  /** House rules. `curfew` is the latest entry time, "HH:MM", or null for none. */
  rules: { curfew: string | null; guests: boolean; smoking: boolean; alcohol: boolean; pets: boolean; notes: string | null };
  noticeDays: number;
  /** Paid to the owner directly; only shown on the listing. */
  deposit: { amount: number; note: string | null };
  /** Charges every tenant pays the owner once at move-in, besides the deposit; only shown. Missing: none. */
  extras?: { name: string; amount: number }[];
  nearby: { kind: StayNearbyKind; name: string; km: number }[];
  photos: BusinessPhoto[];
  /** Full refund until this many days before move-in, within Ruxstar's limits. */
  refundDays: number;
  /** Kept from the live rooms for search: how they're priced, their kinds, and the lowest price per bed of each unit. */
  units: StayUnit[];
  roomKinds: StayRoomKind[];
  priceFrom: { month: number | null; night: number | null };
  status: "draft" | "live" | "removed";
  publishedAt: Date | null;
  removal: { actorId: ObjectId; reason: string; at: Date } | null;
}

/** A room of a property. A shared room's beds are reserved one by one, or all together; a private room is reserved whole. */
export interface StayRoomDoc extends Stamped {
  _id: ObjectId;
  propertyId: ObjectId;
  businessId: ObjectId;
  vendorId: ObjectId;
  name: string;
  kind: StayRoomKind;
  beds: number;
  /** Shared rooms: whether all its beds can be reserved together, at the bed price times the beds. */
  wholeRoom: boolean;
  /** Paise: for each bed in a shared room, for the room when private. Null when the room isn't offered that way. */
  prices: { month: number | null; night: number | null };
  features: StayRoomFeature[];
  /** `paused`: shown but not reservable, the owner marked it full. `removed`: deleted by the owner, kept for old reservations. */
  status: "live" | "paused" | "removed";
  order: number;
}

/** One bed of a room. Every reservation of a bed writes its `seq`, so two at once can't both pass the overlap check. */
export interface StayBedDoc {
  _id: ObjectId;
  roomId: ObjectId;
  propertyId: ObjectId;
  businessId: ObjectId;
  /** A, B, C… in the room. */
  label: string;
  /** `closed`: the owner marked it full or unavailable. `removed`: the room has fewer beds now. */
  status: "open" | "closed" | "removed";
  seq: number;
  order: number;
  createdAt: Date;
  updatedAt: Date;
}

export type StayStatus = "awaiting_payment" | "confirmed" | "moved_in" | "moved_out" | "cancelled";
export type StayActor = "customer" | "vendor" | "staff" | "system";

/**
 * A reservation of beds in one room: one bed, or every bed of the room. It pays the first months (PG) or the nights
 * (hostel), and occupies its beds from move-in until `until`; a PG reservation has no end until a notice or move-out sets
 * one. The owner's money waits until they mark "Moved in" and the tenant's objection window passes.
 */
/** One room's beds in a reservation of several rooms. */
export interface StayPickDoc {
  roomId: ObjectId;
  name: string;
  kind: StayRoomKind;
  whole: boolean;
  bedIds: ObjectId[];
  bedLabels: string[];
  /** Per month or night: for one bed of a shared room, or a private room. */
  unitPrice: number;
  quantity: number;
  items: number;
}

export type StayComplaintTopic = "water" | "electricity" | "cleaning" | "food" | "internet" | "repairs" | "safety" | "other";

/** Something a tenant says is wrong where they live. The property answers it; the Ruxstar team only watches. */
export interface StayComplaintDoc extends Stamped {
  _id: ObjectId;
  reservationId: ObjectId;
  propertyId: ObjectId;
  businessId: ObjectId;
  customerId: ObjectId;
  topic: StayComplaintTopic;
  text: string;
  status: "open" | "resolved";
  /** What the property did about it, once resolved. */
  reply: string | null;
  resolvedBy: ObjectId | null;
  resolvedAt: Date | null;
}

export interface StayReservationDoc extends Stamped {
  _id: ObjectId;
  orderNo: number;
  propertyId: ObjectId;
  roomId: ObjectId;
  bedIds: ObjectId[];
  bedLabels: string[];
  /** Every bed of the room. */
  whole: boolean;
  /**
   * Beds in more than one room, each room with its price per month or night. `roomId` is then the first of them, `roomName`
   * all of their names, `bedIds` every bed, and `price.unitPrice` the sum of them. Missing: one room.
   */
  rooms?: StayPickDoc[];
  /** Beds whose details the tenant shared with someone else on Ruxstar. */
  shares?: { bedId: ObjectId; userId: ObjectId; at: Date }[];
  businessId: ObjectId;
  vendorId: ObjectId;
  customerId: ObjectId;
  customerName: string;
  propertyName: string;
  roomName: string;
  businessName: string;
  kind: StayKind;
  roomKind: StayRoomKind;
  unit: StayUnit;
  /** Months or nights paid for. */
  units: number;
  /** "YYYY-MM-DD". */
  moveIn: string;
  from: Date;
  /** When the beds are free again; null while a PG stay has no end. */
  until: Date | null;
  price: {
    /** Per month or night: for one bed of a shared room, or a private room. */
    unitPrice: number;
    /** Beds charged: every bed of a shared room reserved whole, else 1. `items` is `unitPrice` × `quantity` × `units`. */
    quantity: number;
    items: number;
    platformFee: number;
    total: number;
    commissionBps: number;
    commission: number;
    discount?: number;
    coupon?: { id: ObjectId; code: string; fundedBy: "ruxstar" | "vendor" } | null;
  };
  deposit: { amount: number; note: string | null };
  /** The property's extras when it was made. Missing: none. */
  extras?: { name: string; amount: number }[];
  noticeDays: number;
  /** The refund rule when it was made: full refund until this many days before move-in. */
  refundRule: { days: number };
  /** The tenant's base KYC when they reserved. */
  tenantVerified: boolean;
  status: StayStatus;
  timeline: { status: StayStatus; at: Date; by: StayActor }[];
  payment: PaymentDoc | null;
  holdUntil: Date | null;
  refund: { refundId: string; amount: number; reason: string | null; by: StayActor; status: "pending" | "done"; tries?: RefundTries; at: Date } | null;
  reason: string | null;
  cancellation: { by: StayActor; actorId: ObjectId | null; reason: string; refund: number; at: Date } | null;
  movedIn: { at: Date; by: ObjectId } | null;
  /** The end of the tenant's window to object after "Moved in". */
  objectionUntil: Date | null;
  objection: {
    reason: string;
    at: Date;
    status: "open" | "withdrawn" | "released" | "refunded";
    note: string | null;
    resolvedAt: Date | null;
    resolvedBy: ObjectId | null;
  } | null;
  /** A notice or move-out that set `until`. */
  moveOut: { on: string; kind: "notice" | "move_out"; by: StayActor; actorId: ObjectId | null; at: Date } | null;
  /** When the owner's share moves to withdrawable; null while it waits for "Moved in" or an objection. */
  releaseAt: Date | null;
  releasedAt: Date | null;
  /**
   * A monthly stay's rent after the months paid here, which goes to the owner directly: `months` they've marked received, their
   * note for the tenant, and the day (India) they last sent a reminder themselves. Missing: none of it yet.
   */
  rent?: { months?: number; note?: string | null; remindedOn?: string };
  /** When the next daily rent reminder goes out; null for none. Missing until the sweep first works it out. */
  rentRemindAt?: Date | null;
  invoices?: InvoiceRefDoc[];
}

/** One combination of a product's option values, such as M and Red, with its own price and stock. */
export interface ShopVariantDoc {
  id: ObjectId;
  /** One value per option, in the options' order; empty for a product without options. */
  values: string[];
  /** Paise, the sale price. */
  price: number;
  /** Paise, the printed MRP; null when not given. At least `price`. */
  mrp: number | null;
  stock: number;
  sku: string | null;
  /** Grocery only: the fixed pack it's sold in, such as 500 g or a pack of 6. Its label is the variant's one value. */
  pack?: GroceryPack;
}

export type GroceryUnit = "g" | "kg" | "ml" | "l" | "pc";
export interface GroceryPack {
  quantity: number;
  unit: GroceryUnit;
}

/** A product at a local shop. One photo, up to two options and a variant for each combination. Live as soon as it's saved. */
export type Diet = "veg" | "egg" | "non_veg";
export interface ShopProductAbout {
  diet: Diet | null;
  ingredients: string[];
  specs: { name: string; value: string }[];
  disclaimer: string | null;
  /** What the price is for, such as `kg` or `piece`. */
  unit: string | null;
}

export interface ShopProductDoc extends Stamped {
  _id: ObjectId;
  /** Missing on shop products from before grocery: `shop`. */
  module?: ShopModule;
  businessId: ObjectId;
  vendorId: ObjectId;
  businessName: string;
  /** The shop's city, lower case. */
  city: string;
  title: string;
  description: string | null;
  photo: BusinessPhoto | null;
  options: { name: string; values: string[] }[];
  variants: ShopVariantDoc[];
  /** The cheapest variant's price, and its MRP, for lists. */
  priceFrom: number;
  mrpFrom: number | null;
  inStock: boolean;
  /** Up to three more photos, after `photo`. */
  morePhotos?: BusinessPhoto[];
  /** What it's made of and how it's sold. Missing on products from before. */
  about?: ShopProductAbout;
  /** The shop doesn't take this one back, whatever its own rule. */
  noReturns?: boolean;
  /** Overrides the shop module's GST defaults for this product. */
  tax: { hsn: string | null; rateBps: number | null };
  /** Grocery only: its aisle, and whether it spoils (perishables can't be returned). */
  grocery?: { category: string; perishable: boolean };
  /** `hidden`: the shop took it off sale. `removed`: Ruxstar took it down. */
  status: "live" | "hidden" | "removed";
  removal: { actorId: ObjectId; reason: string; at: Date } | null;
  /** Live reviews of it. Missing before the first. */
  rating?: { count: number; sum: number };
  /** Raised by every change, so an edit made from an old copy can't undo a sale's stock. */
  seq: number;
}

/** A word or phrase products can't use, kept by Ruxstar, with the category it stands for. */
export interface ShopBannedDoc extends Stamped {
  /** Lower case key, such as `tobacco`. */
  _id: string;
  name: string;
  /** Lower case. A product whose title, description or option values contain one is refused. */
  words: string[];
  active: boolean;
}

export type ShopOrderStatus =
  | "awaiting_payment"
  | "paid"
  | "accepted"
  | "packed"
  | "out_for_delivery"
  | "ready_for_pickup"
  | "delivered"
  | "cancelled";
export type ShopActor = "customer" | "vendor" | "staff" | "system" | "rider";

export interface ShopOrderLineDoc {
  id: ObjectId;
  productId: ObjectId;
  variantId: ObjectId;
  title: string;
  options: { name: string; value: string }[];
  photo: string | null;
  sku: string | null;
  unitPrice: number;
  mrp: number | null;
  quantity: number;
  tax: { hsn: string | null; rateBps: number | null };
  /** Grocery only: the product's aisle and whether it spoils, as they were when ordered. */
  category?: string;
  perishable?: boolean;
  /** The shop doesn't take this item back, as it was when ordered. */
  noReturn?: boolean;
  /** Grocery only: the store found it out of stock while packing, and it was refunded. */
  unavailable?: boolean;
}

/** Money sent back: everything when the order is cancelled, the returned items, or lines the store couldn't pack. */
export interface ShopRefundDoc {
  refundId: string;
  kind: "full" | "return" | "line";
  /** `line` refunds: the lines it's for. */
  lineIds?: ObjectId[];
  amount: number;
  /** What came out of the shop's pending share and Ruxstar's. */
  vendor: number;
  ruxstar: number;
  reason: string | null;
  by: ShopActor;
  status: "pending" | "done";
  tries?: RefundTries;
  at: Date;
}

export type ShopReturnReason = "wrong_item" | "damaged" | "not_as_described" | "changed_mind" | "other";

export interface ShopReturnDoc {
  reason: ShopReturnReason;
  note: string | null;
  lines: { lineId: ObjectId; quantity: number }[];
  /** `requested` and `approved` hold the shop's money until it's received and refunded, or rejected. */
  status: "requested" | "approved" | "rejected" | "refunded";
  /** The shop pays the trip back when it sent the wrong or a damaged item; otherwise the customer, out of the refund. */
  tripPaidBy: "shop" | "customer";
  tripFee: number;
  /** What the customer gets back. */
  amount: number;
  requestedAt: Date;
  decision: { by: ShopActor; actorId: ObjectId | null; note: string | null; at: Date } | null;
  receivedAt: Date | null;
  /** What arrived, from the customer: up to 3, private like print problem photos. Missing on returns before 29 Dec 2026. */
  photos?: { id: ObjectId; key: string; bytes: number }[];
}

/**
 * An order at one local shop: lines of variants, delivered in the shop's city or picked up. Stock is taken when it's paid;
 * if something sold out meanwhile, it's cancelled and refunded at once. The shop's money waits until the later of the return
 * window's end and `releaseHours` after delivery.
 */
export interface ShopOrderDoc extends Stamped, OrderSending {
  _id: ObjectId;
  /** Missing on shop orders from before grocery: `shop`. */
  module?: ShopModule;
  orderNo: number;
  customerId: ObjectId;
  customerName: string;
  businessId: ObjectId;
  vendorId: ObjectId;
  businessName: string;
  lines: ShopOrderLineDoc[];
  method: "delivery" | "pickup";
  /** Where it goes; null for pickup. */
  address: { name: string; phone: string; line: string; landmark?: string | null; city: string; pincode: string; point: { lat: number; lng: number } | null } | null;
  price: {
    items: number;
    delivery: number;
    deliveryKm: number | null;
    platformFee: number;
    discount: number;
    coupon: { id: ObjectId; code: string; fundedBy: "ruxstar" | "vendor" } | null;
    total: number;
    commissionBps: number;
    commission: number;
  };
  /** Days to return after delivery, as the shop and Ruxstar had them when it was ordered; null for "No returns". */
  returnRule: { days: number } | null;
  note: string | null;
  status: ShopOrderStatus;
  timeline: { status: ShopOrderStatus; at: Date; by: ShopActor }[];
  payment: PaymentDoc;
  /** The checkout link works until then. */
  holdUntil: Date | null;
  /** Taken from the variants when it was paid, and put back if it's cancelled. */
  stockTaken: boolean;
  /** Cancelled and refunded if the shop hasn't accepted by then. */
  acceptBy: Date | null;
  /** A Ruxstar partner's or team member's trip, when the shop doesn't deliver it itself. */
  delivery?: OrderDelivery | null;
  courier?: OrderCourier | null;
  handler?: OrderHandler | null;
  /**
   * Grocery deliveries only: the window picked, or ASAP. `held` while it takes one of the slot's places in `grocery_slots`;
   * the place is given back when the order is cancelled unpaid or refunded before delivery.
   */
  slot?: GroceryOrderSlot | null;
  deliveredAt: Date | null;
  returnUntil: Date | null;
  return: ShopReturnDoc | null;
  refunds: ShopRefundDoc[];
  cancellation: { by: ShopActor; actorId: ObjectId | null; reason: string; at: Date } | null;
  releaseAt: Date | null;
  releasedAt: Date | null;
  invoices?: InvoiceRefDoc[];
}

export type GroceryOrderSlot =
  | { kind: "slot"; slotId: string; date: string; start: string; end: string; startAt: Date; endAt: Date; held: boolean }
  | { kind: "asap" };

/**
 * The places taken in one delivery slot on one date: `_id` is `<businessId>:<slotId>:<date>`. An order takes one only while
 * `count` is below `capacity`, in the same transaction as the order, so two customers can't both get the last place.
 */
export interface GrocerySlotDoc {
  _id: string;
  businessId: ObjectId;
  count: number;
  updatedAt: Date;
}

export type GigTier = "basic" | "standard" | "premium";

/** One fixed package of a gig: what's included, for how much, in how many days, with how many revisions. */
export interface GigPackageDoc {
  tier: GigTier;
  name: string;
  /** What's included. */
  description: string;
  price: number;
  deliveryDays: number;
  revisions: number;
}

/** A question the customer answers when ordering. Files can go with any order. */
export interface GigQuestionDoc {
  id: string;
  text: string;
  required: boolean;
}

/**
 * One service a freelancer sells, with one to three packages. `draft` until published (base KYC needed), `paused` while the
 * freelancer takes no new orders for it, `removed` when Ruxstar took it down.
 */
export interface GigDoc extends Stamped {
  _id: ObjectId;
  businessId: ObjectId;
  vendorId: ObjectId;
  businessName: string;
  title: string;
  category: string;
  description: string;
  photos: BusinessPhoto[];
  packages: GigPackageDoc[];
  questions: GigQuestionDoc[];
  /** The cheapest package, for lists. */
  priceFrom: number;
  /** The freelancer's city, lower case, for the city filter; null when they don't say. */
  city: string | null;
  status: "draft" | "live" | "paused" | "removed";
  publishedAt: Date | null;
  removal: { actorId: ObjectId; reason: string; at: Date } | null;
  rating?: { count: number; sum: number };
}

/**
 * A file uploaded for a freelance order, kept privately in the print files bucket under `gigs/`: the customer's files for the
 * brief, or the freelancer's for a delivery. Unused ones are deleted a day later; used ones `fileDays` after the order ends.
 */
export interface GigFileDoc {
  _id: ObjectId;
  userId: ObjectId;
  key: string;
  /** As the uploader named it. */
  name: string;
  contentType: string;
  bytes: number;
  use: "brief" | "delivery";
  orderId: ObjectId | null;
  createdAt: Date;
}

export interface GigFileRef {
  id: ObjectId;
  name: string;
  contentType: string;
  bytes: number;
}

/** One delivery: a message, links and files. The customer approves it, asks for a revision or reports a problem. */
export interface GigDeliveryDoc {
  id: ObjectId;
  message: string;
  links: string[];
  files: GigFileRef[];
  at: Date;
  answer: { kind: "approved" | "revision" | "problem"; note: string | null; at: Date } | null;
}

export type GigOrderStatus = "awaiting_payment" | "paid" | "in_progress" | "delivered" | "disputed" | "completed" | "cancelled";
export type GigActor = "customer" | "vendor" | "staff" | "system";

/** Money sent back: everything, or part of it when Ruxstar decides a reported problem. `vendor` and `ruxstar` are where it came from. */
export interface GigRefundDoc {
  refundId: string;
  kind: "full" | "part";
  amount: number;
  vendor: number;
  ruxstar: number;
  reason: string | null;
  by: GigActor;
  status: "pending" | "done";
  tries?: RefundTries;
  at: Date;
}

/**
 * A freelance order: one package of a gig, or a custom offer from a chat. Paid up front; the freelancer accepts within
 * `acceptHours` (offers are accepted already), delivers by `dueAt`, and the money waits in pending until the customer
 * approves, it completes by itself, or Ruxstar decides a reported problem.
 */
export interface GigOrderDoc extends Stamped {
  _id: ObjectId;
  orderNo: number;
  customerId: ObjectId;
  customerName: string;
  businessId: ObjectId;
  vendorId: ObjectId;
  businessName: string;
  /** The gig ordered from; null for a custom offer. */
  gigId: ObjectId | null;
  /** The custom offer paid for; null for a gig's package. */
  quoteId: ObjectId | null;
  title: string;
  category: string;
  package: { tier: GigTier | null; name: string; description: string; deliveryDays: number; revisions: number };
  answers: { questionId: string; question: string; answer: string }[];
  /** The customer's files for the brief. */
  files: GigFileRef[];
  note: string | null;
  price: {
    items: number;
    platformFee: number;
    discount: number;
    coupon: { id: ObjectId; code: string; fundedBy: "ruxstar" | "vendor" } | null;
    total: number;
    commissionBps: number;
    commission: number;
  };
  status: GigOrderStatus;
  timeline: { status: GigOrderStatus; at: Date; by: GigActor }[];
  payment: PaymentDoc;
  /** The checkout link works until then. */
  holdUntil: Date | null;
  /** Cancelled and refunded if the freelancer hasn't accepted by then. */
  acceptBy: Date | null;
  acceptedAt: Date | null;
  /** Acceptance plus the package's delivery days. */
  dueAt: Date | null;
  revisionsUsed: number;
  deliveries: GigDeliveryDoc[];
  deliveredAt: Date | null;
  /** Completed by itself then, unless the customer answers the delivery first. */
  autoCompleteAt: Date | null;
  completedAt: Date | null;
  /** A problem the customer reported: the money is held until Ruxstar decides a full, part or no refund. */
  dispute: {
    ticketId: ObjectId;
    reason: string;
    openedAt: Date;
    decision: { outcome: "full" | "part" | "none"; amount: number; note: string; by: ObjectId; at: Date } | null;
  } | null;
  refunds: GigRefundDoc[];
  cancellation: { by: GigActor; actorId: ObjectId | null; reason: string; at: Date } | null;
  releasedAt: Date | null;
  /** When its files are deleted: `fileDays` after it completed or was cancelled. */
  filesUntil: Date | null;
  filesDeletedAt: Date | null;
  invoices?: InvoiceRefDoc[];
}

/**
 * A custom offer a freelancer sends in a 1:1 chat. The customer's "Accept and pay" makes an order that is accepted already.
 * It can be paid until `expiresAt`; the freelancer can withdraw it until it is paid.
 */
export interface GigQuoteDoc extends Stamped {
  _id: ObjectId;
  conversationId: ObjectId;
  messageId: ObjectId;
  businessId: ObjectId;
  vendorId: ObjectId;
  businessName: string;
  customerId: ObjectId;
  title: string;
  /** What's included. */
  description: string;
  category: string;
  price: number;
  deliveryDays: number;
  revisions: number;
  status: "open" | "withdrawn" | "expired" | "paid";
  expiresAt: Date;
  orderId: ObjectId | null;
  withdrawnAt: Date | null;
}

/**
 * A discount code. Ruxstar's work at every shop and Ruxstar pays for them; a vendor's work at the shops
 * they pick and come out of their share. The code and the discount never change once made.
 */
export interface CouponDoc extends Stamped {
  _id: ObjectId;
  /** Upper case letters and digits, unique across Ruxstar. */
  code: string;
  fundedBy: "ruxstar" | "vendor";
  vendorId: ObjectId | null;
  /** The vendor's shops it works at; empty for Ruxstar's, which work everywhere. */
  businessIds: ObjectId[];
  modules: SwitchableModule[];
  /** `percent`: `value` is 1 to 100, up to `cap` paise when set. `flat`: `value` is paise off. */
  kind: "percent" | "flat";
  value: number;
  cap: number | null;
  /** Paise of items before the discount; 0 for none. */
  minOrder: number;
  startsAt: Date | null;
  endsAt: Date | null;
  /** Uses across everyone, and per customer; null for no limit. */
  limit: number | null;
  perCustomer: number | null;
  firstOrderOnly: boolean;
  /** Shown in the offers at checkout; otherwise only someone who knows the code can use it. */
  listed: boolean;
  active: boolean;
  /** Ruxstar switched a vendor's coupon off; only Ruxstar can switch it back on. */
  stoppedByRuxstar?: boolean;
  /** Paid orders that used it and weren't refunded in full. */
  used: number;
  /** Ruxstar's only: the most it may take off in all, in paise. Missing or null: no limit. */
  budget?: number | null;
  /** What those orders took off, in paise. Counted afresh whenever a budget is set. */
  spent?: number;
  /** Ruxstar's only, lower case: works at businesses in these cities. Missing or empty: everywhere. */
  cities?: string[];
  createdBy: ObjectId;
}

/** One paid order's use of a coupon. Removed when the order is refunded in full, which gives the use back. */
export interface CouponRedemptionDoc {
  _id?: ObjectId;
  couponId: ObjectId;
  customerId: ObjectId;
  orderId: ObjectId;
  discount: number;
  at: Date;
}

/** What an owner can let a team member do at one business. Withdrawals, payment details, publishing, deleting and the team stay with the owner. */
export type TeamPermission =
  | "orders.view"
  | "orders.move"
  | "orders.reject"
  | "orders.refund"
  | "earnings.view"
  | "shop.open"
  | "shop.catalog"
  | "shop.details"
  | "coupons.manage"
  | "posts.create"
  | "reviews.reply"
  | "orders.deliver"
  | "tickets.scan"
  | "tickets.guests"
  | "classes.view"
  | "classes.attendance"
  | "classes.message"
  | "classes.materials"
  | "classes.reschedule"
  | "turf.bookings"
  | "turf.block"
  | "turf.cancel"
  | "turf.prices"
  | "turf.arrivals"
  | "stays.reservations"
  | "stays.movein"
  | "stays.beds"
  | "stays.cancel"
  | "stays.listing"
  | "store.orders"
  | "store.move"
  | "store.cancel"
  | "store.returns"
  | "store.products"
  | "store.stock"
  | "salon.bookings"
  | "salon.block"
  | "salon.cancel"
  | "salon.arrivals"
  | "clinic.bookings"
  | "clinic.block"
  | "clinic.cancel"
  | "clinic.arrivals"
  | "halls.bookings"
  | "halls.block"
  | "halls.cancel"
  | "halls.visits"
  | "gym.members"
  | "gym.checkin"
  | "gym.cancel"
  | "grocery.orders"
  | "grocery.move"
  | "grocery.cancel"
  | "grocery.returns"
  | "grocery.stock"
  | "grocery.products";

/** Modules whose orders can be reviewed. */
export type ReviewModule = "pod" | "events" | "coaching" | "turf" | "stays" | "shop" | "gigs" | "salon" | "clinic" | "halls" | "gym" | "grocery";
export type ReviewOrderType =
  | "pod_order"
  | "event_order"
  | "coaching_order"
  | "turf_booking"
  | "stay_reservation"
  | "shop_order"
  | "gig_order"
  | "salon_booking"
  | "clinic_booking"
  | "hall_booking"
  | "gym_membership";

/**
 * A customer's review of one finished order at any business (decisions 55 and A6): 1 to 5 stars and an optional note, written
 * or changed while the module's window is open. The business replies once and can change or remove the reply. `removed` when
 * the Ruxstar team took it down. Print reviews written before 15 Nov 2026 have no `module`, `orderType` or `listing`.
 */
export interface ReviewDoc extends Stamped {
  _id: ObjectId;
  orderId: ObjectId;
  orderNo: number;
  /** The business reviewed, of any module. */
  shopId: ObjectId;
  vendorId: ObjectId;
  customerId: ObjectId;
  /** What was bought: a print product, an event's title or a course's. */
  productLabel: string;
  /** Missing means `pod`. */
  module?: ReviewModule;
  /** Missing means `pod_order`. */
  orderType?: ReviewOrderType;
  /** The event, course or ground reviewed; null or missing for print. */
  listing?: { type: "event" | "course" | "ground" | "property" | "product" | "gig" | "place" | "venue" | "gym"; id: ObjectId } | null;
  /** The whole order when `orderId` is one line of it: a local shop's products are reviewed one by one. */
  parentId?: ObjectId;
  rating: number;
  text: string | null;
  status: "live" | "removed";
  editedAt: Date | null;
  reply: { text: string; by: ObjectId; at: Date; editedAt: Date | null } | null;
  removal?: { by: ObjectId; reason: string; at: Date };
}
export type PodReviewDoc = ReviewDoc;

export type ReviewReportReason = "spam" | "fake" | "abuse" | "other";

/** One open report per person and review. Closed when the Ruxstar team keeps or removes the review. */
export interface ReviewReportDoc {
  _id?: ObjectId;
  reviewId: ObjectId;
  reporterId: ObjectId;
  reason: ReviewReportReason;
  note: string | null;
  status: "open" | "closed";
  createdAt: Date;
  outcome?: "kept" | "removed";
  closedBy?: ObjectId;
  closedAt?: Date;
}

/**
 * Someone on a business's team (decision 54). `invited` until they accept or the invite expires; `active` after, though nothing
 * works for them until their identity verification is approved. `current` is set while invited or active, so one person has at
 * most one open place per business.
 */
export interface EmploymentDoc extends Stamped {
  _id: ObjectId;
  businessId: ObjectId;
  module: BusinessDoc["module"];
  ownerId: ObjectId;
  userId: ObjectId;
  status: "invited" | "active" | "declined" | "expired" | "removed" | "left";
  current?: true;
  permissions: TeamPermission[];
  /** Pay offered with the invite, in paise. Shown only: the shop pays its team outside Ruxstar. Missing on invites from before it. */
  pay?: { amount: number; per: "month" | "week" | "day" | "hour" | "order"; note: string | null } | null;
  invitedBy: ObjectId;
  invitedAt: Date;
  expiresAt: Date;
  joinedAt: Date | null;
  endedAt: Date | null;
  /** Who ended it: the owner, the member leaving, or the Ruxstar team. */
  endedBy: "owner" | "member" | "ruxstar" | null;
}

export interface RuxstarStaffDoc extends Stamped {
  _id: ObjectId;
  userId: ObjectId;
  title: string;
  modules: string[];
  permissions: string[];
  /** Who they report to on the Ruxstar team. */
  managerId?: ObjectId | null;
  /** A department head: looks after the staff below them, with no more access than their own. */
  leads?: boolean;
  /** Set: they work on these modules only. Missing or empty: every module. */
  onlyModules?: string[];
  /** Set: they work on businesses in these cities only, lower case. Missing or empty: all of India. */
  onlyCities?: string[];
  grantedBy: ObjectId;
  status: "active" | "revoked";
}

/** A sensitive change one staff member asked for, waiting for a second person. */
export interface ChangeApprovalDoc extends Stamped {
  _id: ObjectId;
  kind: "module" | "staff" | "release" | "coupon" | "business";
  target: string;
  label: string;
  module: string;
  change: Record<string, unknown>;
  before: Record<string, unknown>;
  reason: string;
  status: "pending" | "approved" | "rejected";
  /** Set while someone's decision is being carried out. */
  claimedAt: Date | null;
  askedBy: ObjectId;
  decidedBy: ObjectId | null;
  decidedAt: Date | null;
  note: string | null;
}

export interface AuditLogDoc extends Stamped {
  _id?: ObjectId;
  actor: { id: ObjectId | null; kind: "user" | "staff" | "admin" | "system" };
  scope: { module: string; businessId?: ObjectId };
  action: string;
  target: { type: string; id: ObjectId | string };
  diff: Record<string, { from: unknown; to: unknown }>;
  ip: string | null;
  at: Date;
}

export interface IdempotencyDoc {
  _id: string;
  state: "running" | "done";
  requestHash: string;
  status?: number;
  body?: string;
  /** `body` is encrypted: the answer held a secret that is stored nowhere else. */
  sealed?: boolean;
  createdAt: Date;
  expiresAt: Date;
}

export interface CounterDoc {
  _id: string;
  seq: number;
}

export interface PlatformSettingDoc extends Stamped {
  _id: ObjectId;
  key: string;
  value: unknown;
  updatedBy: ObjectId | null;
}

export type SupportCategory = "orders" | "refunds" | "verification" | "business" | "delivery" | "account" | "safety" | "app" | "other";
export type SupportPriority = "urgent" | "high" | "normal" | "low";
/** `waiting` is waiting on the customer. A resolved ticket reads as closed once `reopenUntil` has passed. */
export type SupportStatus = "open" | "waiting" | "resolved";
export type SupportContextType = "order" | "business" | "verification" | "post" | "coupon" | "delivery" | "gig_order" | "payment";

export interface SupportTicketDoc extends Stamped {
  _id: ObjectId;
  /** Shown as RX-1042. */
  ticketNo: number;
  requesterId: ObjectId;
  category: SupportCategory;
  subject: string;
  /** What it is about, checked when the ticket is opened. `label` is how staff and the customer see it, for example "Order #1042". */
  context: { type: SupportContextType; id: string; label: string } | null;
  status: SupportStatus;
  priority: SupportPriority;
  assigneeId: ObjectId | null;
  /** When the customer's oldest unanswered message arrived; null once staff reply. */
  awaitingSince: Date | null;
  /** The reply-by deadline: `awaitingSince` plus the priority's hours. Null while nothing waits for staff. */
  slaDueAt: Date | null;
  /** The latest message the customer can see, for sorting. */
  lastAt: Date;
  lastFrom: "customer" | "staff";
  /** When the customer last opened it, so staff replies after that show as unread. */
  seenAt: Date | null;
  resolvedAt: Date | null;
  reopenUntil: Date | null;
  /** Set once when it passes its reply-by time, with who was told. Cleared when it is answered. */
  escalation?: { at: Date; to: ObjectId[] } | null;
}

export type CaseKind = "kyc" | "post" | "person" | "review" | "objection";

/** Who on the Ruxstar team has a case waiting for review, and the wait a senior person was last told about. */
export interface CaseWorkDoc extends Stamped {
  _id: ObjectId;
  kind: CaseKind;
  /** The verification case, post, person, review or reservation. */
  caseId: ObjectId;
  assigneeId: ObjectId | null;
  /** When the wait that was reported as late began, so each wait is reported once. */
  alertedFor: Date | null;
}

export interface SupportPhotoDoc {
  id: ObjectId;
  key: string;
  bytes: number;
}

export interface SupportMessageDoc {
  _id: ObjectId;
  ticketId: ObjectId;
  authorId: ObjectId;
  from: "customer" | "staff";
  text: string;
  /** JPEGs in the private print files bucket under `support/`. */
  photos: SupportPhotoDoc[];
  /** A staff note the customer never sees. */
  internal: boolean;
  at: Date;
}

export class Database {
  /** False until the first connect and the index build succeed; requests get 503 until then. */
  ready = false;
  client: MongoClient;
  db: Db;

  constructor(
    private readonly open: () => MongoClient,
    private readonly dbName: string,
  ) {
    this.client = open();
    this.db = this.client.db(dbName);
  }

  /**
   * Swaps in a new client. One that failed to set up can keep a round-trip estimate above
   * `timeoutMS`, and then refuses every operation, so a retry on it never succeeds.
   */
  renew(): void {
    const stale = this.client;
    this.client = this.open();
    this.db = this.client.db(this.dbName);
    stale.close().catch(() => undefined);
  }

  /**
   * The same client with a longer limit per operation. Startup queues hundreds of index builds on a pool of 20, and the
   * wait for a connection counts against `timeoutMS`, so under the request limit the last ones in the queue always fail.
   */
  withTimeout(timeoutMS: number): Database {
    return Object.create(this, { db: { value: this.client.db(this.dbName, { timeoutMS }) } }) as Database;
  }

  get users() {
    return this.db.collection<UserDoc>("users");
  }
  get sessions() {
    return this.db.collection<SessionDoc>("sessions");
  }
  get otps() {
    return this.db.collection<OtpDoc>("otps");
  }
  get moduleSettings() {
    return this.db.collection<ModuleSettingsDoc>("module_settings");
  }
  get ruxstarStaff() {
    return this.db.collection<RuxstarStaffDoc>("ruxstar_staff");
  }
  get caseWork() {
    return this.db.collection<CaseWorkDoc>("case_work");
  }
  get changeApprovals() {
    return this.db.collection<ChangeApprovalDoc>("change_approvals");
  }
  get auditLogs() {
    return this.db.collection<AuditLogDoc>("audit_logs");
  }
  get idempotencyKeys() {
    return this.db.collection<IdempotencyDoc>("idempotency_keys");
  }
  get counters() {
    return this.db.collection<CounterDoc>("counters");
  }
  get platformSettings() {
    return this.db.collection<PlatformSettingDoc>("platform_settings");
  }
  get posts() {
    return this.db.collection<PostDoc>("posts");
  }
  get postMedia() {
    return this.db.collection<PostMediaDoc>("post_media");
  }
  get postReactions() {
    return this.db.collection<PostReactionDoc>("post_reactions");
  }
  get postComments() {
    return this.db.collection<PostCommentDoc>("post_comments");
  }
  get reports() {
    return this.db.collection<ReportDoc>("reports");
  }
  get notifications() {
    return this.db.collection<NotificationDoc>("notifications");
  }
  get follows() {
    return this.db.collection<FollowDoc>("follows");
  }
  get blocks() {
    return this.db.collection<BlockDoc>("blocks");
  }
  get userReports() {
    return this.db.collection<UserReportDoc>("user_reports");
  }
  get conversations() {
    return this.db.collection<ConversationDoc>("conversations");
  }
  get communities() {
    return this.db.collection<CommunityDoc>("communities");
  }

  get communityMembers() {
    return this.db.collection<CommunityMemberDoc>("community_members");
  }
  get clubProposals() {
    return this.db.collection<ClubProposalDoc>("club_proposals");
  }
  get clubMoney() {
    return this.db.collection<ClubMoneyDoc>("club_money");
  }
  get institutions() {
    return this.db.collection<InstitutionDoc>("institutions");
  }
  get institutionReps() {
    return this.db.collection<InstitutionRepDoc>("institution_reps");
  }
  get institutionStudents() {
    return this.db.collection<InstitutionStudentDoc>("institution_students");
  }
  get institutionRoster() {
    return this.db.collection<InstitutionRosterDoc>("institution_roster");
  }
  get institutionShares() {
    return this.db.collection<InstitutionShareDoc>("institution_shares");
  }
  get institutionStatements() {
    return this.db.collection<InstitutionStatementDoc>("institution_statements");
  }
  get institutionPayouts() {
    return this.db.collection<InstitutionPayoutDoc>("institution_payouts");
  }
  get institutionShareRules() {
    return this.db.collection<InstitutionShareRuleDoc>("institution_share_rules");
  }
  get ambassadors() {
    return this.db.collection<AmbassadorDoc>("institution_ambassadors");
  }
  get welcomeKits() {
    return this.db.collection<WelcomeKitDoc>("welcome_kits");
  }
  get certificateIssuers() {
    return this.db.collection<CertificateIssuerDoc>("certificate_issuers");
  }
  get certificates() {
    return this.db.collection<CertificateDoc>("certificates");
  }
  get passportEntries() {
    return this.db.collection<PassportEntryDoc>("passport_entries");
  }
  get passportSettings() {
    return this.db.collection<PassportSettingsDoc>("passport_settings");
  }
  get passportFiles() {
    return this.db.collection<PassportFileDoc>("passport_files");
  }
  get passportShares() {
    return this.db.collection<PassportShareDoc>("passport_shares");
  }
  get passportShareAccessLogs() {
    return this.db.collection<PassportShareAccessDoc>("passport_share_access_logs");
  }

  get chatMembers() {
    return this.db.collection<ChatMemberDoc>("chat_members");
  }
  get chatMessages() {
    return this.db.collection<ChatMessageDoc>("chat_messages");
  }
  get kycCases() {
    return this.db.collection<KycCaseDoc>("kyc_cases");
  }
  get businesses() {
    return this.db.collection<BusinessDoc>("businesses");
  }
  get payoutMethods() {
    return this.db.collection<PayoutMethodDoc>("payout_methods");
  }
  get payouts() {
    return this.db.collection<PayoutDoc>("payouts");
  }
  get riderPayoutMethods() {
    return this.db.collection<PayoutMethodDoc>("rider_payout_methods");
  }
  get printFiles() {
    return this.db.collection<PrintFileDoc>("print_files");
  }
  get podOrders() {
    return this.db.collection<PodOrderDoc>("pod_orders");
  }
  get coupons() {
    return this.db.collection<CouponDoc>("coupons");
  }
  get couponRedemptions() {
    return this.db.collection<CouponRedemptionDoc>("coupon_redemptions");
  }
  get employments() {
    return this.db.collection<EmploymentDoc>("employments");
  }
  /** Reviews of every module. The collection kept the name it had when only print orders were reviewed. */
  get reviews() {
    return this.db.collection<ReviewDoc>("pod_reviews");
  }
  get podReviews() {
    return this.reviews;
  }
  get reviewReports() {
    return this.db.collection<ReviewReportDoc>("review_reports");
  }
  get ledgerEntries() {
    return this.db.collection<LedgerEntryDoc>("ledger_entries");
  }
  get deliveryJobs() {
    return this.db.collection<DeliveryJobDoc>("delivery_jobs");
  }
  get deliveryWaits() {
    return this.db.collection<DeliveryWaitDoc>("delivery_waits");
  }
  get riderStates() {
    return this.db.collection<RiderStateDoc>("rider_states");
  }
  get courierCharges() {
    return this.db.collection<CourierChargeDoc>("courier_charges");
  }
  get deliveryRoutes() {
    return this.db.collection<DeliveryRouteDoc>("delivery_routes");
  }
  get supportTickets() {
    return this.db.collection<SupportTicketDoc>("support_tickets");
  }
  get supportMessages() {
    return this.db.collection<SupportMessageDoc>("support_messages");
  }
  get events() {
    return this.db.collection<EventDoc>("events");
  }
  get eventOrders() {
    return this.db.collection<EventOrderDoc>("event_orders");
  }
  get eventTickets() {
    return this.db.collection<EventTicketDoc>("event_tickets");
  }
  get eventStaff() {
    return this.db.collection<EventStaffDoc>("event_staff");
  }
  get coachingWaits() {
    return this.db.collection<CoachingWaitDoc>("coaching_waits");
  }
  get eventAlerts() {
    return this.db.collection<EventAlertDoc>("event_alerts");
  }
  get eventScans() {
    return this.db.collection<EventScanDoc>("event_scans");
  }
  get eventWaits() {
    return this.db.collection<EventWaitDoc>("event_waitlist");
  }
  get invoices() {
    return this.db.collection<InvoiceDoc>("invoices");
  }
  get coachingCourses() {
    return this.db.collection<CoachingCourseDoc>("coaching_courses");
  }
  get coachingBatches() {
    return this.db.collection<CoachingBatchDoc>("coaching_batches");
  }
  get coachingSessions() {
    return this.db.collection<CoachingSessionDoc>("coaching_sessions");
  }
  get coachingOrders() {
    return this.db.collection<CoachingOrderDoc>("coaching_orders");
  }
  get coachingChildren() {
    return this.db.collection<CoachingChildDoc>("coaching_children");
  }
  get coachingAttendance() {
    return this.db.collection<CoachingAttendanceDoc>("coaching_attendance");
  }
  get coachingMaterials() {
    return this.db.collection<CoachingMaterialDoc>("coaching_materials");
  }
  get coachingMessages() {
    return this.db.collection<CoachingMessageDoc>("coaching_messages");
  }
  get coachingCertificates() {
    return this.db.collection<CoachingCertificateDoc>("coaching_certificates");
  }
  get apptPlaces() {
    return this.db.collection<ApptPlaceDoc>("appt_places");
  }
  get apptServices() {
    return this.db.collection<ApptServiceDoc>("appt_services");
  }
  get apptStaff() {
    return this.db.collection<ApptStaffDoc>("appt_staff");
  }
  get apptSlots() {
    return this.db.collection<ApptSlotDoc>("appt_slots");
  }
  get apptQueues() {
    return this.db.collection<ApptQueueDoc>("appt_queues");
  }
  get apptTokens() {
    return this.db.collection<ApptTokenDoc>("appt_tokens");
  }
  get apptBookings() {
    return this.db.collection<ApptBookingDoc>("appt_bookings");
  }
  get hallVenues() {
    return this.db.collection<HallVenueDoc>("hall_venues");
  }
  get halls() {
    return this.db.collection<HallDoc>("halls");
  }
  get hallSlots() {
    return this.db.collection<HallSlotDoc>("hall_slots");
  }
  get hallBookings() {
    return this.db.collection<HallBookingDoc>("hall_bookings");
  }
  get signupDrafts() {
    return this.db.collection<SignupDraftDoc>("signup_drafts");
  }
  get businessVisits() {
    return this.db.collection<BusinessVisitDoc>("business_visits");
  }
  get postVisits() {
    return this.db.collection<PostVisitDoc>("post_visits");
  }
  get hallVisits() {
    return this.db.collection<HallVisitDoc>("hall_visits");
  }
  get gyms() {
    return this.db.collection<GymDoc>("gyms");
  }
  /** Webhooks no order matched. */
  get paymentEvents() {
    return this.db.collection<PaymentEventDoc>("payment_events");
  }
  get gymMemberships() {
    return this.db.collection<GymMembershipDoc>("gym_memberships");
  }
  get gymCheckins() {
    return this.db.collection<GymCheckinDoc>("gym_checkins");
  }
  get turfSports() {
    return this.db.collection<TurfSportDoc>("turf_sports");
  }
  get turfGrounds() {
    return this.db.collection<TurfGroundDoc>("turf_grounds");
  }
  get turfCourts() {
    return this.db.collection<TurfCourtDoc>("turf_courts");
  }
  get turfSlots() {
    return this.db.collection<TurfSlotDoc>("turf_slots");
  }
  get turfBookings() {
    return this.db.collection<TurfBookingDoc>("turf_bookings");
  }
  get staysFacilities() {
    return this.db.collection<StayFacilityDoc>("stays_facilities");
  }
  get staysProperties() {
    return this.db.collection<StayPropertyDoc>("stays_properties");
  }
  get staysRooms() {
    return this.db.collection<StayRoomDoc>("stays_rooms");
  }
  get staysBeds() {
    return this.db.collection<StayBedDoc>("stays_beds");
  }
  get staysComplaints() {
    return this.db.collection<StayComplaintDoc>("stays_complaints");
  }
  get staysReservations() {
    return this.db.collection<StayReservationDoc>("stays_reservations");
  }
  get shopProducts() {
    return this.db.collection<ShopProductDoc>("shop_products");
  }
  get shopBanned() {
    return this.db.collection<ShopBannedDoc>("shop_banned");
  }
  get shopOrders() {
    return this.db.collection<ShopOrderDoc>("shop_orders");
  }
  get grocerySlots() {
    return this.db.collection<GrocerySlotDoc>("grocery_slots");
  }
  get gigs() {
    return this.db.collection<GigDoc>("gigs");
  }
  get gigOrders() {
    return this.db.collection<GigOrderDoc>("gig_orders");
  }
  get gigFiles() {
    return this.db.collection<GigFileDoc>("gig_files");
  }
  get gigQuotes() {
    return this.db.collection<GigQuoteDoc>("gig_quotes");
  }

  /** Runs `work` in a majority-committed transaction, retrying transient errors. */
  async transaction<T>(work: (session: ClientSession) => Promise<T>): Promise<T> {
    const session = this.client.startSession();
    try {
      return await session.withTransaction(work, {
        readConcern: { level: "majority" },
        writeConcern: { w: "majority" },
      });
    } finally {
      await session.endSession();
    }
  }

  /** Next number in a human-readable series such as `pod-order`. */
  async nextNumber(series: string, session?: ClientSession): Promise<number> {
    const doc = await this.counters.findOneAndUpdate(
      { _id: series },
      { $inc: { seq: 1 } },
      { upsert: true, returnDocument: "after", session },
    );
    return doc!.seq;
  }

  async ping(): Promise<void> {
    await this.db.command({ ping: 1 });
  }

  async close(): Promise<void> {
    await this.client.close();
  }
}

export function createDatabase(uri: string, dbName: string): Database {
  const open = () =>
    new MongoClient(uri, {
      appName: "ruxstar-api",
      maxPoolSize: 20,
      minPoolSize: 1,
      // The cluster's first answer after a cold start often takes over 5 s. Requests stay capped by timeoutMS.
      serverSelectionTimeoutMS: 15_000,
      timeoutMS: 10_000,
      retryWrites: true,
    });
  return new Database(open, dbName);
}

export const stamp = (now = new Date()): Stamped => ({ createdAt: now, updatedAt: now, schemaVersion: 1 });
