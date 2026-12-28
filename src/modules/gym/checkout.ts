import type { FastifyPluginAsyncTypebox } from "@fastify/type-provider-typebox";
import type { FastifyInstance } from "fastify";
import { ObjectId } from "mongodb";
import { Type } from "typebox";
import { FakeGateway } from "../../adapters/payments.js";
import { ObjectIdString, Strict } from "../../contracts/common.js";
import { requireDatabase } from "../../platform/context.js";
import type { GymMembershipDoc } from "../../platform/db.js";
import { AppError } from "../../platform/errors.js";
import { paymentPending } from "../payments/track.js";
import { escape, htmlPage, NO_STORE, payPage } from "../../platform/pay-page.js";
import { apiOrigin, checkoutToken, checkoutTokenValid, rupees, signingKey, withOrder } from "../pod/orders.js";
import { syncGymPayment } from "./orders.js";
import { dateText } from "./rules.js";

const Params = Strict({ id: ObjectIdString });
const Query = Strict({ exp: Type.Integer(), back: Type.String({ maxLength: 500 }), t: Type.String({ maxLength: 100 }) });
/** Gym links are signed apart from the other modules', so one can't stand in for another. */
const signed = (id: string) => `gym.${id}`;

/** The checkout link for a membership, good until its hold runs out. */
export function gymCheckoutUrl(app: FastifyInstance, request: { protocol: string; host: string }, m: GymMembershipDoc, back: string): string {
  const until = m.holdUntil?.getTime() ?? Date.now() + 15 * 60_000;
  const exp = Math.floor(until / 1000);
  const query = new URLSearchParams({ exp: String(exp), back, t: checkoutToken(signingKey(app), signed(m._id.toHexString()), back, exp) });
  return `${apiOrigin(app, request)}/pay/gym/${m._id.toHexString()}?${query.toString()}`;
}

/** The page customers pay for gym memberships on. Outside /v1, like print's: the signed token stands in for sign-in. */
const gymCheckout: FastifyPluginAsyncTypebox = async (app) => {
  const db = () => requireDatabase(app.db);
  const key = signingKey(app);

  async function membership(id: string, query: { exp: number; back: string; t: string }) {
    if (!checkoutTokenValid(key, signed(id), query.back, query.exp, query.t)) {
      throw new AppError("UNAUTHENTICATED", "This payment link has expired. Open your membership again to pay.");
    }
    const doc = await db().gymMemberships.findOne({ _id: new ObjectId(id) });
    if (!doc) throw new AppError("NOT_FOUND", "Membership not found.");
    return doc;
  }

  app.get(
    "/pay/gym/:id",
    { schema: { hide: true, params: Params, querystring: Query }, config: { rateLimit: { max: 60, timeWindow: 60_000 } } },
    async (request, reply) => {
      reply.headers({ ...NO_STORE, "Content-Type": "text/html; charset=utf-8" });
      const { id } = request.params;
      let doc: GymMembershipDoc;
      try {
        doc = await syncGymPayment(app, db(), await membership(id, request.query));
      } catch (err) {
        const message = err instanceof AppError ? err.message : "Something went wrong. Try again.";
        return htmlPage("Payment", `<h1>Can't open this payment</h1><p>${escape(message)}</p><a class="btn" href="${escape(request.query.back)}">Back to Ruxstar</a>`);
      }
      const next = withOrder(request.query.back, id);
      if (doc.status !== "awaiting_payment" || !doc.payment) return reply.redirect(next, 303);
      const query = new URLSearchParams({ exp: String(request.query.exp), back: request.query.back, t: request.query.t }).toString();
      return payPage(app.payments, {
        pending: paymentPending(doc.payment),
        heading: `${doc.gymName}: ${doc.plan.label}`,
        detail: `#${doc.orderNo} · from ${dateText(doc.startDate)} to ${dateText(doc.endDate)} · ${doc.businessName}`,
        amount: rupees(doc.price.total),
        session: doc.payment.sessionId,
        check: `/pay/gym/${id}/check?${query}`,
        test: `/pay/gym/${id}/test?${query}`,
        next,
      });
    },
  );

  app.post(
    "/pay/gym/:id/check",
    { schema: { hide: true, params: Params, querystring: Query }, config: { rateLimit: { max: 30, timeWindow: 60_000 } } },
    async (request, reply) => {
      reply.headers(NO_STORE);
      const doc = await syncGymPayment(app, db(), await membership(request.params.id, request.query));
      return { status: doc.status, pending: paymentPending(doc.payment), next: withOrder(request.query.back, request.params.id) };
    },
  );

  app.post(
    "/pay/gym/:id/test",
    { schema: { hide: true, params: Params, querystring: Query }, config: { rateLimit: { max: 10, timeWindow: 60_000 } } },
    async (request, reply) => {
      reply.headers(NO_STORE);
      if (!(app.payments instanceof FakeGateway)) throw new AppError("NOT_FOUND");
      const doc = await membership(request.params.id, request.query);
      if (!doc.payment) throw new AppError("NOT_FOUND");
      app.payments.markPaid(doc.payment.gatewayOrderId);
      return { status: (await syncGymPayment(app, db(), doc)).status };
    },
  );

  app.get("/pay/gym/:id/done", { schema: { hide: true, params: Params } }, async (request, reply) => {
    reply.headers({ ...NO_STORE, "Content-Type": "text/html; charset=utf-8" });
    const doc = await db().gymMemberships.findOne({ _id: new ObjectId(request.params.id) });
    const now = doc ? await syncGymPayment(app, db(), doc) : null;
    return htmlPage(
      "Payment",
      now?.status === "confirmed"
        ? `<h1>You're in</h1><p>${escape(now.gymName)}: ${escape(now.plan.label)} from ${escape(dateText(now.startDate))}. Membership #${now.orderNo}. Go back to Ruxstar for your pass.</p>`
        : `<h1>Payment not finished</h1><p>Go back to Ruxstar and open your membership to try again.</p>`,
    );
  });
};

export default gymCheckout;
