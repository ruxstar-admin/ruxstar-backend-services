import type { FastifyPluginAsyncTypebox } from "@fastify/type-provider-typebox";
import type { FastifyInstance } from "fastify";
import { ObjectId } from "mongodb";
import { Type } from "typebox";
import { FakeGateway } from "../../adapters/payments.js";
import { ObjectIdString, Strict } from "../../contracts/common.js";
import { requireDatabase } from "../../platform/context.js";
import type { HallBookingDoc } from "../../platform/db.js";
import { AppError } from "../../platform/errors.js";
import { paymentPending } from "../payments/track.js";
import { escape, htmlPage, NO_STORE, payPage } from "../../platform/pay-page.js";
import { apiOrigin, checkoutToken, checkoutTokenValid, rupees, signingKey, withOrder } from "../pod/orders.js";
import { BALANCE_LINK_MS, syncHallPayment } from "./orders.js";
import { bookingWhen } from "./sessions.js";

const Params = Strict({ id: ObjectIdString });
const Query = Strict({ exp: Type.Integer(), back: Type.String({ maxLength: 500 }), t: Type.String({ maxLength: 100 }) });
/** Hall links are signed apart from the other modules', so one can't stand in for another. */
const signed = (id: string) => `hall.${id}`;

/** The payment a booking's checkout takes now: the advance while it waits, then an open balance checkout. */
function payable(b: HallBookingDoc) {
  if (b.status === "awaiting_payment") return b.payments[0] ?? null;
  if (b.status !== "confirmed" || b.startAt <= new Date()) return null;
  const open = b.payments.filter((p) => p.kind === "balance" && !p.paidAt);
  return open[open.length - 1] ?? null;
}

/** The checkout link for a booking: the advance's good until the date is given back, the balance's for an hour. */
export function hallCheckoutUrl(app: FastifyInstance, request: { protocol: string; host: string }, booking: HallBookingDoc, back: string): string {
  const until = booking.status === "awaiting_payment" ? (booking.holdUntil?.getTime() ?? Date.now() + 15 * 60_000) : Date.now() + BALANCE_LINK_MS;
  const exp = Math.floor(until / 1000);
  const query = new URLSearchParams({ exp: String(exp), back, t: checkoutToken(signingKey(app), signed(booking._id.toHexString()), back, exp) });
  return `${apiOrigin(app, request)}/pay/hall/${booking._id.toHexString()}?${query.toString()}`;
}

/** The page customers pay a hall booking's advance and balance on. Outside /v1, like print's: the signed token stands in for sign-in. */
const hallCheckout: FastifyPluginAsyncTypebox = async (app) => {
  const db = () => requireDatabase(app.db);
  const key = signingKey(app);

  async function booking(id: string, query: { exp: number; back: string; t: string }) {
    if (!checkoutTokenValid(key, signed(id), query.back, query.exp, query.t)) {
      throw new AppError("UNAUTHENTICATED", "This payment link has expired. Open your booking again to pay.");
    }
    const doc = await db().hallBookings.findOne({ _id: new ObjectId(id) });
    if (!doc) throw new AppError("NOT_FOUND", "Booking not found.");
    return doc;
  }

  app.get(
    "/pay/hall/:id",
    { schema: { hide: true, params: Params, querystring: Query }, config: { rateLimit: { max: 60, timeWindow: 60_000 } } },
    async (request, reply) => {
      reply.headers({ ...NO_STORE, "Content-Type": "text/html; charset=utf-8" });
      const { id } = request.params;
      let doc: HallBookingDoc;
      try {
        doc = await syncHallPayment(app, db(), await booking(id, request.query));
      } catch (err) {
        const message = err instanceof AppError ? err.message : "Something went wrong. Try again.";
        return htmlPage("Payment", `<h1>Can't open this payment</h1><p>${escape(message)}</p><a class="btn" href="${escape(request.query.back)}">Back to Ruxstar</a>`);
      }
      const next = withOrder(request.query.back, id);
      const payment = payable(doc);
      if (!payment) return reply.redirect(next, 303);
      const query = new URLSearchParams({ exp: String(request.query.exp), back: request.query.back, t: request.query.t }).toString();
      const what = payment.kind === "balance" ? "balance" : payment.kind === "advance" ? "advance" : "booking";
      return payPage(app.payments, {
        pending: paymentPending(payment),
        heading: `${doc.venueName}: ${doc.hallName}`,
        detail: `#${doc.orderNo} · ${bookingWhen(doc)} · ${what === "booking" ? "paid in full" : `the ${what}`} · ${doc.businessName}`,
        amount: rupees(payment.amount),
        session: payment.sessionId,
        check: `/pay/hall/${id}/check?${query}`,
        test: `/pay/hall/${id}/test?${query}`,
        next,
      });
    },
  );

  app.post(
    "/pay/hall/:id/check",
    { schema: { hide: true, params: Params, querystring: Query }, config: { rateLimit: { max: 30, timeWindow: 60_000 } } },
    async (request, reply) => {
      reply.headers(NO_STORE);
      const doc = await syncHallPayment(app, db(), await booking(request.params.id, request.query));
      return { status: doc.status, pending: doc.payments.some(paymentPending), next: withOrder(request.query.back, request.params.id) };
    },
  );

  app.post(
    "/pay/hall/:id/test",
    { schema: { hide: true, params: Params, querystring: Query }, config: { rateLimit: { max: 10, timeWindow: 60_000 } } },
    async (request, reply) => {
      reply.headers(NO_STORE);
      if (!(app.payments instanceof FakeGateway)) throw new AppError("NOT_FOUND");
      const doc = await booking(request.params.id, request.query);
      const payment = payable(doc);
      if (!payment) throw new AppError("NOT_FOUND");
      app.payments.markPaid(payment.gatewayOrderId);
      return { status: (await syncHallPayment(app, db(), doc)).status };
    },
  );

  app.get("/pay/hall/:id/done", { schema: { hide: true, params: Params } }, async (request, reply) => {
    reply.headers({ ...NO_STORE, "Content-Type": "text/html; charset=utf-8" });
    const doc = await db().hallBookings.findOne({ _id: new ObjectId(request.params.id) });
    const now = doc ? await syncHallPayment(app, db(), doc) : null;
    return htmlPage(
      "Payment",
      now?.status === "confirmed"
        ? `<h1>${now.paid >= now.price.total ? "Paid in full" : "You're booked"}</h1><p>${escape(now.hallName)} at ${escape(now.venueName)}. Booking #${now.orderNo}. Go back to Ruxstar for the details.</p>`
        : `<h1>Payment not finished</h1><p>Go back to Ruxstar and open your booking to try again.</p>`,
    );
  });
};

export default hallCheckout;
