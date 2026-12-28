import type { FastifyPluginAsyncTypebox } from "@fastify/type-provider-typebox";
import type { FastifyInstance } from "fastify";
import { ObjectId } from "mongodb";
import { Type } from "typebox";
import { FakeGateway } from "../../adapters/payments.js";
import { ObjectIdString, Strict } from "../../contracts/common.js";
import { requireDatabase } from "../../platform/context.js";
import type { ApptBookingDoc } from "../../platform/db.js";
import { AppError } from "../../platform/errors.js";
import { paymentPending } from "../payments/track.js";
import { escape, htmlPage, NO_STORE, payPage } from "../../platform/pay-page.js";
import { apiOrigin, checkoutToken, checkoutTokenValid, rupees, signingKey, withOrder } from "../pod/orders.js";
import { syncApptPayment } from "./orders.js";
import { whenText } from "./times.js";

const Params = Strict({ id: ObjectIdString });
const Query = Strict({ exp: Type.Integer(), back: Type.String({ maxLength: 500 }), t: Type.String({ maxLength: 100 }) });
/** Appointment links are signed apart from the other modules', so one can't stand in for another. */
const signed = (id: string) => `appointment.${id}`;

/** The checkout link for an appointment, good until its time is given back. */
export function apptCheckoutUrl(app: FastifyInstance, request: { protocol: string; host: string }, booking: ApptBookingDoc, back: string): string {
  const until = booking.holdUntil?.getTime() ?? Date.now() + 15 * 60_000;
  const exp = Math.floor(until / 1000);
  const query = new URLSearchParams({ exp: String(exp), back, t: checkoutToken(signingKey(app), signed(booking._id.toHexString()), back, exp) });
  return `${apiOrigin(app, request)}/pay/appointment/${booking._id.toHexString()}?${query.toString()}`;
}

/** The page customers pay for salon and clinic appointments on. Outside /v1, like print's: the signed token stands in for sign-in. */
const apptCheckout: FastifyPluginAsyncTypebox = async (app) => {
  const db = () => requireDatabase(app.db);
  const key = signingKey(app);

  async function booking(id: string, query: { exp: number; back: string; t: string }) {
    if (!checkoutTokenValid(key, signed(id), query.back, query.exp, query.t)) {
      throw new AppError("UNAUTHENTICATED", "This payment link has expired. Open your appointment again to pay.");
    }
    const doc = await db().apptBookings.findOne({ _id: new ObjectId(id) });
    if (!doc) throw new AppError("NOT_FOUND", "Appointment not found.");
    return doc;
  }

  app.get(
    "/pay/appointment/:id",
    { schema: { hide: true, params: Params, querystring: Query }, config: { rateLimit: { max: 60, timeWindow: 60_000 } } },
    async (request, reply) => {
      reply.headers({ ...NO_STORE, "Content-Type": "text/html; charset=utf-8" });
      const { id } = request.params;
      let doc: ApptBookingDoc;
      try {
        doc = await syncApptPayment(app, db(), await booking(id, request.query));
      } catch (err) {
        const message = err instanceof AppError ? err.message : "Something went wrong. Try again.";
        return htmlPage("Payment", `<h1>Can't open this payment</h1><p>${escape(message)}</p><a class="btn" href="${escape(request.query.back)}">Back to Ruxstar</a>`);
      }
      const next = withOrder(request.query.back, id);
      if (doc.status !== "awaiting_payment" || !doc.payment) return reply.redirect(next, 303);
      const query = new URLSearchParams({ exp: String(request.query.exp), back: request.query.back, t: request.query.t }).toString();
      return payPage(app.payments, {
        pending: paymentPending(doc.payment),
        heading: `${doc.placeName}: ${doc.services.map((s) => s.name).join(", ")}`,
        detail: `#${doc.orderNo} · ${whenText(doc.startAt, doc.endAt)} with ${doc.staffName} · ${doc.businessName}`,
        amount: rupees(doc.price.total),
        session: doc.payment.sessionId,
        check: `/pay/appointment/${id}/check?${query}`,
        test: `/pay/appointment/${id}/test?${query}`,
        next,
      });
    },
  );

  app.post(
    "/pay/appointment/:id/check",
    { schema: { hide: true, params: Params, querystring: Query }, config: { rateLimit: { max: 30, timeWindow: 60_000 } } },
    async (request, reply) => {
      reply.headers(NO_STORE);
      const doc = await syncApptPayment(app, db(), await booking(request.params.id, request.query));
      return { status: doc.status, pending: paymentPending(doc.payment), next: withOrder(request.query.back, request.params.id) };
    },
  );

  app.post(
    "/pay/appointment/:id/test",
    { schema: { hide: true, params: Params, querystring: Query }, config: { rateLimit: { max: 10, timeWindow: 60_000 } } },
    async (request, reply) => {
      reply.headers(NO_STORE);
      if (!(app.payments instanceof FakeGateway)) throw new AppError("NOT_FOUND");
      const doc = await booking(request.params.id, request.query);
      if (!doc.payment) throw new AppError("NOT_FOUND");
      app.payments.markPaid(doc.payment.gatewayOrderId);
      return { status: (await syncApptPayment(app, db(), doc)).status };
    },
  );

  app.get("/pay/appointment/:id/done", { schema: { hide: true, params: Params } }, async (request, reply) => {
    reply.headers({ ...NO_STORE, "Content-Type": "text/html; charset=utf-8" });
    const doc = await db().apptBookings.findOne({ _id: new ObjectId(request.params.id) });
    const now = doc ? await syncApptPayment(app, db(), doc) : null;
    return htmlPage(
      "Payment",
      now?.status === "confirmed"
        ? `<h1>You're booked</h1><p>${escape(now.placeName)} with ${escape(now.staffName)}. Booking #${now.orderNo}. Go back to Ruxstar for the details.</p>`
        : `<h1>Payment not finished</h1><p>Go back to Ruxstar and open your appointment to try again.</p>`,
    );
  });
};

export default apptCheckout;
