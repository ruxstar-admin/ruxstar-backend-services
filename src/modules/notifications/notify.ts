import type { FastifyBaseLogger } from "fastify";
import { ObjectId } from "mongodb";
import type { Database, NotificationDoc } from "../../platform/db.js";
import { pushTo } from "./push.js";

interface PostEvent {
  type: NotificationDoc["type"];
  to: ObjectId;
  /** Without a name, it is read here, off the request's path. */
  actor: { id: ObjectId; name?: string };
  postId: ObjectId;
  /** The comment, for comment notifications. */
  excerpt?: string;
}

export const clip = (text: string, max = 80) => (text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text);

/** Saves a notification for the notifications screen and sends it to the person's phones too. */
export async function save(db: Database, doc: NotificationDoc): Promise<void> {
  await db.notifications.insertOne(doc);
  void announce(doc);
}

/** The phone notification for one on the notifications screen; tapping it opens what `link` points at. */
function announce(doc: Pick<NotificationDoc, "_id" | "userId" | "title" | "body" | "link"> & { type?: NotificationDoc["type"] }): Promise<void> {
  return pushTo([doc.userId], {
    title: doc.title,
    body: doc.body,
    data: { notificationId: doc._id.toHexString(), screen: doc.link.screen, id: doc.link.id },
    ...(doc.type === "delivery.offer" ? { urgent: true } : {}),
    ...(doc.type?.startsWith("community.") ? { about: "community" as const } : {}),
  });
}

/**
 * Tells a post's author about a like or a comment. Never about their own actions, and one like
 * notification per person per post however often they unlike and like again. Failures are logged,
 * never shown: a missed notification must not undo the like.
 */
export async function notifyPostEvent(db: Database, log: FastifyBaseLogger, event: PostEvent): Promise<void> {
  if (event.to.equals(event.actor.id)) return;
  const now = new Date();
  const link = { screen: "post" as const, id: event.postId.toHexString() };
  try {
    const name =
      event.actor.name ?? (await db.users.findOne({ _id: event.actor.id }, { projection: { name: 1 } }))?.name ?? "Someone";
    if (event.type === "post.like") {
      const _id = new ObjectId();
      const title = "New like";
      const body = `${name} liked your post.`;
      const res = await db.notifications.updateOne(
        { userId: event.to, type: "post.like", "link.id": link.id, actorId: event.actor.id },
        { $setOnInsert: { _id, title, body, "link.screen": "post", readAt: null, createdAt: now } },
        { upsert: true },
      );
      if (res.upsertedCount) void announce({ _id, userId: event.to, title, body, link });
      return;
    }
    await save(db, {
      _id: new ObjectId(),
      userId: event.to,
      type: event.type,
      actorId: event.actor.id,
      title: "New comment",
      body: `${name}: ${clip(event.excerpt ?? "")}`,
      link,
      readAt: null,
      createdAt: now,
    });
  } catch (err) {
    log.warn({ err: (err as Error).message, type: event.type }, "Notification not saved");
  }
}

/** Tells someone they have a new follower. Once per follower, however often they unfollow and follow again. Logged, never thrown. */
export async function notifyFollow(db: Database, log: FastifyBaseLogger, event: { to: ObjectId; follower: ObjectId }): Promise<void> {
  try {
    const follower = await db.users.findOne({ _id: event.follower }, { projection: { name: 1 } });
    const _id = new ObjectId();
    const title = "New follower";
    const body = `${follower?.name || "Someone"} started following you.`;
    const link = { screen: "profile" as const, id: event.follower.toHexString() };
    const res = await db.notifications.updateOne(
      { userId: event.to, type: "user.followed", actorId: event.follower },
      { $setOnInsert: { _id, title, body, link, readAt: null, createdAt: new Date() } },
      { upsert: true },
    );
    if (res.upsertedCount) void announce({ _id, userId: event.to, title, body, link });
  } catch (err) {
    log.warn({ err: (err as Error).message, type: "user.followed" }, "Notification not saved");
  }
}

