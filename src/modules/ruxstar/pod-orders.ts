import type { FastifyPluginAsyncTypebox } from "@fastify/type-provider-typebox";
import type { Filter } from "mongodb";
import { Errors } from "../../contracts/common.js";
import { requireRuxstar } from "../../platform/auth.js";
import { onlyMine } from "../../platform/staff-scope.js";
import { requireDatabase } from "../../platform/context.js";
import type { PodOrderDoc } from "../../platform/db.js";
import { page } from "../../platform/envelope.js";
import { findPage } from "../../platform/pagination.js";
import { PodOrderList, PodOrdersQuery } from "./contracts.js";
import { OPEN_POD_ORDERS, PAID_OR_FREE, indiaPeriods } from "./stats.js";

const security: Record<string, string[]>[] = [{ bearer: [] }, { cookie: [] }];

/** Print orders for the dashboard tiles: placed today, this week, or still under way. */
const podOrders: FastifyPluginAsyncTypebox = async (app) => {
  const db = () => requireDatabase(app.db);

  app.get(
    "/pod-orders",
    {
      preHandler: requireRuxstar("orders.view", "list"),
      schema: {
        tags: ["ruxstar"],
        summary: "Print orders, newest first",
        description: "`when` matches the print module's dashboard: placed today, placed this week, or still under way.",
        querystring: PodOrdersQuery,
        response: { 200: PodOrderList, ...Errors },
        security,
      },
    },
    async (request) => {
      const { when, cursor, limit } = request.query;
      const filter: Filter<PodOrderDoc> = {};
      if (when === "open") filter.status = { $in: [...OPEN_POD_ORDERS] };
      if (when === "today" || when === "week") {
        filter.createdAt = { $gte: indiaPeriods(new Date())[when === "today" ? "today" : "week"] };
        Object.assign(filter, PAID_OR_FREE);
      }
      Object.assign(filter, await onlyMine(request, "shopId"));
      const { items, nextCursor } = await findPage(db().podOrders, { filter, sortField: "createdAt", cursor, limit });
      return page(
        request,
        items.map((order) => ({ id: order._id.toHexString(), orderNo: order.orderNo, status: order.status, createdAt: order.createdAt.toISOString() })),
        nextCursor,
      );
    },
  );
};

export default podOrders;
