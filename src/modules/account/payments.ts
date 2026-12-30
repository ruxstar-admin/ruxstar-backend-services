import type { FastifyPluginAsyncTypebox } from "@fastify/type-provider-typebox";
import { ObjectId } from "mongodb";
import { Errors } from "../../contracts/common.js";
import { requireAuth } from "../../platform/auth.js";
import { requireDatabase } from "../../platform/context.js";
import type { HallPaymentDoc } from "../../platform/db.js";
import { ok, page } from "../../platform/envelope.js";
import { AppError } from "../../platform/errors.js";
import { DEFAULT_LIMIT, encodeCursor, findPage, MAX_LIMIT } from "../../platform/pagination.js";
import { invoiceRefs } from "../invoices/views.js";
import { refundEntries, type RefundEntry } from "../payments/refunds.js";
import { findPaid, moduleOf, orderAbout, PAID_MODULES, paymentsOf, refundExpectedBy, type AnyDoc, type PaidModule } from "../payments/registry.js";
import { PaymentList, PaymentOne, PaymentParams, PaymentsQuery, type Payment } from "./contracts.js";

const security: Record<string, string[]>[] = [{ bearer: [] }, { cookie: [] }];

/** A paid order as its customer's payment: what was paid, what came back and when the rest should. */
export function paymentView(m: PaidModule, doc: AnyDoc, now = new Date()): Payment {
  const paid = paymentsOf(doc).filter((p) => p.paidAt);
  // A hall's advance and balance are paid apart; everything else is paid once, in full.
  const amount = m.path === "payments" ? (paid as HallPaymentDoc[]).reduce((sum, p) => sum + p.amount, 0) : (doc.price as { total: number }).total;
  const refunds = (refundEntries(doc) as (RefundEntry & { kind?: string })[]).filter((r) => r.amount > 0);
  const refunded = refunds.reduce((sum, r) => sum + r.amount, 0);
  const status = refunds.some((r) => r.status === "pending") ? "refund_pending" : refunded >= amount && refunded > 0 ? "refunded" : refunded > 0 ? "part_refunded" : "paid";
  const about = orderAbout(doc, moduleOf(m, doc));
  return {
    id: doc._id.toHexString(),
    module: about.module,
    business: { id: about.business.id ?? (doc.eventId as ObjectId).toHexString(), name: about.business.name },
    order: { id: doc._id.toHexString(), orderNo: doc.orderNo, label: about.label },
    amount,
    method: paid[0]!.method ?? null,
    paidAt: paid[0]!.paidAt!.toISOString(),
    paymentId: paid[0]!.paymentId,
    status,
    refunded,
    refunds: refunds.map((r) => {
      const expectedBy = refundExpectedBy(r.at);
      return {
        id: r.refundId,
        amount: r.amount,
        kind: r.amount >= amount ? ("full" as const) : ("partial" as const),
        reason: r.reason ?? null,
        status: r.status,
        at: r.at.toISOString(),
        expectedBy: expectedBy.toISOString(),
        late: r.status === "pending" && expectedBy < now,
      };
    }),
    invoices: invoiceRefs(doc.invoices),
  };
}

/** What a customer paid, at every business, and what came back. */
const payments: FastifyPluginAsyncTypebox = async (app) => {
  const db = () => requireDatabase(app.db);

  app.get(
    "/payments",
    {
      preHandler: requireAuth,
      schema: {
        tags: ["account"],
        summary: "Your payments, newest first",
        description: "One per paid order or booking, with its refunds and invoices. Orders never paid for are left out.",
        querystring: PaymentsQuery,
        response: { 200: PaymentList, ...Errors },
        security,
      },
    },
    async (request) => {
      const { cursor, scope } = request.query;
      const limit = Math.min(request.query.limit ?? DEFAULT_LIMIT, MAX_LIMIT);
      const modules = scope === "all" ? PAID_MODULES : PAID_MODULES.filter((m) => m.key === "pod");
      // Every module is read from the same place in time, so the newest of them all are this page.
      const pages = await Promise.all(
        modules.map(async (m) => {
          const found = await findPage(m.coll(db()), { filter: { customerId: request.auth!.userId, [`${m.path}.paidAt`]: { $type: "date" } }, sortField: "createdAt", cursor, limit });
          return { more: found.nextCursor !== null, rows: found.items.map((doc) => ({ m, doc })) };
        }),
      );
      const rows = pages
        .flatMap((p) => p.rows)
        .sort((a, b) => b.doc.createdAt.getTime() - a.doc.createdAt.getTime() || (a.doc._id.toHexString() < b.doc._id.toHexString() ? 1 : -1));
      const shown = rows.slice(0, limit);
      const last = shown.at(-1);
      const more = rows.length > limit || pages.some((p) => p.more);
      return page(request, shown.map(({ m, doc }) => paymentView(m, doc)), more && last ? encodeCursor(last.doc.createdAt, last.doc._id) : null);
    },
  );

  app.get(
    "/payments/:id",
    {
      preHandler: requireAuth,
      schema: {
        tags: ["account"],
        summary: "One of your payments",
        description: "A payment has the same ID as the order or booking it paid for, of any kind.",
        params: PaymentParams,
        response: { 200: PaymentOne, ...Errors },
        security,
      },
    },
    async (request) => {
      const found = await findPaid(db(), request.auth!.userId, new ObjectId(request.params.id));
      if (!found) throw new AppError("NOT_FOUND", "Payment not found.");
      return ok(request, paymentView(found.module, found.doc));
    },
  );
};

export default payments;
