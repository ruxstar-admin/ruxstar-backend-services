import type { FastifyInstance } from "fastify";
import { ObjectId } from "mongodb";
import type { Database } from "../../platform/db.js";
import type { MapPoint } from "./rules.js";

const RETRY_MS = 24 * 60 * 60_000;

/**
 * Where a verified institution is, for how far each property is from it. Looked up once from its public name and address and
 * kept on it. Null when it isn't on Ruxstar or can't be found on the map.
 */
export async function campusPoint(app: FastifyInstance, db: Database, id: string): Promise<MapPoint | null> {
  const campus = await db.institutions.findOne({ _id: new ObjectId(id), status: "verified" }, { projection: { name: 1, cityName: 1, address: 1, place: 1 } });
  if (!campus) return null;
  const byName = `${campus.name}, ${campus.cityName}`;
  const of = `${byName}|${campus.address}`;
  const known = campus.place?.of === of ? campus.place : null;
  if (known && (known.point || Date.now() - known.at.getTime() < RETRY_MS)) return known.point;
  // The name finds the campus itself; the address is often only a road or an area.
  const point = (await app.geocoder.locate(byName)) ?? (await app.geocoder.locate(`${campus.address}, ${campus.cityName}`));
  await db.institutions.updateOne({ _id: campus._id, name: campus.name, address: campus.address }, { $set: { place: { point, of, at: new Date() } } });
  return point;
}