/** Tells an author the Ruxstar team took their post down, and why. Logged, never thrown. */
export async function notifyPostRemoved(
  db: Database,
  log: FastifyBaseLogger,
  event: { to: ObjectId; moderator: ObjectId; postId: ObjectId; reason: string },
): Promise<void> {
  try {
    await save(db, {
      _id: new ObjectId(),
      userId: event.to,
      type: "post.removed",
      actorId: event.moderator,
      title: "Your post was removed",
      body: `${clip(event.reason, 110)} Tap to appeal.`,
      link: { screen: "appeal", id: event.postId.toHexString() },
      readAt: null,
      createdAt: new Date(),
    });
  } catch (err) {
    log.warn({ err: (err as Error).message, type: "post.removed" }, "Notification not saved");
  }
}

/**
 * Tells a vendor the Ruxstar team put one of their businesses on hold, or lifted it. A freelancer's opens their Freelancing
 * home, which many freelancers can reach without the vendor portal. Logged, never thrown.
 */
export async function notifyBusinessHold(
  db: Database,
  log: FastifyBaseLogger,
  event: { to: ObjectId; moderator: ObjectId; businessId: ObjectId; name: string; held: boolean; reason: string | null; freelance?: boolean },
): Promise<void> {
  try {
    await save(db, {
      _id: new ObjectId(),
      userId: event.to,
      type: event.held ? "business.suspended" : "business.restored",
      actorId: event.moderator,
      title: event.held ? `${clip(event.name, 40)} is on hold` : `${clip(event.name, 40)} is back`,
      body: event.held ? clip(event.reason ?? "Contact support to continue.", 140) : "Customers can see it again.",
      link: { screen: event.freelance ? "freelance" : "business", id: event.businessId.toHexString() },
      readAt: null,
      createdAt: new Date(),
    });
  } catch (err) {
    log.warn({ err: (err as Error).message, type: "business" }, "Notification not saved");
  }
}

/** Tells a vendor the Ruxstar team changed their business's details, and why. Logged, never thrown. */
export async function notifyBusinessChanged(
  db: Database,
  log: FastifyBaseLogger,
  event: { to: ObjectId; by: ObjectId; businessId: ObjectId; name: string; what: string; reason: string; freelance: boolean },
): Promise<void> {
  try {
    await save(db, {
      _id: new ObjectId(),
      userId: event.to,
      type: "business.updated",
      actorId: event.by,
      title: `Ruxstar updated ${clip(event.name, 40)}`,
      body: clip(`${event.what} changed. ${event.reason}`, 140),
      link: { screen: event.freelance ? "freelance" : "business", id: event.businessId.toHexString() },
      readAt: null,
      createdAt: new Date(),
    });
  } catch (err) {
    log.warn({ err: (err as Error).message, type: "business.updated" }, "Notification not saved");
  }
}

/**
 * Tells a shop about a new or cancelled order (`shop_order` opens it in the vendor portal), or a customer how
 * theirs is moving (`order`). Logged, never thrown.
 */
export async function notifyOrder(
  db: Database,
  log: FastifyBaseLogger,
  event: {
    to: ObjectId;
    actor: ObjectId;
    orderId: ObjectId;
    type: "order.placed" | "order.updated" | "order.design";
    /** `team`: someone working at the shop, who opens it in the Work area. */
    forShop: boolean | "team";
    title: string;
    body: string;
  },
): Promise<void> {
  try {
    await save(db, {
      _id: new ObjectId(),
      userId: event.to,
      type: event.type,
      actorId: event.actor,
      title: clip(event.title, 60),
      body: clip(event.body, 140),
      link: { screen: event.forShop === "team" ? "work_order" : event.forShop ? "shop_order" : "order", id: event.orderId.toHexString() },
      readAt: null,
      createdAt: new Date(),
    });
  } catch (err) {
    log.warn({ err: (err as Error).message, type: "order" }, "Notification not saved");
  }
}

