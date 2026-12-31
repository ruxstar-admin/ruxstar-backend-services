import type { FastifyPluginAsyncTypebox } from "@fastify/type-provider-typebox";
import { ObjectId } from "mongodb";
import { Type } from "typebox";
import { DateTime, Envelope, Errors, ListEnvelope, ObjectIdString, PageQuery, Strict } from "../../contracts/common.js";
import { requireAuth } from "../../platform/auth.js";
import { requireDatabase } from "../../platform/context.js";
import type { AlertKind, NotificationType } from "../../platform/db.js";
import { ok, page } from "../../platform/envelope.js";
import { designView, photoLinks } from "../pod/orders.js";
import { findPage } from "../../platform/pagination.js";

const Notification = Strict({
  id: ObjectIdString,
  kind: Type.Union([Type.Literal("social"), Type.Literal("account")]),
  type: Type.Union([
    Type.Literal("post.like"),
    Type.Literal("post.comment"),
    Type.Literal("post.removed"),
    Type.Literal("post.mention"),
    Type.Literal("report.resolved"),
    Type.Literal("kyc.approved"),
    Type.Literal("kyc.rejected"),
    Type.Literal("business.suspended"),
    Type.Literal("business.restored"),
    Type.Literal("business.updated"),
    Type.Literal("order.placed"),
    Type.Literal("order.updated"),
    Type.Literal("order.design"),
    Type.Literal("user.followed"),
    Type.Literal("payout.updated"),
    Type.Literal("team.invited"),
    Type.Literal("team.joined"),
    Type.Literal("team.ended"),
    Type.Literal("review.posted"),
    Type.Literal("review.replied"),
    Type.Literal("review.removed"),
    Type.Literal("delivery.offer"),
    Type.Literal("delivery.updated"),
    Type.Literal("support.replied"),
    Type.Literal("support.resolved"),
    Type.Literal("console.late"),
    Type.Literal("kyc.reopened"),
    Type.Literal("event.ticket"),
    Type.Literal("event.updated"),
    Type.Literal("coaching.enrolled"),
    Type.Literal("coaching.updated"),
    Type.Literal("turf.booked"),
    Type.Literal("turf.updated"),
    Type.Literal("stays.reserved"),
    Type.Literal("stays.updated"),
    Type.Literal("shop.ordered"),
    Type.Literal("shop.updated"),
    Type.Literal("invoice.issued"),
    Type.Literal("gigs.ordered"),
    Type.Literal("gigs.updated"),
    Type.Literal("appointment.booked"),
    Type.Literal("appointment.updated"),
    Type.Literal("hall.booked"),
    Type.Literal("hall.updated"),
    Type.Literal("hall.visit"),
    Type.Literal("institution.verified"),
    Type.Literal("institution.rejected"),
    Type.Literal("institution.rep_verified"),
    Type.Literal("institution.rep_rejected"),
    Type.Literal("institution.student_request"),
    Type.Literal("institution.student_approved"),
    Type.Literal("institution.student_rejected"),
    Type.Literal("institution.student_correction_requested"),
    Type.Literal("institution.student_graduated"),
    Type.Literal("institution.course_end_extended"),
    Type.Literal("institution.link_expired"),
    Type.Literal("institution.suspended"),
    Type.Literal("institution.restored"),
    Type.Literal("institution.rep_revoked"),
    Type.Literal("institution.paid_out"),
    Type.Literal("institution.ambassador_applied"),
    Type.Literal("institution.ambassador_approved"),
    Type.Literal("institution.ambassador_rejected"),
    Type.Literal("institution.ambassador_removed"),
    Type.Literal("institution.welcome_kit_ready"),
    Type.Literal("institution.welcome_kit_changes"),
    Type.Literal("institution.certificate_issued"),
    Type.Literal("institution.certificate_corrected"),
    Type.Literal("institution.certificate_revoked"),
    Type.Literal("gym.joined"),
    Type.Literal("gym.reminder"),
    Type.Literal("gym.updated"),
    Type.Literal("grocery.ordered"),
    Type.Literal("grocery.updated"),
    Type.Literal("community.announcement"),
    Type.Literal("community.club_proposal"),
    Type.Literal("community.club_approved"),
    Type.Literal("community.club_rejected"),
    Type.Literal("community.club_head"),
  ]),
  title: Type.String(),
  body: Type.String(),
  link: Strict({
    screen: Type.Union(
      [
        Type.Literal("invoice"),
        Type.Literal("post"),
        Type.Literal("verification"),
        Type.Literal("business"),
        Type.Literal("order"),
        Type.Literal("shop_order"),
        Type.Literal("profile"),
        Type.Literal("payments"),
        Type.Literal("work"),
        Type.Literal("team"),
        Type.Literal("work_order"),
        Type.Literal("reviews"),
        Type.Literal("work_reviews"),
        Type.Literal("delivery_job"),
        Type.Literal("delivery_earnings"),
        Type.Literal("support"),
        Type.Literal("event"),
        Type.Literal("event_order"),
        Type.Literal("vendor_event"),
        Type.Literal("coaching_course"),
        Type.Literal("coaching_order"),
        Type.Literal("vendor_course"),
        Type.Literal("coaching_batch"),
        Type.Literal("turf_ground"),
        Type.Literal("turf_order"),
        Type.Literal("vendor_ground"),
        Type.Literal("stay_property"),
        Type.Literal("stay_order"),
        Type.Literal("vendor_property"),
        Type.Literal("store"),
        Type.Literal("store_product"),
        Type.Literal("store_order"),
        Type.Literal("vendor_store_order"),
        Type.Literal("gig"),
        Type.Literal("gig_order"),
        Type.Literal("vendor_gig_order"),
        Type.Literal("freelance"),
        Type.Literal("freelance_payments"),
        Type.Literal("salon"),
        Type.Literal("salon_order"),
        Type.Literal("vendor_salon"),
        Type.Literal("clinic"),
        Type.Literal("clinic_order"),
        Type.Literal("vendor_clinic"),
        Type.Literal("halls"),
        Type.Literal("hall_order"),
        Type.Literal("vendor_halls"),
        Type.Literal("institution"),
        Type.Literal("institution_requests"),
        Type.Literal("institution_ambassadors"),
        Type.Literal("institution_welcome_kit"),
        Type.Literal("console_institution"),
        Type.Literal("console_ticket"),
        Type.Literal("console_case"),
        Type.Literal("appeal"),
        Type.Literal("certificates"),
        Type.Literal("gym"),
        Type.Literal("gym_order"),
        Type.Literal("vendor_gym"),
        Type.Literal("grocery"),
        Type.Literal("grocery_product"),
        Type.Literal("grocery_order"),
        Type.Literal("vendor_grocery_order"),
        Type.Literal("community"),
        Type.Literal("club_proposals"),
      ],
      {
        description:
          "`invoice` opens one of your GST invoices, `verification` opens the KYC screen (`id` is the track: base or delivery), `business` one of your businesses in the vendor portal, `order` one of your print orders, `shop_order` an order to your shop in the vendor portal, `profile` someone's profile (by user id), `payments` Payments in the vendor portal (`id` is the payout), `work` the Work area (`id` is the place on the team), `team` a business's Team in the vendor portal (`id` is the business), `work_order` an order to a shop you work at, in the Work area, `reviews` a business's reviews in the vendor portal (`id` is the business), `work_reviews` the reviews of a shop you work at (`id` is the place on the team), `delivery_job` a delivery in the Ruxstar Delivery app and `delivery_earnings` Earnings in the Ruxstar Delivery app (`id` is the payout), `support` one of your help tickets, `event` an event's page, `event_order` your tickets for an event (`id` is the ticket order), `vendor_event` one of your events in the vendor portal, `coaching_course` a course's page, `coaching_order` your enrolment or demo class, `vendor_course` one of your courses in the vendor portal, `coaching_batch` a batch's classes for its owner or coaches, `turf_ground` a ground's page, `turf_order` your turf booking, `vendor_ground` a ground's board for its owner or team, `stay_property` a PG or hostel's page, `stay_order` your PG or hostel reservation, `vendor_property` a property's bed board for its owner or team, `store` a local shop's page, `store_product` one of its products, `store_order` your order at a local shop, `vendor_store_order` an order at the desk of a local shop you own or work at, `gig` a freelancer's gig, `gig_order` your freelance order, `vendor_gig_order` an order you are doing as a freelancer, `freelance` your Freelancing home (`id` is your freelancer business), `freelance_payments` Payments in Freelancing, sent instead of `payments` when all your businesses are freelancer ones (`id` is the payout); apps that don't know a screen ignore it, `salon` and `clinic` a place's page, `salon_order` and `clinic_order` your appointment, `vendor_salon` and `vendor_clinic` a place's board for its owner or team, `halls` a function hall venue's page, `hall_order` your hall booking, `vendor_halls` a venue's calendar for its owner or team (`id` is the venue), `institution` an institution's page, `institution_requests` its students' join requests for its representatives, `institution_ambassadors` its ambassador applications for its representatives, `institution_welcome_kit` its welcome kit for its representatives (`id` is the institution), `console_institution` an institution in the Ruxstar console, `certificates` your certificates on your education board (`id` is the certificate), `gym` a gym's page, `gym_order` your gym membership, `vendor_gym` a gym's desk for its owner or team, `grocery` a grocery store's page, `grocery_product` one of its products, `grocery_order` your grocery order, `vendor_grocery_order` an order at the desk of a grocery store you own or work at, `community` a community or club, `club_proposals` a college community's club proposals (`id` is the college community); `id` says which",
      },
    ),
    id: Type.String(),
  }),
  read: Type.Boolean(),
  design: Type.Optional(
    Strict(
      { orderId: ObjectIdString, pictureId: ObjectIdString, url: Type.String(), answerBy: DateTime },
      { description: "A design still waiting for your answer: POST /v1/pod/orders/{orderId}/design approves it or asks for changes" },
    ),
  ),
  createdAt: DateTime,
});

