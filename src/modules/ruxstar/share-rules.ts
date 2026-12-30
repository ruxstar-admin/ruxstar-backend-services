import type { FastifyPluginAsyncTypebox } from "@fastify/type-provider-typebox";
import { MongoServerError, ObjectId, type ClientSession } from "mongodb";
import { Errors } from "../../contracts/common.js";
import { actorOf, writeAudit } from "../../platform/audit.js";
import { requireRuxstar } from "../../platform/auth.js";
import { requireDatabase } from "../../platform/context.js";
import type { BusinessModule, Database, InstitutionShareRuleDoc } from "../../platform/db.js";
import { ok, page } from "../../platform/envelope.js";
import { AppError } from "../../platform/errors.js";
import { idempotent } from "../../platform/idempotency.js";
import { findPage } from "../../platform/pagination.js";
import { peopleOf } from "../social/institution-access.js";
import {
  ShareRuleCreate,
  ShareRuleList,
  ShareRuleParams,
  ShareRulePatch,
  ShareRuleQuery,
  ShareRuleResult,
  type ShareRule,
} from "../social/institution-contracts.js";
import { placeKey } from "../social/institution-shares.js";

const security: Record<string, string[]>[] = [{ bearer: [] }, { cookie: [] }];
/** Event tickets earn no share, so there is no rule for them. */
const MODULES: BusinessModule[] = ["pod", "coaching", "stays", "turf", "shop", "gigs", "salon", "clinic", "halls", "gym", "grocery"];
const TAKEN = "There is already a rule for that. Change it instead.";

const isDuplicate = (err: unknown) => err instanceof MongoServerError && err.code === 11000;

/** A date-time from the request, or null when the bound is cleared. */
const when = (value: string | null | undefined) => (value ? new Date(value) : null);

/** The window has to open before it closes. */
function assertWindow(from: Date | null, to: Date | null) {
  if (from && to && from.getTime() >= to.getTime()) {
    throw new AppError("VALIDATION_FAILED", "The rule has to start before it ends.", [{ path: "body/effectiveTo", message: "End is not after the start" }]);
  }
}

/** The value a rule matches on, checked for its scope: a known module, an existing business, a 6-digit pincode. */
async function valueOf(db: Database, scope: InstitutionShareRuleDoc["scope"], typed: string): Promise<string> {
  const bad = (message: string) => new AppError("VALIDATION_FAILED", message, [{ path: "body/value", message }]);
  const text = typed.trim();
  if (scope === "module") {
    if (!MODULES.includes(text.toLowerCase() as BusinessModule)) throw bad(`Use one of ${MODULES.join(", ")}.`);
    return text.toLowerCase();
  }
  if (scope === "business") {
    if (!/^[0-9a-f]{24}$/i.test(text) || !(await db.businesses.findOne({ _id: new ObjectId(text.toLowerCase()) }, { projection: { _id: 1 } }))) {
      throw bad("No business has that id.");
    }
    return text.toLowerCase();
  }
  if (scope === "pincode") {
    if (!/^[1-9][0-9]{5}$/.test(text)) throw bad("Use a 6-digit pincode.");
    return text;
  }
  if (placeKey(text).length < 2) throw bad("Use at least 2 letters.");
  return placeKey(text);
}

/**
 * Share rules for every institution: the share of Ruxstar's commission by the selling business's module, the business, or
 * where it is. Each change is a new version of the rule, kept with the ones before; shares name the version that set them.
 */
