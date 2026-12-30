import type { FastifyRequest } from "fastify";
import { requireDatabase } from "../../platform/context.js";
import type { UserDoc } from "../../platform/db.js";
import { AppError } from "../../platform/errors.js";

/**
 * Everything a Ruxstar staff member can be granted. Admins have all of them; managing staff is
 * for admins only and is not on this list.
 */
export const PERMISSIONS = [
  { key: "kyc.view", label: "See verification cases" },
  { key: "kyc.review", label: "Approve and reject verification" },
  { key: "reports.view", label: "See reported posts, people and reviews" },
  { key: "reports.act", label: "Keep or remove reported posts and reviews" },
  { key: "users.view", label: "Find people and see their accounts" },
  { key: "users.manage", label: "Suspend, unlock and sign people out" },
  { key: "modules.view", label: "See module settings" },
  { key: "modules.manage", label: "Change module settings" },
  { key: "businesses.view", label: "See vendors' businesses" },
  { key: "businesses.manage", label: "Suspend and restore businesses" },
  { key: "orders.view", label: "See order problems" },
  { key: "orders.manage", label: "Refund and settle orders" },
  { key: "payouts.view", label: "See payouts and held money" },
  { key: "payouts.manage", label: "Release held money and check payouts" },
  { key: "coupons.view", label: "See coupons" },
  { key: "coupons.manage", label: "Create and change coupons" },
  { key: "support.view", label: "See help tickets" },
  { key: "support.manage", label: "Answer, assign and resolve help tickets" },
  { key: "audit.view", label: "Read the audit log" },
  { key: "approvals.decide", label: "Approve sensitive changes other staff ask for" },
  { key: "institutions.view", label: "See institutions, their representatives, shares and statements" },
  { key: "institutions.manage", label: "Verify, reject and suspend institutions and representatives, and set their share" },
] as const;

export type Permission = (typeof PERMISSIONS)[number]["key"];
const KNOWN = new Set<string>(PERMISSIONS.map((p) => p.key));
export const isPermission = (key: string): key is Permission => KNOWN.has(key);

export interface Access {
  admin: boolean;
  title: string | null;
  permissions: Permission[];
  /** Looks after the staff below them. */
  leads: boolean;
  /** Empty: every module. */
  onlyModules: string[];
  /** Lower case. Empty: all of India. */
  onlyCities: string[];
}

/** What the signed-in person may do in the console, or null when they are not on the Ruxstar team. */
export async function accessOf(request: FastifyRequest): Promise<Access | null> {
  const auth = request.auth!;
  if (auth.roles.admin) return { admin: true, title: "Admin", permissions: PERMISSIONS.map((p) => p.key), leads: true, onlyModules: [], onlyCities: [] };
  if (!auth.roles.ruxstarStaff) return null;
  const grant = await requireDatabase(request.server.db).ruxstarStaff.findOne(
    { userId: auth.userId, status: "active" },
    { projection: { title: 1, permissions: 1, leads: 1, onlyModules: 1, onlyCities: 1 } },
  );
  if (!grant) return null;
  return { admin: false, title: grant.title, permissions: grant.permissions.filter(isPermission), leads: !!grant.leads, onlyModules: grant.onlyModules ?? [], onlyCities: grant.onlyCities ?? [] };
}

/**
 * Staff act on ordinary accounts only. Nobody acts on themselves, and admins are changed only by
 * the create-admin script.
 */
export function assertCanManage(request: FastifyRequest, target: Pick<UserDoc, "_id" | "roles">): void {
  const auth = request.auth!;
  if (target._id.equals(auth.userId)) throw new AppError("FORBIDDEN", "You can't do this to your own account.");
  if (target.roles?.admin) throw new AppError("FORBIDDEN", "Admins can't be changed here.");
  if (target.roles?.ruxstarStaff && !auth.roles.admin) throw new AppError("FORBIDDEN", "Only an admin can change a Ruxstar staff account.");
}
