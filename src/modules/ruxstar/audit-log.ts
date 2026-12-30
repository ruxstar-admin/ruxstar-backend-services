import type { FastifyPluginAsyncTypebox } from "@fastify/type-provider-typebox";
import { ObjectId, type Filter } from "mongodb";
import { Type, type Static } from "typebox";
import { Errors } from "../../contracts/common.js";
import { actorOf, writeAudit } from "../../platform/audit.js";
import { requireRuxstar } from "../../platform/auth.js";
import { requireDatabase } from "../../platform/context.js";
import type { AuditLogDoc } from "../../platform/db.js";
import { page } from "../../platform/envelope.js";
import { AppError } from "../../platform/errors.js";
import { findPage } from "../../platform/pagination.js";
import { AuditList, AuditQuery } from "./contracts.js";

const security: Record<string, string[]>[] = [{ bearer: [] }, { cookie: [] }];

const MAX_ROWS = 5000;
/** Quoted, and never read as a formula by a spreadsheet. */
const cell = (value: unknown) => {
  const text = value === null || value === undefined ? "" : typeof value === "string" ? value : JSON.stringify(value);
  return `"${(/^[=+\-@\t\r]/.test(text) ? `'${text}` : text).replace(/"/g, '""')}"`;
};

function matching({ module, action, actor, target, from, to }: Pick<Static<typeof AuditQuery>, "module" | "action" | "actor" | "target" | "from" | "to">): Filter<AuditLogDoc> {
  const start = from ? new Date(from) : null;
  const end = to ? new Date(to) : null;
  if (start && end && start >= end) {
    throw new AppError("VALIDATION_FAILED", "The end of the range must be after its start.", [{ path: "querystring/to", message: "Must be after from" }]);
  }
  return {
    ...(module ? { "scope.module": module } : {}),
    ...(action ? { action } : {}),
    ...(actor ? { "actor.id": new ObjectId(actor) } : {}),
    ...(target ? { "target.id": /^[0-9a-f]{24}$/.test(target) ? new ObjectId(target) : target } : {}),
    ...(start || end ? { at: { ...(start ? { $gte: start } : {}), ...(end ? { $lt: end } : {}) } } : {}),
  };
}

/** Who changed what, newest first. Entries are never edited or deleted. */
const auditLog: FastifyPluginAsyncTypebox = async (app) => {
  app.get(
    "/audit",
    {
      preHandler: requireRuxstar("audit.view"),
      schema: {
        tags: ["ruxstar"],
        summary: "The audit log",
        description:
          "Filter by module, action, who did it (`actor`, a user id) or what it was done to (`target`), and by when: " +
          "`from` and `to` are ISO 8601 times; `from` is included and `to` is not, so the next range can start where this one ends.",
        querystring: AuditQuery,
        response: { 200: AuditList, ...Errors },
        security,
      },
    },
    async (request) => {
      const db = requireDatabase(app.db);
      const { cursor, limit } = request.query;
      const filter = matching(request.query);
      const { items, nextCursor } = await findPage(db.auditLogs, { filter, sortField: "at", cursor, limit });
      const actorIds = items.flatMap((e) => (e.actor.id ? [e.actor.id] : []));
      const people = await db.users.find({ _id: { $in: actorIds } }, { projection: { name: 1, username: 1 } }).toArray();
      return page(
        request,
        items.map((e) => {
          const who = e.actor.id && people.find((p) => p._id.equals(e.actor.id!));
          return {
            id: e._id.toHexString(),
            at: e.at.toISOString(),
            actor: { id: e.actor.id?.toHexString() ?? null, kind: e.actor.kind, name: who ? (who.name ?? "") : null, username: who ? (who.username ?? "") : null },
            module: e.scope.module,
            action: e.action,
            target: { type: e.target.type, id: typeof e.target.id === "string" ? e.target.id : e.target.id.toHexString() },
            diff: e.diff,
            ip: e.ip,
          };
        }),
        nextCursor,
      );
    },
  );

  app.get(
    "/audit/export",
    {
      preHandler: requireRuxstar("audit.view"),
      schema: {
        tags: ["ruxstar"],
        summary: "The audit log as a CSV file, with the same filters",
        description: "Up to 5,000 entries; pick a shorter period for more. The download itself is recorded.",
        querystring: AuditQuery,
        response: { 200: { description: "CSV", content: { "text/csv": { schema: Type.String() } } }, ...Errors },
        security,
      },
    },
    async (request, reply) => {
      const db = requireDatabase(app.db);
      const items = await db.auditLogs.find(matching(request.query)).sort({ at: -1, _id: -1 }).limit(MAX_ROWS + 1).toArray();
      if (items.length > MAX_ROWS) throw new AppError("VALIDATION_FAILED", "That's more than 5,000 entries. Pick a shorter period.", [{ path: "querystring/to", message: "Pick a shorter period" }]);
      const people = await db.users.find({ _id: { $in: items.flatMap((e) => (e.actor.id ? [e.actor.id] : [])) } }, { projection: { name: 1 } }).toArray();
      const names = new Map(people.map((p) => [p._id.toHexString(), p.name ?? ""]));
      const { cursor: _cursor, limit: _limit, ...filters } = request.query;
      await writeAudit(db, {
        actor: actorOf(request),
        scope: { module: "ruxstar" },
        action: "audit.export",
        target: { type: "audit_log", id: "export" },
        diff: { rows: { from: null, to: items.length }, filters: { from: null, to: filters } },
        ip: request.ip,
      });
      const lines = items.map((e) =>
        [e.at.toISOString(), e.actor.id ? (names.get(e.actor.id.toHexString()) ?? "") : "Ruxstar", e.actor.kind, e.scope.module, e.action, e.target.type, String(e.target.id), e.diff, e.ip].map(cell).join(","),
      );
      return reply
        .headers({ "Content-Type": "text/csv; charset=utf-8", "Cache-Control": "private, no-store", "Content-Disposition": 'attachment; filename="ruxstar-audit-log.csv"' })
        .send(`\uFEFF${["When,Who,Role,Module,Action,Changed,Id,Details,IP address", ...lines].join("\r\n")}\r\n`);
    },
  );
};

export default auditLog;
