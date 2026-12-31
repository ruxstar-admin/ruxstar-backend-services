import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { ObjectId } from "mongodb";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PERMISSIONS } from "../src/modules/ruxstar/permissions.js";
import { stamp } from "../src/platform/db.js";
import { signIn, startStack, web, type Stack } from "./helpers.js";

type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
interface Schema {
  type?: string;
  const?: unknown;
  enum?: unknown[];
  anyOf?: Schema[];
  allOf?: Schema[];
  oneOf?: Schema[];
  pattern?: string;
  format?: string;
  minimum?: number;
  minLength?: number;
  minItems?: number;
  minProperties?: number;
  items?: Schema;
  properties?: Record<string, Schema>;
  required?: string[];
}
interface Operation {
  parameters?: { in: string; name: string; required?: boolean; schema: Schema }[];
  requestBody?: { content: Record<string, { schema: Schema }> };
}
interface Route {
  method: Method;
  path: string;
  op: Operation;
}

const ALL = PERMISSIONS.map((p) => p.key);

/** One value of each shape the console's contract asks for; the first that fits a pattern is used. */
const SAMPLES = [new ObjectId().toHexString(), "2026-12-01", "2026-12", "https://ruxstar.com/x", "9876500000", "500001", "sample", "WELCOME1", "998314", "36ABCDE1234F1Z5", `pod_${new ObjectId().toHexString()}`];
/** The smallest value a schema accepts, so a request reaches the access check instead of stopping at its shape. */
function sample(s: Schema): unknown {
  if (s.const !== undefined) return s.const;
  if (s.enum) return s.enum[0];
  if (s.allOf) return Object.assign({}, ...s.allOf.map((x) => sample(x) as object));
  const any = s.anyOf ?? s.oneOf;
  if (any) return sample(any[0]!);
  if (s.type === "object") {
    const keys = s.required?.length ? s.required : Object.keys(s.properties ?? {}).slice(0, s.minProperties ?? 0);
    return Object.fromEntries(keys.map((k) => [k, sample(s.properties![k]!)]));
  }
  if (s.type === "array") return Array.from({ length: s.minItems ?? 0 }, () => sample(s.items!));
  if (s.type === "integer" || s.type === "number") return s.minimum ?? 1;
  if (s.type === "boolean") return true;
  if (s.type === "null") return null;
  if (s.format === "date-time") return "2026-12-01T00:00:00.000Z";
  if (s.format === "date") return "2026-12-01";
  if (s.pattern) return SAMPLES.find((x) => new RegExp(s.pattern!).test(x));
  return "x".repeat(Math.max(s.minLength ?? 0, 5));
}

/** Every console route, straight from the published contract, so a new one is checked without anyone adding it here. */
const { paths } = JSON.parse(readFileSync(new URL("../openapi/openapi.json", import.meta.url), "utf8")) as { paths: Record<string, Record<string, Operation>> };
const routes: Route[] = Object.entries(paths)
  .filter(([path]) => path.startsWith("/v1/ruxstar"))
  .flatMap(([path, methods]) => Object.entries(methods).map(([m, op]) => ({ method: m.toUpperCase() as Method, path, op })));

describe("every console route", () => {
  let stack: Stack;
  beforeAll(async () => {
    stack = await startStack();
  });
  afterAll(() => stack?.stop());

  function requestOf({ path, op }: Route) {
    const given = (where: string) => (op.parameters ?? []).filter((p) => p.in === where && p.required);
    const params = Object.fromEntries(given("path").map((p) => [p.name, String(sample(p.schema))]));
    const query = new URLSearchParams(given("query").map((p): [string, string] => [p.name, String(sample(p.schema))])).toString();
    const body = op.requestBody?.content["application/json"];
    return { url: path.replace(/\{(\w+)\}/g, (_, name: string) => encodeURIComponent(params[name]!)) + (query ? `?${query}` : ""), ...(body ? { payload: sample(body.schema) as object } : {}) };
  }
  async function sweep(token: string | null, only: Route[] = routes) {
    const out: { route: string; status: number }[] = [];
    for (const route of only) {
      const { method, path } = route;
      const res = await stack.app.inject({
        method,
        ...requestOf(route),
        headers: token ? web(token, method === "GET" ? {} : { "idempotency-key": randomUUID() }) : { "x-client": "web" },
      });
      out.push({ route: `${method} ${path}`, status: res.statusCode });
    }
    return out;
  }
  const not = (found: { route: string; status: number }[], ...allowed: number[]) => found.filter((f) => !allowed.includes(f.status)).map((f) => `${f.status} ${f.route}`);

  async function staff(permissions: string[], extra: object = {}) {
    const user = await signIn(stack, { ruxstarStaff: true });
    await stack.db.ruxstarStaff.insertOne({
      _id: new ObjectId(),
      userId: user.userId,
      title: "Staff",
      modules: [],
      permissions,
      grantedBy: user.userId,
      status: "active",
      ...stamp(),
      ...extra,
    } as never);
    return user;
  }

  it("asks a signed-out person to sign in", async () => {
    expect(routes.length).toBeGreaterThan(200);
    expect(not(await sweep(null), 401)).toEqual([]);
  });

  it("refuses customers and vendors", async () => {
    expect(not(await sweep((await signIn(stack)).token), 403)).toEqual([]);
    expect(not(await sweep((await signIn(stack, { vendor: true })).token), 403)).toEqual([]);
  });

  it("refuses staff without the permission, and staff whose access was taken away", async () => {
    const none = await staff([]);
    // Any active staff may open these: sections they can't see come back empty, and approvals show only the ones they asked for.
    expect(not(await sweep(none.token), 403)).toEqual([
      "200 GET /v1/ruxstar/access",
      "200 GET /v1/ruxstar/overview",
      "200 GET /v1/ruxstar/stats",
      "200 GET /v1/ruxstar/trends",
      "200 GET /v1/ruxstar/approvals",
      "404 POST /v1/ruxstar/approvals/{id}/decide",
    ]);
    const stats = await stack.app.inject({ url: "/v1/ruxstar/stats", headers: web(none.token) });
    expect(stats.json().data).toMatchObject({ people: null, money: null });
    expect(not(await sweep((await staff(ALL, { status: "revoked" })).token), 403)).toEqual([]);
  });

  it("answers an admin on every page without failing", async () => {
    const admin = await signIn(stack, { admin: true });
    expect(not(await sweep(admin.token, routes.filter((r) => r.method === "GET")), 200, 404)).toEqual([]);
  });

  it("answers staff limited to a city without failing", async () => {
    const limited = await staff(ALL, { onlyCities: ["nowhere"] });
    expect(not(await sweep(limited.token, routes.filter((r) => r.method === "GET")), 200, 403, 404)).toEqual([]);
  });
});
