import type { FastifyPluginAsyncTypebox } from "@fastify/type-provider-typebox";
import { ObjectId } from "mongodb";
import { Type, type Static } from "typebox";
import { DateTime, Envelope, Errors, ListEnvelope, ObjectIdString, Paise, Strict } from "../../contracts/common.js";
import { actorOf, writeAudit } from "../../platform/audit.js";
import { requireRuxstar } from "../../platform/auth.js";
import { requireDatabase } from "../../platform/context.js";
import { ok, page } from "../../platform/envelope.js";
import { AppError } from "../../platform/errors.js";
import { idempotent } from "../../platform/idempotency.js";
import { refundEntries, refundFailed, retryRefund, type RefundEntry } from "../payments/refunds.js";
import { moduleOf, orderAbout, PAID_MODULES, refundExpectedBy, type AnyDoc } from "../payments/registry.js";
import { BusinessModule } from "../vendor/contracts.js";

const security: Record<string, string[]>[] = [{ bearer: [] }, { cookie: [] }];
const Nullable = <T extends Parameters<typeof Type.Union>[0][number]>(schema: T, options = {}) => Type.Union([schema, Type.Null()], options);
const Status = Type.Union([Type.Literal("failed"), Type.Literal("pending"), Type.Literal("done")], {
  description: "`failed`: Cashfree turned it down, so it waits to be sent again. `pending`: on its way, checked every 10 minutes",
});

const ConsoleRefund = Strict({
  id: Type.String({ description: "The refund's own ID. It stays the same however many times it is sent" }),
  module: BusinessModule,
  order: Strict({ id: ObjectIdString, orderNo: Type.Integer(), label: Type.String() }),
  business: Type.String(),
  customer: Strict({ id: ObjectIdString, name: Type.String() }),
  amount: Paise,
  reason: Nullable(Type.String()),
  status: Status,
  attempts: Type.Integer({ description: "Times it was sent to Cashfree" }),
  lastError: Nullable(Type.String()),
  lastTriedAt: Nullable(DateTime),
  at: DateTime,
  expectedBy: DateTime,
  overdue: Type.Boolean({ description: "Later than the customer was told" }),
});
type ConsoleRefund = Static<typeof ConsoleRefund>;

const UnmatchedPayment = Strict({
  id: Type.String(),
  gatewayOrderId: Type.String(),
  type: Type.String(),
  amount: Nullable(Paise),
  count: Type.Integer({ description: "Times Cashfree sent it" }),
  firstAt: DateTime,
  lastAt: DateTime,
});

const LIMIT = 100;