const TEAM_MOVES: Record<string, string> = {
  accepted: "accepted",
  printing: "started printing",
  ready: "marked it ready",
  out_for_delivery: "sent it out for delivery",
  delivered: "marked it delivered",
  rejected: "turned it down",
};

/** Tells a shop's owner that someone on the team moved an order, so the owner isn't surprised by it. Logged, never thrown. */
export async function notifyTeamMove(
  db: Database,
  log: FastifyBaseLogger,
  event: { owner: ObjectId; member: ObjectId; orderId: ObjectId; orderNo: number; status: string },
): Promise<void> {
  const did = TEAM_MOVES[event.status];
  if (!did || event.owner.equals(event.member)) return;
  try {
    const member = await db.users.findOne({ _id: event.member }, { projection: { name: 1 } });
    await notifyOrder(db, log, {
      to: event.owner,
      actor: event.member,
      orderId: event.orderId,
      type: "order.updated",
      forShop: true,
      title: `Order #${event.orderNo} ${event.status === "rejected" ? "turned down" : "updated"}`,
      body: `${member?.name || "Someone on your team"} ${did}.`,
    });
  } catch (err) {
    log.warn({ err: (err as Error).message, type: "order" }, "Notification not saved");
  }
}

/** Payments in Freelancing for someone whose only businesses are freelancer ones; the vendor portal's Payments for everyone else. */
async function vendorPaymentsScreen(db: Database, userId: ObjectId): Promise<"payments" | "freelance_payments"> {
  const modules: string[] = await db.businesses.distinct("module", { ownerId: userId });
  return modules.length > 0 && modules.every((m) => m === "gigs") ? "freelance_payments" : "payments";
}

/** Tells a vendor, a freelancer or a delivery partner a withdrawal reached the bank or came back. Logged, never thrown: the payout is already settled. */
export async function notifyPayout(
  db: Database,
  log: FastifyBaseLogger,
  event: { to: ObjectId; payoutId: ObjectId; rider?: boolean; title: string; body: string },
): Promise<void> {
  try {
    await save(db, {
      _id: new ObjectId(),
      userId: event.to,
      type: "payout.updated",
      actorId: event.to,
      title: clip(event.title, 60),
      body: clip(event.body, 140),
      link: { screen: event.rider ? "delivery_earnings" : await vendorPaymentsScreen(db, event.to), id: event.payoutId.toHexString() },
      readAt: null,
      createdAt: new Date(),
    });
  } catch (err) {
    log.warn({ err: (err as Error).message, type: "payout" }, "Notification not saved");
  }
}

/**
 * Team news: an invite to the person invited (`work`), someone joining or leaving to the owner (`team`), or a removal to the person
 * removed. Logged, never thrown: the change is already saved.
 */
export async function notifyTeam(
  db: Database,
  log: FastifyBaseLogger,
  event: { to: ObjectId; actor: ObjectId; type: "team.invited" | "team.joined" | "team.ended"; title: string; body: string; link: NotificationDoc["link"] },
): Promise<void> {
  try {
    await save(db, {
      _id: new ObjectId(),
      userId: event.to,
      type: event.type,
      actorId: event.actor,
      title: clip(event.title, 60),
      body: clip(event.body, 140),
      link: event.link,
      readAt: null,
      createdAt: new Date(),
    });
  } catch (err) {
    log.warn({ err: (err as Error).message, type: event.type }, "Notification not saved");
  }
}

/**
 * Review news: a new review to the shop (`reviews`, or `work_reviews` for its team), a reply or Ruxstar's removal to the customer
 * (`order`). Logged, never thrown: the review is already saved.
 */
export async function notifyReview(
  db: Database,
  log: FastifyBaseLogger,
  event: { to: ObjectId; actor: ObjectId; type: "review.posted" | "review.replied" | "review.removed"; title: string; body: string; link: NotificationDoc["link"] },
): Promise<void> {
  try {
    await save(db, {
      _id: new ObjectId(),
      userId: event.to,
      type: event.type,
      actorId: event.actor,
      title: clip(event.title, 60),
      body: clip(event.body, 140),
      link: event.link,
      readAt: null,
      createdAt: new Date(),
    });
  } catch (err) {
    log.warn({ err: (err as Error).message, type: event.type }, "Notification not saved");
  }
}

