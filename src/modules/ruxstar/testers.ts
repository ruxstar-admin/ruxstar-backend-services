import type { FastifyPluginAsyncTypebox } from "@fastify/type-provider-typebox";
import { ObjectId } from "mongodb";
import { Errors } from "../../contracts/common.js";
import { actorOf, writeAudit } from "../../platform/audit.js";
import { requireRuxstar } from "../../platform/auth.js";
import { requireDatabase } from "../../platform/context.js";
import type { ModuleSettingsDoc } from "../../platform/db.js";
import { page } from "../../platform/envelope.js";
import { AppError } from "../../platform/errors.js";
import { idempotent } from "../../platform/idempotency.js";
import { forgetModuleState } from "../../platform/module-switch.js";
import { ModuleParams, ModuleTesterList, TesterParams, type ModuleTester } from "./contracts.js";

const security: Record<string, string[]>[] = [{ bearer: [] }, { cookie: [] }];
const MAX_TESTERS = 200;

/** People who can use a switched-off module, so it can be tried on production before it opens. Staff always can. */
const testers: FastifyPluginAsyncTypebox = async (app) => {
  const db = () => requireDatabase(app.db);

  async function present(doc: ModuleSettingsDoc | null): Promise<ModuleTester[]> {
    const list = doc?.testers ?? [];
    const people = await db()
      .users.find({ _id: { $in: list.map((t) => t.userId) } }, { projection: { name: 1, username: 1, phone: 1, avatar: 1 } })
      .toArray();
    return list.map((t) => {
      const u = people.find((p) => p._id.equals(t.userId));
      return {
        user: { id: t.userId.toHexString(), name: u?.name ?? "", username: u?.username ?? "", phone: u?.phone ?? "", avatarUrl: u?.avatar ?? null },
        addedAt: t.addedAt.toISOString(),
      };
    });
  }

  app.get(
    "/modules/:module/testers",
    {
      preHandler: requireRuxstar("modules.view"),
      schema: {
        tags: ["ruxstar"],
        summary: "Who can use a module while it's switched off, besides Ruxstar staff",
        params: ModuleParams,
        response: { 200: ModuleTesterList, ...Errors },
        security,
      },
    },
    async (request) => page(request, await present(await db().moduleSettings.findOne({ module: request.params.module })), null),
  );

  app.put(
    "/modules/:module/testers/:userId",
    {
      preHandler: [requireRuxstar("modules.manage"), idempotent],
      schema: {
        tags: ["ruxstar"],
        summary: "Let someone use a module while it's switched off",
        description: `Up to ${MAX_TESTERS} people a module. Takes effect within 5 seconds; adding someone twice changes nothing.`,
        params: TesterParams,
        response: { 200: ModuleTesterList, ...Errors },
        security,
      },
    },
    async (request) => {
      const database = db();
      const { module } = request.params;
      const userId = new ObjectId(request.params.userId);
      const user = await database.users.findOne({ _id: userId }, { projection: { status: 1 } });
      if (!user || user.status === "deleted") throw new AppError("NOT_FOUND", "No account with that id.");
      const actor = actorOf(request);
      const after = await database.transaction(async (session) => {
        const before = await database.moduleSettings.findOne({ module }, { session });
        if (!before) throw new AppError("NOT_FOUND", "Module not found.");
        const list = before.testers ?? [];
        if (list.some((t) => t.userId.equals(userId))) return before;
        if (list.length >= MAX_TESTERS) throw new AppError("CONFLICT", `A module can have up to ${MAX_TESTERS} testers. Remove someone first.`);
        const now = new Date();
        const saved = await database.moduleSettings.findOneAndUpdate(
          { _id: before._id, "testers.userId": { $ne: userId } },
          { $push: { testers: { userId, addedBy: request.auth!.userId, addedAt: now } }, $set: { updatedBy: actor.id, updatedAt: now } },
          { session, returnDocument: "after" },
        );
        if (!saved) throw new AppError("CONFLICT", "The testers just changed. Try again.");
        await writeAudit(
          database,
          { actor, scope: { module }, action: "module_settings.tester_add", target: { type: "user", id: userId }, diff: { tester: { from: null, to: userId.toHexString() } }, ip: request.ip },
          session,
        );
        return saved;
      });
      forgetModuleState(module);
      return page(request, await present(after), null);
    },
  );

  app.delete(
    "/modules/:module/testers/:userId",
    {
      preHandler: [requireRuxstar("modules.manage"), idempotent],
      schema: {
        tags: ["ruxstar"],
        summary: "Stop someone using a switched-off module",
        description: "Takes effect within 5 seconds. What they booked or set up stays as it is.",
        params: TesterParams,
        response: { 200: ModuleTesterList, ...Errors },
        security,
      },
    },
    async (request) => {
      const database = db();
      const { module } = request.params;
      const userId = new ObjectId(request.params.userId);
      const actor = actorOf(request);
      const after = await database.transaction(async (session) => {
        const before = await database.moduleSettings.findOne({ module }, { session });
        if (!before) throw new AppError("NOT_FOUND", "Module not found.");
        if (!(before.testers ?? []).some((t) => t.userId.equals(userId))) return before;
        const saved = await database.moduleSettings.findOneAndUpdate(
          { _id: before._id },
          { $pull: { testers: { userId } }, $set: { updatedBy: actor.id, updatedAt: new Date() } },
          { session, returnDocument: "after" },
        );
        await writeAudit(
          database,
          { actor, scope: { module }, action: "module_settings.tester_remove", target: { type: "user", id: userId }, diff: { tester: { from: userId.toHexString(), to: null } }, ip: request.ip },
          session,
        );
        return saved;
      });
      forgetModuleState(module);
      return page(request, await present(after), null);
    },
  );
};

export default testers;
