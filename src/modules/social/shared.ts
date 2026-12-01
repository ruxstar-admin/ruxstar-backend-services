import type { ObjectId } from "mongodb";
import type { Database, UserDoc } from "../../platform/db.js";

export { signedInIfPossible } from "../../platform/auth.js";

export type AuthorFields = Pick<UserDoc, "_id" | "name" | "username" | "avatar" | "roles" | "kyc">;
export const AUTHOR_PROJECTION = { name: 1, username: 1, avatar: 1, "roles.vendor": 1, "kyc.base": 1 } as const;

/** The public author card for each id. Deleted accounts are left out. */
export async function authorsOf(db: Database, ids: ObjectId[]) {
  const unique = [...new Map(ids.map((id) => [id.toHexString(), id])).values()];
  const users = await db.users.find({ _id: { $in: unique }, status: { $ne: "deleted" } }, { projection: AUTHOR_PROJECTION }).toArray();
  return new Map(users.map((u) => [u._id.toHexString(), authorView(u as AuthorFields)]));
}

export const authorView = (user: AuthorFields) => ({
  id: user._id.toHexString(),
  name: user.name ?? "",
  username: user.username ?? "",
  avatarUrl: user.avatar ?? null,
  vendor: Boolean(user.roles?.vendor),
  verified: user.kyc?.base === "approved",
});