/** Delivery news for a rider, which opens the job in the Ruxstar Delivery app. Logged, never thrown. */
export async function notifyRider(
  db: Database,
  log: FastifyBaseLogger,
  event: { to: ObjectId[]; actor: ObjectId; type: "delivery.offer" | "delivery.updated"; jobId: ObjectId; title: string; body: string },
): Promise<void> {
  if (!event.to.length) return;
  const now = new Date();
  const docs: NotificationDoc[] = event.to.map((userId) => ({
    _id: new ObjectId(),
    userId,
    type: event.type,
    actorId: event.actor,
    title: clip(event.title, 60),
    body: clip(event.body, 140),
    link: { screen: "delivery_job", id: event.jobId.toHexString() },
    readAt: null,
    createdAt: now,
  }));
  try {
    await db.notifications.insertMany(docs);
    // Waited for: the server may be paused once the request has answered, and an offer is only open for minutes.
    await Promise.all(docs.map(announce));
  } catch (err) {
    log.warn({ err: (err as Error).message, type: event.type }, "Notification not saved");
  }
}

/** Tickets, waitlist offers and changes to an event, each person with their own link. Logged, never thrown. */
export async function notifyEvent(
  db: Database,
  log: FastifyBaseLogger,
  event: { actor: ObjectId; type: "event.ticket" | "event.updated"; title: string; body: string; to: { userId: ObjectId; link: NotificationDoc["link"] }[] },
): Promise<void> {
  if (!event.to.length) return;
  const now = new Date();
  const docs: NotificationDoc[] = event.to.map(({ userId, link }) => ({
    _id: new ObjectId(),
    userId,
    type: event.type,
    actorId: event.actor,
    title: clip(event.title, 60),
    body: clip(event.body, 140),
    link,
    readAt: null,
    createdAt: now,
  }));
  try {
    await db.notifications.insertMany(docs);
    for (const doc of docs) void announce(doc);
  } catch (err) {
    log.warn({ err: (err as Error).message, type: event.type }, "Notification not saved");
  }
}

type Each<T extends NotificationDoc["type"]> = { actor: ObjectId; type: T; title: string; body: string; to: { userId: ObjectId; link: NotificationDoc["link"] }[] };

/** Turf bookings and their changes, each person with their own link. Logged, never thrown. */
export const notifyTurf = (db: Database, log: FastifyBaseLogger, event: Each<"turf.booked" | "turf.updated">) => notifyEach(db, log, event);

/** Salon and clinic appointments and their changes, each person with their own link. Logged, never thrown. */
export const notifyAppointment = (db: Database, log: FastifyBaseLogger, event: Each<"appointment.booked" | "appointment.updated">) => notifyEach(db, log, event);

/** Function hall bookings, their payments and changes, and site visits, each person with their own link. Logged, never thrown. */
export const notifyHalls = (db: Database, log: FastifyBaseLogger, event: Each<"hall.booked" | "hall.updated" | "hall.visit">) => notifyEach(db, log, event);
/** Gym memberships, renewal reminders and changes, each person with their own link. Logged, never thrown. */
export const notifyGym = (db: Database, log: FastifyBaseLogger, event: Each<"gym.joined" | "gym.reminder" | "gym.updated">) => notifyEach(db, log, event);

/** Reservations, move-ins, objections and cancellations at PGs and hostels, each person with their own link. Logged, never thrown. */
export const notifyStays = (db: Database, log: FastifyBaseLogger, event: Each<"stays.reserved" | "stays.updated">) => notifyEach(db, log, event);

/** Orders at local shops and grocery stores, their moves, cancellations and returns, each person with their own link. Logged, never thrown. */
export const notifyShop = (db: Database, log: FastifyBaseLogger, event: Each<"shop.ordered" | "shop.updated" | "grocery.ordered" | "grocery.updated">) =>
  notifyEach(db, log, event);