const security: Record<string, string[]>[] = [{ bearer: [] }, { cookie: [] }];
const ALERTS = ["community", "messages", "offers"] as const satisfies readonly AlertKind[];
const Preferences = Strict({
  community: Type.Boolean({ description: "Announcements and news from your communities and clubs" }),
  messages: Type.Boolean({ description: "New messages" }),
  offers: Type.Boolean({ description: "New posts and offers from people and shops you follow" }),
  orders: Type.Literal(true, { description: "Orders, bookings, payments and account notices. Always on." }),
});
const preferencesOf = (muted: AlertKind[] | undefined) => ({
  community: !muted?.includes("community"),
  messages: !muted?.includes("messages"),
  offers: !muted?.includes("offers"),
  orders: true as const,
});
const SOCIAL = new Set<NotificationType>(["post.like", "post.comment", "post.mention", "community.announcement"]);

const notifications: FastifyPluginAsyncTypebox = async (app) => {
  app.get(
    "/preferences",
    {
      preHandler: requireAuth,
      schema: {
        tags: ["notifications"],
        summary: "Which phone alerts you get",
        description: "Turning a kind off stops its alerts on your phones only: everything still shows in the app.",
        response: { 200: Envelope(Preferences), ...Errors },
        security,
      },
    },
    async (request) => {
      const user = await requireDatabase(app.db).users.findOne({ _id: request.auth!.userId }, { projection: { mutedAlerts: 1 } });
      return ok(request, preferencesOf(user?.mutedAlerts));
    },
  );

  app.patch(
    "/preferences",
    {
      preHandler: requireAuth,
      schema: {
        tags: ["notifications"],
        summary: "Turn a kind of phone alert on or off",
        body: Type.Partial(Type.Omit(Preferences, ["orders"]), { additionalProperties: false }),
        response: { 200: Envelope(Preferences), ...Errors },
        security,
      },
    },
    async (request) => {
      const users = requireDatabase(app.db).users;
      const _id = request.auth!.userId;
      const off = ALERTS.filter((k) => request.body[k] === false);
      const on = ALERTS.filter((k) => request.body[k] === true);
      if (off.length) await users.updateOne({ _id }, { $addToSet: { mutedAlerts: { $each: off } } });
      if (on.length) await users.updateOne({ _id }, { $pullAll: { mutedAlerts: on } });
      return ok(request, preferencesOf((await users.findOne({ _id }, { projection: { mutedAlerts: 1 } }))?.mutedAlerts));
    },
  );

  app.get(
    "/",
    {
      preHandler: requireAuth,
      schema: {
        tags: ["notifications"],
        summary: "Your notifications, newest first",
        description: "Kept for 90 days.",
        querystring: Strict(PageQuery),
        response: { 200: ListEnvelope(Notification), ...Errors },
        security,
      },
    },
    async (request) => {
      const db = requireDatabase(app.db);
      const { items, nextCursor } = await findPage(db.notifications, {
        filter: { userId: request.auth!.userId },
        sortField: "createdAt",
        cursor: request.query.cursor,
        limit: request.query.limit,
      });
      const asked = items.filter((n) => n.type === "order.design").map((n) => new ObjectId(n.link.id));
      const waiting = asked.length
        ? await db.podOrders.find({ _id: { $in: asked }, customerId: request.auth!.userId, status: "accepted", "designCheck.state": "sent" }).toArray()
        : [];
      const links = photoLinks(app, request);
      // Only the newest notification about an order carries its picture and buttons.
      const shown = new Set<string>();
      const designOf = (n: (typeof items)[number]) => {
        const order = n.type === "order.design" && !shown.has(n.link.id) ? waiting.find((o) => o._id.toHexString() === n.link.id) : undefined;
        const view = order && designView(order, links);
        if (!view?.picture || !view.answerBy) return {};
        shown.add(n.link.id);
        return { design: { orderId: n.link.id, pictureId: view.picture.id, url: view.picture.url, answerBy: view.answerBy } };
      };
      return page(
        request,
        items.map((n) => ({
          ...designOf(n),
          id: n._id.toHexString(),
          kind: SOCIAL.has(n.type) ? ("social" as const) : ("account" as const),
          type: n.type,
          title: n.title,
          body: n.body,
          link: n.link,
          read: n.readAt !== null,
          createdAt: n.createdAt.toISOString(),
        })),
        nextCursor,
      );
    },
  );

  app.get(
    "/unread-count",
    {
      preHandler: requireAuth,
      schema: {
        tags: ["notifications"],
        summary: "How many notifications are unread",
        response: { 200: Envelope(Strict({ count: Type.Integer() })), ...Errors },
        security,
      },
    },
    async (request) => {
      const count = await requireDatabase(app.db).notifications.countDocuments({ userId: request.auth!.userId, readAt: null }, { limit: 100 });
      return ok(request, { count });
    },
  );

  app.post(
    "/read",
    {
      preHandler: requireAuth,
      schema: {
        tags: ["notifications"],
        summary: "Mark one notification read, or all of them when no id is sent",
        body: Strict({ id: Type.Optional(ObjectIdString) }),
        response: { 200: Envelope(Strict({ done: Type.Literal(true) })), ...Errors },
        security,
      },
    },
    async (request) => {
      const { id } = request.body ?? {};
      await requireDatabase(app.db).notifications.updateMany(
        { userId: request.auth!.userId, readAt: null, ...(id ? { _id: new ObjectId(id) } : {}) },
        { $set: { readAt: new Date() } },
      );
      return ok(request, { done: true as const });
    },
  );
};

export default notifications;