/** Refunds in every module that haven't reached the customer, and payments no order has. */
const refunds: FastifyPluginAsyncTypebox = async (app) => {
  const db = () => requireDatabase(app.db);

  async function views(rows: { doc: AnyDoc; r: RefundEntry }[], module: (doc: AnyDoc) => ConsoleRefund["module"]): Promise<ConsoleRefund[]> {
    const users = await db()
      .users.find({ _id: { $in: rows.map((x) => x.doc.customerId) } }, { projection: { name: 1 } })
      .toArray();
    return rows.map(({ doc, r }) => {
      const about = orderAbout(doc, module(doc));
      const expectedBy = refundExpectedBy(r.at);
      return {
        id: r.refundId,
        module: about.module,
        order: { id: doc._id.toHexString(), orderNo: doc.orderNo, label: about.label },
        business: about.business.name,
        customer: { id: doc.customerId.toHexString(), name: users.find((u) => u._id.equals(doc.customerId))?.name ?? "Customer" },
        amount: r.amount,
        reason: r.reason ?? null,
        status: refundFailed(r) ? "failed" : r.status,
        attempts: r.tries?.count ?? 0,
        lastError: r.tries?.error ?? null,
        lastTriedAt: r.tries?.at?.toISOString() ?? null,
        at: r.at.toISOString(),
        expectedBy: expectedBy.toISOString(),
        overdue: r.status === "pending" && expectedBy.getTime() < Date.now(),
      };
    });
  }

  app.get(
    "/refunds",
    {
      preHandler: requireRuxstar("orders.view"),
      schema: {
        tags: ["ruxstar"],
        summary: "Refunds that haven't gone through, longest waiting first",
        description: "Across every module, up to 100 at a time. `failed` ones were turned down by Cashfree and wait to be sent again; `pending` ones are on their way.",
        querystring: Strict({ status: Type.Optional(Type.Union([Type.Literal("failed"), Type.Literal("pending")], { default: "failed" })) }),
        response: { 200: ListEnvelope(ConsoleRefund), ...Errors },
        security,
      },
    },
    async (request) => {
      const failed = (request.query.status ?? "failed") === "failed";
      const lists = await Promise.all(
        PAID_MODULES.map(async (m) => {
          const state = { status: "pending", "tries.failedAt": failed ? { $type: "date" } : null };
          const filter =
            m.refunds === "refunds"
              ? { "refunds.status": "pending", refunds: { $elemMatch: state } }
              : { "refund.status": "pending", "refund.tries.failedAt": state["tries.failedAt"] };
          const docs = await m.coll(db()).find(filter).sort({ updatedAt: 1 }).limit(LIMIT).toArray();
          const rows = docs.flatMap((doc) => refundEntries(doc).filter((r) => r.status === "pending" && refundFailed(r) === failed).map((r) => ({ doc, r })));
          return views(rows, (doc) => moduleOf(m, doc));
        }),
      );
      const all = lists.flat().sort((a, b) => a.at.localeCompare(b.at));
      return page(request, all.slice(0, LIMIT), null);
    },
  );

  app.post(
    "/refunds/:id/retry",
    {
      preHandler: [requireRuxstar("orders.manage"), idempotent],
      schema: {
        tags: ["ruxstar"],
        summary: "Send a refund again",
        description:
          "Cashfree is asked about the last attempt first. Only if it says that failed is a new one sent, and two people asking at once send one between them, so the customer is never refunded twice. Audited.",
        params: Strict({ id: Type.String({ pattern: "^[a-z]{2,4}_[a-f0-9]{24}(_[a-z0-9]+)?$" }) }),
        body: Strict({ module: BusinessModule }),
        response: { 200: Envelope(ConsoleRefund), ...Errors },
        security,
      },
    },
    async (request) => {
      const { id } = request.params;
      const module = request.body.module;
      const m = PAID_MODULES.find((x) => x.modules.includes(module))!;
      const doc = await m.coll(db()).findOne({ _id: new ObjectId(id.split("_")[1]) });
      if (!doc) throw new AppError("NOT_FOUND", "Refund not found.");
      const before = refundEntries(doc).find((r) => r.refundId === id);
      const after = await retryRefund(app, m.coll(db()), doc, id, `Ruxstar refund #${doc.orderNo}`);
      const r = refundEntries(after).find((x) => x.refundId === id)!;
      await writeAudit(db(), {
        actor: actorOf(request),
        scope: { module },
        action: "refund.retry",
        target: { type: "refund", id: doc._id },
        diff: {
          status: { from: before && refundFailed(before) ? "failed" : (before?.status ?? null), to: refundFailed(r) ? "failed" : r.status },
          attempts: { from: before?.tries?.count ?? 0, to: r.tries?.count ?? 0 },
        },
        ip: request.ip,
      });
      return ok(request, (await views([{ doc: after, r }], (d) => moduleOf(m, d)))[0]!);
    },
  );

  app.get(
    "/unmatched-payments",
    {
      preHandler: requireRuxstar("orders.view"),
      schema: {
        tags: ["ruxstar"],
        summary: "Payment events from Cashfree that belong to no order, newest first",
        response: { 200: ListEnvelope(UnmatchedPayment), ...Errors },
        security,
      },
    },
    async (request) => {
      const events = await db().paymentEvents.find({}).sort({ lastAt: -1 }).limit(LIMIT).toArray();
      const list = events.map((e) => ({
        id: e._id,
        gatewayOrderId: e.gatewayOrderId,
        type: e.type,
        amount: e.amount,
        count: e.count,
        firstAt: e.firstAt.toISOString(),
        lastAt: e.lastAt.toISOString(),
      }));
      return page(request, list, null);
    },
  );
};

export default refunds;