/** Freelance orders, deliveries, revisions, disputes and custom offers, each person with their own link. Logged, never thrown. */
export const notifyGigs = (db: Database, log: FastifyBaseLogger, event: Each<"gigs.ordered" | "gigs.updated">) => notifyEach(db, log, event);

/** Enrolments, demo classes, class changes and batch messages, each person with their own link. Logged, never thrown. */
export const notifyCoaching = (db: Database, log: FastifyBaseLogger, event: Each<"coaching.enrolled" | "coaching.updated">) => notifyEach(db, log, event);

/**
 * An institution verified, turned down, put on hold or restored, a representative checked or revoked, a student's join
 * request and its answer, a payout to it, ambassador applications and decisions, its welcome kit, and certificates.
 * Logged, never thrown.
 */
export const notifyInstitution = (
  db: Database,
  log: FastifyBaseLogger,
  event: Each<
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
  >,
) => notifyEach(db, log, event);

/**
 * Sends at most one `institution.certificate_issued` notification per record and recipient, even under retries.
 * Logged, never thrown.
 */
export async function notifyRecordIssuedOnce(
  db: Database,
  log: FastifyBaseLogger,
  event: { actor: ObjectId; userId: ObjectId; recordId: ObjectId; title: string; body: string },
): Promise<boolean> {
  const link = { screen: "certificates" as const, id: event.recordId.toHexString() };
  const title = clip(event.title, 60);
  const body = clip(event.body, 140);
  const _id = new ObjectId();
  try {
    const res = await db.notifications.updateOne(
      { userId: event.userId, type: "institution.certificate_issued", "link.id": link.id },
      { $setOnInsert: { _id, actorId: event.actor, title, body, link, readAt: null, createdAt: new Date() } },
      { upsert: true },
    );
    if (res.upsertedCount) {
      void announce({ _id, userId: event.userId, title, body, link });
      return true;
    }
    return false;
  } catch (err) {
    log.warn({ err: (err as Error).message, type: "institution.certificate_issued" }, "Notification not saved");
    return false;
  }
}

/** A club proposed to a college's representatives, their answer to the student, and a club handed to its new heads. Logged, never thrown. */
export const notifyClubs = (
  db: Database,
  log: FastifyBaseLogger,
  event: Each<"community.club_proposal" | "community.club_approved" | "community.club_rejected" | "community.club_head">,
) => notifyEach(db, log, event);

async function notifyEach(db: Database, log: FastifyBaseLogger, event: Each<NotificationDoc["type"]>): Promise<void> {
  const seen = new Set<string>();
  const to = event.to.filter(({ userId }) => !seen.has(userId.toHexString()) && seen.add(userId.toHexString()));
  if (!to.length) return;
  const now = new Date();
  const docs: NotificationDoc[] = to.map(({ userId, link }) => ({
    _id: new ObjectId(),
    userId,
    type: event.type,
    actorId: event.actor,
    title: clip(event.title, 60),
    body: clip(event.body, 140),
    link,
    readAt: null,
    createdAt: now,
  }));
  try {
    await db.notifications.insertMany(docs);
    for (const doc of docs) void announce(doc);
  } catch (err) {
    log.warn({ err: (err as Error).message, type: event.type }, "Notification not saved");
  }
}

/** Tells a customer Ruxstar answered or resolved their help ticket, which `support` opens. Logged, never thrown. */
export async function notifySupport(
  db: Database,
  log: FastifyBaseLogger,
  event: { to: ObjectId; actor: ObjectId; ticketId: ObjectId; type: "support.replied" | "support.resolved"; title: string; body: string },
): Promise<void> {
  try {
    await save(db, {
      _id: new ObjectId(),
      userId: event.to,
      type: event.type,
      actorId: event.actor,
      title: clip(event.title, 60),
      body: clip(event.body, 140),
      link: { screen: "support", id: event.ticketId.toHexString() },
      readAt: null,
      createdAt: new Date(),
    });
  } catch (err) {
    log.warn({ err: (err as Error).message, type: event.type }, "Notification not saved");
  }
}

