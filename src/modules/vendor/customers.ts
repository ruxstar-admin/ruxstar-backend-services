import type { FastifyPluginAsyncTypebox } from "@fastify/type-provider-typebox";
import { ObjectId } from "mongodb";
import { Type } from "typebox";
import { Envelope, Errors, ObjectIdString, Strict } from "../../contracts/common.js";
import { requireDatabase } from "../../platform/context.js";
import { ok } from "../../platform/envelope.js";
import { requireVendor } from "./businesses.js";
import { purchasesOf } from "./purchases.js";
import { Day, daysIn, dayRange, PeriodQuery, periodOf } from "./sales.js";

const security: Record<string, string[]>[] = [{ bearer: [] }, { cookie: [] }];

const Split = { new: Type.Integer(), returning: Type.Integer() };

/** New and returning customers, as counts only. */
const customers: FastifyPluginAsyncTypebox = async (app) => {
  const db = () => requireDatabase(app.db);

  app.get(
    "/customers",
    {
      preHandler: requireVendor,
      schema: {
        tags: ["vendor"],
        summary: "How many customers were new and how many came back, for a period",
        description:
          "Each customer counts once. New: their first purchase was in the period. Returning: they had bought before it. " +
          "A purchase is one paid for and not refunded in full. For a business, only purchases there count; the total looks at all of them together, so a customer of two businesses counts once.",
        querystring: PeriodQuery,
        response: { 200: Envelope(Strict({ from: Day, to: Day, ...Split, businesses: Type.Array(Strict({ id: ObjectIdString, name: Type.String(), ...Split })) })), ...Errors },
        security,
      },
    },
    async (request) => {
      const vendorId = request.auth!.userId;
      const { from, to } = periodOf(request.query);
      daysIn(from, to);
      const range = dayRange(from, to)!;
      const only = request.query.business?.toLowerCase();
      const at = (list: Awaited<ReturnType<typeof purchasesOf>>) => (only ? list.filter((p) => p.business === only) : list);
      const now = at(await purchasesOf(db(), vendorId, { from: range.$gte!, to: range.$lt! }));
      const people = [...new Set(now.map((p) => p.customer))].map((id) => new ObjectId(id));
      const [before, shops] = await Promise.all([
        people.length ? purchasesOf(db(), vendorId, { to: range.$gte! }, people).then(at) : [],
        db().businesses.find({ ownerId: vendorId }, { projection: { name: 1 } }).toArray(),
      ]);
      const split = (business?: string) => {
        const here = (list: typeof now) => new Set(list.filter((p) => !business || p.business === business).map((p) => p.customer));
        const earlier = here(before);
        const all = [...here(now)];
        const returning = all.filter((c) => earlier.has(c)).length;
        return { new: all.length - returning, returning };
      };
      return ok(request, {
        from,
        to,
        ...split(),
        businesses: shops
          .map((b) => ({ id: b._id.toHexString(), name: b.name, ...split(b._id.toHexString()) }))
          .filter((b) => b.new + b.returning > 0),
      });
    },
  );
};

export default customers;
