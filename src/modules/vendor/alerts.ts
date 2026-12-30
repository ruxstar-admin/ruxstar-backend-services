import type { FastifyPluginAsyncTypebox } from "@fastify/type-provider-typebox";
import { Type } from "typebox";
import { DateTime, Envelope, Errors, ObjectIdString, Strict } from "../../contracts/common.js";
import { requireDatabase } from "../../platform/context.js";
import type { NotificationDoc, NotificationType } from "../../platform/db.js";
import { ok } from "../../platform/envelope.js";
import { requireVendor } from "./businesses.js";

const security: Record<string, string[]>[] = [{ bearer: [] }, { cookie: [] }];
const MAX_ALERTS = 5;

/** Where a business's own orders and bookings open. */
const SCREENS: NotificationDoc["link"]["screen"][] = [
  "shop_order", "vendor_store_order", "vendor_grocery_order", "vendor_event", "vendor_course", "coaching_batch", "vendor_ground",
  "vendor_property", "vendor_gig_order", "vendor_salon", "vendor_clinic", "vendor_halls", "vendor_gym",
];
/** The portal already rings for these until they are accepted, so they aren't said twice. */
const RUNG: NotificationType[] = ["order.placed", "shop.ordered", "grocery.ordered"];

/** The latest bookings, changes and cancellations, from the notifications a vendor already gets. */
const alerts: FastifyPluginAsyncTypebox = async (app) => {
  app.get(
    "/alerts",
    {
      preHandler: requireVendor,
      schema: {
        tags: ["vendor"],
        summary: "The latest news about your orders and bookings, newest first, one line each",
        description: `Up to ${MAX_ALERTS}. The dashboard asks every few seconds while it is open. New orders waiting to be accepted are in GET /vendor/orders/waiting instead.`,
        response: {
          200: Envelope(
            Type.Array(
              Strict({
                id: ObjectIdString,
                type: Type.String(),
                title: Type.String(),
                body: Type.String(),
                link: Strict({ screen: Type.String(), id: Type.String() }),
                read: Type.Boolean(),
                createdAt: DateTime,
              }),
            ),
          ),
          ...Errors,
        },
        security,
      },
    },
    async (request) => {
      const list = await requireDatabase(app.db)
        .notifications.find({ userId: request.auth!.userId, "link.screen": { $in: SCREENS }, type: { $nin: RUNG } })
        .sort({ createdAt: -1, _id: -1 })
        .limit(MAX_ALERTS)
        .toArray();
      return ok(
        request,
        list.map((n) => ({ id: n._id.toHexString(), type: n.type, title: n.title, body: n.body, link: { screen: n.link.screen, id: n.link.id }, read: n.readAt !== null, createdAt: n.createdAt.toISOString() })),
      );
    },
  );
};

export default alerts;
