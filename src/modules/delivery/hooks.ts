import { timingSafeEqual } from "node:crypto";
import type { FastifyPluginAsync } from "fastify";
import { requireDatabase } from "../../platform/context.js";
import { AppError } from "../../platform/errors.js";
import { followParcel, orderByAwb } from "./auto.js";

const same = (a: string, b: string) => {
  const [x, y] = [Buffer.from(a), Buffer.from(b)];
  return x.length === y.length && timingSafeEqual(x, y);
};

/**
 * Shiprocket's tracking updates. Its token is only a shared word, so an update is just a nudge: Shiprocket is asked what
 * happened before anything moves. Outside /v1, and always answered the same, as Shiprocket doesn't read the answer.
 */
export const courierHooks: FastifyPluginAsync = async (app) => {
  app.post("/webhooks/courier-updates", { schema: { hide: true }, config: { rateLimit: { max: 300, timeWindow: 60_000 } } }, async (request) => {
    const word = app.config.shiprocket?.hookToken;
    const sent = request.headers["x-api-key"];
    if (!word) throw new AppError("NOT_FOUND");
    if (typeof sent !== "string" || !same(sent, word)) throw new AppError("UNAUTHENTICATED");
    const awb = (request.body as { awb?: unknown } | null)?.awb;
    if (typeof awb === "string" && /^[A-Za-z0-9-]{4,40}$/.test(awb)) {
      const db = requireDatabase(app.db);
      const order = await orderByAwb(db, awb);
      if (order) await followParcel(app, db, order);
    }
    return { ok: true };
  });
};
