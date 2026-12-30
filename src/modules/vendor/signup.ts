import type { FastifyPluginAsyncTypebox } from "@fastify/type-provider-typebox";
import { Type } from "typebox";
import { Envelope, Errors, Strict } from "../../contracts/common.js";
import { requireDatabase } from "../../platform/context.js";
import type { SignupDraftDoc } from "../../platform/db.js";
import { ok } from "../../platform/envelope.js";
import { requireVendor } from "./businesses.js";
import { SignupDraftBody } from "./contracts.js";

const security: Record<string, string[]>[] = [{ bearer: [] }, { cookie: [] }];
const DraftOne = Envelope(Type.Union([SignupDraftBody, Type.Null()]));

const view = ({ module, type, values }: SignupDraftDoc) => ({ module, type, values });

/** The business a vendor started adding and hasn't created yet, so they can finish it later on any device. */
const signup: FastifyPluginAsyncTypebox = async (app) => {
  const db = () => requireDatabase(app.db);

  app.get(
    "/signup-draft",
    {
      preHandler: requireVendor,
      schema: { tags: ["vendor"], summary: "The business you started adding, or null", response: { 200: DraftOne, ...Errors }, security },
    },
    async (request) => {
      const doc = await db().signupDrafts.findOne({ _id: request.auth!.userId });
      return ok(request, doc && view(doc));
    },
  );

  app.put(
    "/signup-draft",
    {
      preHandler: requireVendor,
      config: { rateLimit: { max: 120, timeWindow: 60_000 } },
      schema: {
        tags: ["vendor"],
        summary: "Save the business you're adding, to finish later",
        description: "One each, kept 90 days after the last save. It creates and publishes nothing, and agrees to nothing: the terms are agreed when the business is created, which removes this.",
        body: SignupDraftBody,
        response: { 200: DraftOne, ...Errors },
        security,
      },
    },
    async (request) => {
      const { module, type, values } = request.body;
      const doc = await db().signupDrafts.findOneAndUpdate({ _id: request.auth!.userId }, { $set: { module, type, values, updatedAt: new Date() } }, { upsert: true, returnDocument: "after" });
      return ok(request, view(doc!));
    },
  );

  app.delete(
    "/signup-draft",
    {
      preHandler: requireVendor,
      schema: { tags: ["vendor"], summary: "Forget the business you started adding", response: { 200: Envelope(Strict({ done: Type.Literal(true) })), ...Errors }, security },
    },
    async (request) => {
      await db().signupDrafts.deleteOne({ _id: request.auth!.userId });
      return ok(request, { done: true as const });
    },
  );
};

export default signup;
