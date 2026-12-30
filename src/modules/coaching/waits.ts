import type { FastifyInstance } from "fastify";
import type { ObjectId, WithId } from "mongodb";
import type { CoachingBatchDoc, CoachingWaitDoc, Database } from "../../platform/db.js";
import { isModuleLive } from "../../platform/module-switch.js";
import { notifyCoaching } from "../notifications/notify.js";
import { hasSeats, isOpen } from "./views.js";

/**
 * Tells everyone waiting on a course that they can enrol now: for their batch once it has a place, or for the course once any
 * batch does. Each wait is removed before its alert goes, so nobody hears twice however often this runs. A place isn't held
 * for them. Waits for a batch that has started or was cancelled end quietly. Logged, never thrown.
 */
export async function tellWaiting(app: FastifyInstance, db: Database, courseId: ObjectId): Promise<number> {
  let told = 0;
  try {
    const waits = await db.coachingWaits.find({ courseId }).sort({ createdAt: 1 }).toArray();
    if (!waits.length || !(await isModuleLive(db, "coaching"))) return 0;
    const course = await db.coachingCourses.findOne({ _id: courseId, status: "live" });
    if (!course || (await db.businesses.findOne({ _id: course.businessId, suspension: { $exists: true } }, { projection: { _id: 1 } }))) return 0;
    const batches = await db.coachingBatches.find({ courseId }).toArray();
    const any = batches.filter((b) => hasSeats(b)).sort((x, y) => x.firstAt.getTime() - y.firstAt.getTime())[0];
    const openFor = (w: CoachingWaitDoc): WithId<CoachingBatchDoc> | undefined => (w.batchId ? batches.find((b) => b._id.equals(w.batchId!) && hasSeats(b)) : any);
    for (const wait of waits) {
      const batch = openFor(wait);
      if (!batch) {
        const own = wait.batchId && batches.find((b) => b._id.equals(wait.batchId!));
        if (wait.batchId && (!own || !isOpen(own))) await db.coachingWaits.deleteOne({ _id: wait._id });
        continue;
      }
      if (!(await db.coachingWaits.deleteOne({ _id: wait._id })).deletedCount) continue;
      await notifyCoaching(db, app.log, {
        actor: course.vendorId,
        type: "coaching.updated",
        title: wait.batchId ? `A place opened: ${course.title}` : `Now taking students: ${course.title}`,
        body: `${batch.name} at ${course.businessName} has ${batch.seatsLeft === 1 ? "1 seat" : `${batch.seatsLeft} seats`} left. Places go to whoever enrols first.`,
        to: [{ userId: wait.userId, link: { screen: "coaching_course", id: course._id.toHexString() } }],
      });
      told++;
    }
  } catch (err) {
    app.log.warn({ err: (err as Error).message, course: courseId.toHexString() }, "Waiting students not told");
  }
  return told;
}
