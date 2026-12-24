import type { ObjectId } from "mongodb";
import type { Database, PostDoc } from "../../platform/db.js";

type Gated = Pick<PostDoc, "_id" | "communityId" | "visibility">;

export const isMembersOnly = (post: Pick<PostDoc, "communityId" | "visibility">) => !!post.communityId && post.visibility === "members";

/**
 * The ids of those of `posts` the person can't see: members-only posts of communities they aren't a member of now, their
 * author included. Read every time, so leaving or being removed takes them away at once. One read for any number.
 */
export async function hiddenPostIds(db: Database, posts: Gated[], me: ObjectId | null): Promise<Set<string>> {
  const gated = posts.filter(isMembersOnly);
  if (!gated.length) return new Set();
  const ids = [...new Map(gated.map((p) => [p.communityId!.toHexString(), p.communityId!])).values()];
  const mine = me ? await db.communityMembers.find({ userId: me, communityId: { $in: ids } }, { projection: { communityId: 1 } }).toArray() : [];
  const inside = new Set(mine.map((m) => m.communityId.toHexString()));
  return new Set(gated.filter((p) => !inside.has(p.communityId!.toHexString())).map((p) => p._id.toHexString()));
}

export const canSeePost = async (db: Database, post: Gated, me: ObjectId | null) => !(await hiddenPostIds(db, [post], me)).size;

/** Of `people`, those who can see the post: everyone for a public one, its community's current members for a members-only one. */
export async function audienceOf(db: Database, post: Pick<PostDoc, "communityId" | "visibility">, people: ObjectId[]): Promise<ObjectId[]> {
  if (!isMembersOnly(post) || !people.length) return people;
  const members = await db.communityMembers.find({ communityId: post.communityId!, userId: { $in: people } }, { projection: { userId: 1 } }).toArray();
  const inside = new Set(members.map((m) => m.userId.toHexString()));
  return people.filter((id) => inside.has(id.toHexString()));
}