const shareRules: FastifyPluginAsyncTypebox = async (app) => {
  const db = () => requireDatabase(app.db);

  async function views(rules: InstitutionShareRuleDoc[]): Promise<ShareRule[]> {
    const businessIds = rules.filter((r) => r.scope === "business").map((r) => new ObjectId(r.value));
    const [person, firsts, businesses] = await Promise.all([
      peopleOf(db(), rules.map((r) => r.by)),
      db()
        .institutionShareRules.find({ ruleId: { $in: rules.map((r) => r.ruleId) }, version: 1 }, { projection: { ruleId: 1, createdAt: 1 } })
        .toArray(),
      businessIds.length ? db().businesses.find({ _id: { $in: businessIds } }, { projection: { name: 1, module: 1 } }).toArray() : [],
    ]);
    return rules.map((r) => {
      const business = r.scope === "business" ? businesses.find((b) => b._id.toHexString() === r.value) : undefined;
      return {
        id: r.ruleId.toHexString(),
        version: r.version,
        scope: r.scope,
        value: r.value,
        label: r.label,
        business: business ? { id: business._id.toHexString(), name: business.name, module: business.module } : null,
        percent: r.percent,
        active: r.active,
        effectiveFrom: r.effectiveFrom?.toISOString() ?? null,
        effectiveTo: r.effectiveTo?.toISOString() ?? null,
        note: r.note,
        removed: r.removed,
        by: person(r.by),
        updatedAt: r.createdAt.toISOString(),
        createdAt: (firsts.find((f) => f.ruleId.equals(r.ruleId))?.createdAt ?? r.createdAt).toISOString(),
      };
    });
  }

  /** The rule as it is now, with every version newest first. */
  async function detail(ruleId: ObjectId) {
    const versions = await db().institutionShareRules.find({ ruleId }).sort({ version: -1 }).toArray();
    const latest = versions[0];
    if (!latest) throw new AppError("NOT_FOUND", "That share rule isn't here.");
    const [[view], person] = await Promise.all([views([latest]), peopleOf(db(), versions.map((v) => v.by))]);
    return {
      ...view!,
      versions: versions.map((v) => ({
        version: v.version,
        percent: v.percent,
        active: v.active,
        effectiveFrom: v.effectiveFrom?.toISOString() ?? null,
        effectiveTo: v.effectiveTo?.toISOString() ?? null,
        note: v.note,
        by: person(v.by),
        at: v.createdAt.toISOString(),
        endedAt: v.endedAt?.toISOString() ?? null,
      })),
    };
  }

  const audit = (request: Parameters<typeof actorOf>[0], action: string, ruleId: ObjectId, diff: Record<string, { from: unknown; to: unknown }>, session: ClientSession) =>
    writeAudit(db(), { actor: actorOf(request), scope: { module: "institutions" }, action, target: { type: "institution_share_rule", id: ruleId }, diff, ip: request.ip }, session);

  app.get(
    "/institution-share-rules",
    {
      preHandler: requireRuxstar("institutions.view", "people"),
      schema: {
        tags: ["ruxstar"],
        summary: "Share rules for every institution, the latest changed first",
        description: "Current rules, or removed ones with `removed`. Filter by scope.",
        querystring: ShareRuleQuery,
        response: { 200: ShareRuleList, ...Errors },
        security,
      },
    },
    async (request) => {
      const { scope, removed, cursor, limit } = request.query;
      // A removed rule's last version is the one marked removed.
      const filter = removed ? { removed: true, ...(scope ? { scope } : {}) } : { current: true, ...(scope ? { scope } : {}) };
      const { items, nextCursor } = await findPage(db().institutionShareRules, { filter, sortField: "createdAt", cursor, limit });
      return page(request, await views(items), nextCursor);
    },
  );

  app.get(
    "/institution-share-rules/:id",
    {
      preHandler: requireRuxstar("institutions.view", "people"),
      schema: {
        tags: ["ruxstar"],
        summary: "A share rule with every version of it",
        params: ShareRuleParams,
        response: { 200: ShareRuleResult, ...Errors },
        security,
      },
    },
    async (request) => ok(request, await detail(new ObjectId(request.params.id))),
  );

  app.post(
    "/institution-share-rules",
    {
      preHandler: [requireRuxstar("institutions.manage", "people"), idempotent],
      schema: {
        tags: ["ruxstar"],
        summary: "Add a share rule: the share of Ruxstar's commission on purchases from a module, a business, or a state, city or pincode",
        description:
          "Applies to every institution's share of commission released from now on, instead of its own share, when it is the most specific active rule " +
          "that matches: business, pincode, city, state, then module. Location is the selling business's; businesses without a pincode " +
          "match only state and city rules. 0% shares nothing on matching purchases. Optional effective dates limit when a release uses this version; " +
          "a share already booked keeps its percent. One rule per scope and value. Audited.",
        body: ShareRuleCreate,
        response: { 201: ShareRuleResult, ...Errors },
        security,
      },
    },
    async (request, reply) => {
      const { scope, percent, active = true } = request.body;
      const value = await valueOf(db(), scope, request.body.value);
      const effectiveFrom = when(request.body.effectiveFrom);
      const effectiveTo = when(request.body.effectiveTo);
      assertWindow(effectiveFrom, effectiveTo);
      const now = new Date();
      const doc: InstitutionShareRuleDoc = {
        _id: new ObjectId(),
        ruleId: new ObjectId(),
        version: 1,
        current: true,
        scope,
        value,
        label: request.body.value.trim(),
        percent,
        active,
        effectiveFrom,
        effectiveTo,
        note: request.body.note?.trim() || null,
        by: request.auth!.userId,
        createdAt: now,
        endedAt: null,
        endedBy: null,
        removed: false,
      };
      try {
        await db().transaction(async (session) => {
          await db().institutionShareRules.insertOne(doc, { session });
          await audit(request, "institution_share_rule.create", doc.ruleId, { rule: { from: null, to: { scope, value, percent, active } } }, session);
        });
      } catch (err) {
        if (isDuplicate(err)) throw new AppError("CONFLICT", TAKEN);
        throw err;
      }
      return reply.status(201).send(ok(request, await detail(doc.ruleId)));
    },
  );

  /** Ends the current version of a rule and, unless it is being removed, saves `next` as the new one, audited. */
  async function change(request: Parameters<typeof actorOf>[0] & { auth: { userId: ObjectId } | null }, ruleId: ObjectId, next: Partial<InstitutionShareRuleDoc> | null) {
    const before = await db().institutionShareRules.findOne({ ruleId, current: true });
    if (!before) throw new AppError("NOT_FOUND", "That share rule isn't here, or it was removed.");
    const now = new Date();
    const me = request.auth!.userId;
    await db().transaction(async (session) => {
      const ended = await db().institutionShareRules.updateOne(
        { _id: before._id, current: true },
        { $set: { current: false, endedAt: now, endedBy: me, ...(next ? {} : { removed: true }) } },
        { session },
      );
      if (!ended.modifiedCount) throw new AppError("CONFLICT", "This rule just changed. Refresh and try again.");
      if (next) {
        await db().institutionShareRules.insertOne({ ...before, ...next, _id: new ObjectId(), version: before.version + 1, current: true, by: me, createdAt: now, endedAt: null, endedBy: null }, { session });
      }
      const diff: Record<string, { from: unknown; to: unknown }> = { version: { from: before.version, to: next ? before.version + 1 : null } };
      for (const key of ["percent", "active", "note", "effectiveFrom", "effectiveTo"] as const) {
        if (next && next[key] !== undefined && next[key] !== before[key]) diff[key] = { from: before[key], to: next[key] };
      }
      await audit(request, next ? "institution_share_rule.update" : "institution_share_rule.remove", ruleId, diff, session);
    });
    return detail(ruleId);
  }

  app.patch(
    "/institution-share-rules/:id",
    {
      preHandler: [requireRuxstar("institutions.manage", "people"), idempotent],
      schema: {
        tags: ["ruxstar"],
        summary: "Change a share rule's percent, dates, switch it on or off, or change its note",
        description: "Saves a new version and keeps the one before. A share keeps the percent in force when it was booked, which is the release. Audited.",
        params: ShareRuleParams,
        body: ShareRulePatch,
        response: { 200: ShareRuleResult, ...Errors },
        security,
      },
    },
    async (request) => {
      const { percent, active, note, effectiveFrom, effectiveTo } = request.body;
      const next: Partial<InstitutionShareRuleDoc> = {
        ...(percent !== undefined ? { percent } : {}),
        ...(active !== undefined ? { active } : {}),
        ...(effectiveFrom !== undefined ? { effectiveFrom: when(effectiveFrom) } : {}),
        ...(effectiveTo !== undefined ? { effectiveTo: when(effectiveTo) } : {}),
        ...(note !== undefined ? { note: note?.trim() || null } : {}),
      };
      const before = await db().institutionShareRules.findOne({ ruleId: new ObjectId(request.params.id), current: true });
      if (!before) throw new AppError("NOT_FOUND", "That share rule isn't here, or it was removed.");
      assertWindow(next.effectiveFrom !== undefined ? next.effectiveFrom : (before.effectiveFrom ?? null), next.effectiveTo !== undefined ? next.effectiveTo : (before.effectiveTo ?? null));
      return ok(request, await change(request, new ObjectId(request.params.id), next));
    },
  );

  app.delete(
    "/institution-share-rules/:id",
    {
      preHandler: [requireRuxstar("institutions.manage", "people"), idempotent],
      schema: {
        tags: ["ruxstar"],
        summary: "Remove a share rule",
        description: "Its versions stay, for the shares they set. A new rule for the same scope and value can be added after. Audited.",
        params: ShareRuleParams,
        response: { 200: ShareRuleResult, ...Errors },
        security,
      },
    },
    async (request) => ok(request, await change(request, new ObjectId(request.params.id), null)),
  );
};

export default shareRules;
