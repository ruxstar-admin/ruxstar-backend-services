import type { FastifyInstance, FastifyRequest } from "fastify";
import { ObjectId } from "mongodb";
import { Type } from "typebox";
import { Envelope, ObjectIdString, Strict } from "../../contracts/common.js";
import type { Database, ShopOrderDoc } from "../../platform/db.js";
import { AppError } from "../../platform/errors.js";
import { toPrivateJpeg } from "../../platform/private-photo.js";
import { photoLinks, problemPhotoKey } from "../pod/orders.js";

export const RETURN_PHOTOS_MAX = 3;
export const RETURN_PHOTO_MAX_BYTES = 8 * 1024 * 1024;

export const ReturnPhotos = Envelope(
  Strict({
    photos: Type.Array(Strict({ id: ObjectIdString, url: Type.String({ description: "Opens without signing in, for 10 minutes" }) })),
    canAdd: Type.Boolean({ description: "The customer can add another: up to 3, while the return is asked for or accepted" }),
  }),
);

const OPEN = ["requested", "approved"] as const;

/** A return's photos with short links, for whoever may see the order. */
export function returnPhotos(app: FastifyInstance, request: FastifyRequest, o: Pick<ShopOrderDoc, "_id" | "return">) {
  const photos = o.return?.photos ?? [];
  const link = photoLinks(app, request);
  return {
    photos: photos.map((p) => ({ id: p.id.toHexString(), url: link(o._id.toHexString(), p.id.toHexString()) })),
    canAdd: !!o.return && (o.return.status === "requested" || o.return.status === "approved") && photos.length < RETURN_PHOTOS_MAX,
  };
}

/** The customer adds one photo to an open return. */
export async function addReturnPhoto(app: FastifyInstance, db: Database, o: ShopOrderDoc, data: unknown): Promise<ShopOrderDoc> {
  if (!Buffer.isBuffer(data) || !data.length) throw new AppError("PHOTO_INVALID");
  if (!o.return || !OPEN.some((s) => s === o.return!.status)) throw new AppError("ORDER_STATE", "Ask for a return first. Photos can't be added once it's settled.");
  if ((o.return.photos?.length ?? 0) >= RETURN_PHOTOS_MAX) throw new AppError("CONFLICT", `Up to ${RETURN_PHOTOS_MAX} photos.`);
  const jpeg = await toPrivateJpeg(data);
  const id = new ObjectId();
  const key = problemPhotoKey(o._id, id);
  await app.printFiles.save(key, jpeg, "image/jpeg");
  const after = await db.shopOrders.findOneAndUpdate(
    { _id: o._id, "return.status": { $in: [...OPEN] }, [`return.photos.${RETURN_PHOTOS_MAX - 1}`]: { $exists: false } },
    { $push: { "return.photos": { id, key, bytes: jpeg.length } }, $set: { updatedAt: new Date() } },
    { returnDocument: "after" },
  );
  if (!after) {
    await app.printFiles.remove(key);
    throw new AppError("CONFLICT", `Up to ${RETURN_PHOTOS_MAX} photos, while the return is open.`);
  }
  return after;
}
