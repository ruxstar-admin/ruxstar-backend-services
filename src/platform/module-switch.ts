import { AsyncLocalStorage } from "node:async_hooks";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { readToken, signedInIfPossible } from "./auth.js";
import { requireDatabase } from "./context.js";
import type { Database, SwitchableModule } from "./db.js";
import { AppError } from "./errors.js";
import { SWITCHABLE_MODULES } from "./indexes.js";

/** Other instances pick up a switch, or a tester added or removed, within this window. */
const CACHE_MS = 5000;
const cache = new Map<SwitchableModule, { live: boolean; testers: Set<string>; at: number }>();

/** The request being answered, so a switched-off module can still open for the person asking when they test it. */
const asking = new AsyncLocalStorage<FastifyRequest>();

declare module "fastify" {
  interface FastifyRequest {
    /** A switched-off module opened for this request's tester, so the answer must not be cached for anyone else. */
    moduleBeta: boolean;
  }
}

export function forgetModuleState(module?: SwitchableModule) {
  if (module) cache.delete(module);
  else cache.clear();
}

async function stateOf(db: Database, module: SwitchableModule) {
  const hit = cache.get(module);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit;
  const doc = await db.moduleSettings.findOne({ module }, { projection: { live: 1, testers: 1 } });
  const state = { live: doc?.live === true, testers: new Set((doc?.testers ?? []).map((t) => t.userId.toHexString())), at: Date.now() };
  cache.set(module, state);
  return state;
}

/** Live for everyone, or, while switched off, for Ruxstar staff and the module's testers when one of them is asking. */
export async function isModuleLive(db: Database, module: SwitchableModule): Promise<boolean> {
  const state = await stateOf(db, module);
  return state.live || testing(state.testers);
}

/** The switched-off modules the person asking may use as a tester. */
export async function testedModules(db: Database): Promise<SwitchableModule[]> {
  const out: SwitchableModule[] = [];
  for (const module of SWITCHABLE_MODULES) {
    const state = await stateOf(db, module);
    if (!state.live && (await testing(state.testers))) out.push(module);
  }
  return out;
}

async function testing(testers: Set<string>): Promise<boolean> {
  const request = asking.getStore();
  if (!request) return false;
  if (!request.auth && readToken(request)) await signedInIfPossible(request);
  const auth = request.auth;
  if (!auth || !(auth.roles.admin || auth.roles.ruxstarStaff || testers.has(auth.userId.toHexString()))) return false;
  request.moduleBeta = true;
  return true;
}

/** Remembers each request for `isModuleLive`, and keeps an answer a tester got out of shared caches. */
export function registerModuleSwitch(app: FastifyInstance) {
  app.decorateRequest("moduleBeta", false);
  app.addHook("onRequest", (request, _reply, done) => {
    asking.run(request, done);
  });
  app.addHook("onSend", async (request, reply, payload) => {
    if (request.moduleBeta) reply.header("cache-control", "private, no-store");
    return payload;
  });
}

/** Register on every user and vendor route of a business module. Admin routes skip it. */
export function requireModuleLive(module: SwitchableModule) {
  return async function moduleSwitch(request: FastifyRequest): Promise<void> {
    if (!(await isModuleLive(requireDatabase(request.server.db), module))) throw new AppError("MODULE_OFF");
  };
}