/** Tells the Ruxstar team something is waiting too long. Logged, never thrown. */
export async function notifyLate(
  db: Database,
  log: FastifyBaseLogger,
  event: { to: ObjectId[]; title: string; body: string; link: { screen: "console_ticket" | "console_case"; id: string } },
): Promise<void> {
  for (const userId of event.to) {
    try {
      await save(db, {
        _id: new ObjectId(),
        userId,
        type: "console.late",
        actorId: userId,
        title: clip(event.title, 60),
        body: clip(event.body, 140),
        link: event.link,
        readAt: null,
        createdAt: new Date(),
      });
    } catch (err) {
      log.warn({ err: (err as Error).message, type: "console.late" }, "Notification not saved");
    }
  }
}

/** Tells a user Ruxstar reopened their locked verification, so they can fix it and send it again. Logged, never thrown. */
export async function notifyKycReopened(
  db: Database,
  log: FastifyBaseLogger,
  event: { to: ObjectId; reviewer: ObjectId; track: "base" | "delivery" },
): Promise<void> {
  try {
    await save(db, {
      _id: new ObjectId(),
      userId: event.to,
      type: "kyc.reopened",
      actorId: event.reviewer,
      title: "You can verify again",
      body: "Ruxstar reopened your verification. Fix what was asked and send it again.",
      link: { screen: "verification", id: event.track },
      readAt: null,
      createdAt: new Date(),
    });
  } catch (err) {
    log.warn({ err: (err as Error).message, type: "kyc" }, "Notification not saved");
  }
}

/** Tells everyone who asked that Ruxstar partners now deliver where they are, once each. */
export async function notifyAreaOpened(db: Database, log: FastifyBaseLogger, areas: string[], actor: ObjectId): Promise<void> {
  try {
    const waits = await db.deliveryWaits.find({}).toArray();
    for (const w of waits.filter((x) => areas.includes(x.pincode) || areas.includes(x.city.toLowerCase()))) {
      // Whoever removes it tells them, so two saves at once can't send it twice.
      if (!(await db.deliveryWaits.findOneAndDelete({ _id: w._id }))) continue;
      await save(db, {
        _id: new ObjectId(),
        userId: w._id,
        type: "delivery.updated",
        actorId: actor,
        title: clip(`Deliveries have started in ${w.city}`, 60),
        body: "Finish your delivery partner application to start getting offers.",
        link: { screen: "verification", id: "delivery" },
        readAt: null,
        createdAt: new Date(),
      });
    }
  } catch (err) {
    log.warn({ err: (err as Error).message, type: "delivery" }, "Notification not saved");
  }
}

/** Tells a user their verification was decided. Logged, never thrown: the decision is already saved. */
export async function notifyKycDecision(
  db: Database,
  log: FastifyBaseLogger,
  event: { to: ObjectId; reviewer: ObjectId; decision: "approved" | "rejected" | "locked"; reason: string | null; track?: "base" | "delivery" },
): Promise<void> {
  const delivery = event.track === "delivery";
  const [title, body] =
    event.decision === "approved"
      ? delivery
        ? ["You can deliver with Ruxstar", "Sign in to the Ruxstar Delivery app with this account to start taking orders."]
        : ["You are verified", "Your Ruxstar Card is ready and your vendor portal is open."]
      : event.decision === "locked"
        ? ["Verification is on hold", "Contact support to continue."]
        : ["Verification needs a change", clip(event.reason ?? "Open verification to see what to fix.", 140)];
  try {
    await save(db, {
      _id: new ObjectId(),
      userId: event.to,
      type: event.decision === "approved" ? "kyc.approved" : "kyc.rejected",
      actorId: event.reviewer,
      title,
      body,
      link: { screen: "verification", id: delivery ? "delivery" : "base" },
      readAt: null,
      createdAt: new Date(),
    });
  } catch (err) {
    log.warn({ err: (err as Error).message, type: "kyc" }, "Notification not saved");
  }
}
