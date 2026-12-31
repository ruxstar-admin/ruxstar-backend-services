import type { FastifyPluginAsyncTypebox } from "@fastify/type-provider-typebox";
import { ObjectId } from "mongodb";
import { Errors } from "../../contracts/common.js";
import { actorOf } from "../../platform/audit.js";
import { requireRuxstar } from "../../platform/auth.js";
import { requireDatabase } from "../../platform/context.js";
import { ok, page } from "../../platform/envelope.js";
import { AppError } from "../../platform/errors.js";
import { idempotent } from "../../platform/idempotency.js";
import { findPage } from "../../platform/pagination.js";
import { CouponList, CouponOne, CouponParams, StaffCouponsQuery, StaffCreateCouponBody, StaffUpdateCouponBody } from "../coupons/contracts.js";
import { checkTerms, cleanCities, couponViews, createCoupon, labelOf, normalCode, updateCoupon } from "../coupons/coupons.js";
import type { CouponDoc } from "../../platform/db.js";
import { askSecondPerson, secondPerson } from "./approvals.js";

const security: Record<string, string[]>[] = [{ bearer: [] }, { cookie: [] }];

/** Ruxstar's own coupons, which Ruxstar pays for, and a look at vendors' coupons. */
const coupons: FastifyPluginAsyncTypebox = async (app) => {
  const db = () => requireDatabase(app.db);
  const one = async (id: string) => {
    const doc = await db().coupons.findOne({ _id: new ObjectId(id) });
    if (!doc) throw new AppError("NOT_FOUND", "Coupon not found.");
    return doc;
  };
  const view = async (doc: Parameters<typeof couponViews>[1][number]) => (await couponViews(db(), [doc]))[0]!;

  const taken = async (code: string) => (await db().coupons.countDocuments({ code }, { limit: 1 })) > 0;
  /** A stored coupon's value as the request bodies write it. */
  const plain = (coupon: CouponDoc, key: string): unknown => {
    const value = coupon[key as keyof CouponDoc];
    return value instanceof Date ? value.toISOString() : (value ?? (key === "cities" ? [] : null));
  };
  const isId = (target: string) => /^[0-9a-f]{24}$/.test(target);

  // Ruxstar pays for these, so staff need a second person. `target` is the coupon, or the code of a new one.
  secondPerson.coupon = {
    permission: "coupons.manage",
    async prepare(_request, target, change) {
      const next = {
        ...change,
        ...(Array.isArray(change.cities) ? { cities: cleanCities(change.cities as string[]) } : {}),
        ...(typeof change.startsAt === "string" ? { startsAt: new Date(change.startsAt).toISOString() } : {}),
        ...(typeof change.endsAt === "string" ? { endsAt: new Date(change.endsAt).toISOString() } : {}),
      } as Record<string, unknown>;
      const at = (key: string, old: Date | null) => (next[key] === undefined ? old : next[key] === null ? null : new Date(next[key] as string));
      if (isId(target)) {
        const coupon = await one(target);
        if (coupon.fundedBy !== "ruxstar" || "code" in next) throw new AppError("FORBIDDEN", "Only the vendor can change their coupon. You can switch it off.");
        checkTerms({ ...coupon, startsAt: at("startsAt", coupon.startsAt), endsAt: at("endsAt", coupon.endsAt) });
        return { label: `Coupon ${coupon.code}`, module: "coupons", change: Object.fromEntries(Object.entries(next).filter(([key, to]) => JSON.stringify(plain(coupon, key)) !== JSON.stringify(to))) };
      }
      if (typeof next.code !== "string" || normalCode(next.code) !== target) throw new AppError("VALIDATION_FAILED", "Send the coupon's code as the target.", [{ path: "body/target", message: "The new code" }]);
      if (await taken(target)) throw new AppError("CONFLICT", "This code is already taken. Pick another.", [{ path: "body/change/code", message: "Taken" }]);
      const terms = { kind: next.kind as CouponDoc["kind"], value: next.value as number, cap: (next.cap as number | null | undefined) ?? null, startsAt: at("startsAt", null), endsAt: at("endsAt", null) };
      checkTerms(terms);
      if (terms.endsAt && terms.endsAt <= new Date()) throw new AppError("VALIDATION_FAILED", "The end must be in the future.", [{ path: "body/change/endsAt", message: "In the past" }]);
      return { label: `New coupon ${target}: ${labelOf(terms)}`, module: "coupons", change: { ...next, code: target } };
    },
    async before(target, change) {
      if (!isId(target)) return (await taken(target)) ? { code: target } : {};
      const coupon = await one(target);
      return Object.fromEntries(Object.keys(change).map((key) => [key, plain(coupon, key)]));
    },
    async apply(target, change, by) {
      if (isId(target)) await updateCoupon(db(), await one(target), { body: change, by: "staff", actor: by.actor, ip: by.ip ?? "" });
      else await createCoupon(db(), { body: change as Parameters<typeof createCoupon>[1]["body"], fundedBy: "ruxstar", vendorId: null, businessIds: [], actor: by.actor, ip: by.ip ?? "" });
    },
  };

  app.get(
    "/coupons",
    {
      preHandler: requireRuxstar("coupons.view"),
      schema: { tags: ["ruxstar"], summary: "Coupons, newest first", querystring: StaffCouponsQuery, response: { 200: CouponList, ...Errors }, security },
    },
    async (request) => {
      const { funder = "ruxstar", code, cursor, limit } = request.query;
      const { items, nextCursor } = await findPage(db().coupons, {
        filter: code ? { code: normalCode(code) } : { fundedBy: funder },
        sortField: "createdAt",
        cursor,
        limit,
      });
      return page(request, await couponViews(db(), items), nextCursor);
    },
  );

  app.post(
    "/coupons",
    {
      preHandler: [requireRuxstar("coupons.manage"), idempotent],
      schema: {
        tags: ["ruxstar"],
        summary: "Make a Ruxstar coupon",
        description:
          "It works at every print shop and Ruxstar pays for the discount: the shop's share stays as if there were no coupon. " +
          "The code and the discount can't change afterwards. Each customer can use it once unless `perCustomer` says otherwise. " +
          "Staff who aren't admins get APPROVAL_NEEDED and ask for it at /ruxstar/approvals.",
        body: StaffCreateCouponBody,
        response: { 201: CouponOne, ...Errors },
        security,
      },
    },
    async (request, reply) => {
      askSecondPerson(request);
      const doc = await createCoupon(db(), { body: request.body, fundedBy: "ruxstar", vendorId: null, businessIds: [], actor: actorOf(request), ip: request.ip });
      return reply.status(201).send(ok(request, await view(doc)));
    },
  );

  app.patch(
    "/coupons/:id",
    {
      preHandler: requireRuxstar("coupons.manage"),
      schema: {
        tags: ["ruxstar"],
        summary: "Change a coupon's dates and limits, or switch it off or on",
        description: "On a vendor's coupon only `active` can change, to stop one being misused. Send only what changes.",
        params: CouponParams,
        body: StaffUpdateCouponBody,
        response: { 200: CouponOne, ...Errors },
        security,
      },
    },
    async (request) => {
      const coupon = await one(request.params.id);
      const { active, ...rest } = request.body;
      if (coupon.fundedBy === "vendor" && Object.values(rest).some((v) => v !== undefined)) {
        throw new AppError("FORBIDDEN", "Only the vendor can change their coupon. You can switch it off.");
      }
      // Switching one off is always quick; anything else on a coupon Ruxstar pays for can cost more.
      if (coupon.fundedBy === "ruxstar" && (active !== false || Object.values(rest).some((v) => v !== undefined))) askSecondPerson(request);
      const done = await updateCoupon(db(), coupon, { body: request.body, by: "staff", actor: actorOf(request), ip: request.ip });
      return ok(request, await view(done));
    },
  );
};

export default coupons;
