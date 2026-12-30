import type { FastifyPluginAsyncTypebox } from "@fastify/type-provider-typebox";
import { ObjectId } from "mongodb";
import { Type } from "typebox";
import { Envelope, Errors, ObjectIdString, Strict } from "../../contracts/common.js";
import { requireDatabase } from "../../platform/context.js";
import { ok } from "../../platform/envelope.js";
import { lowStockOf } from "../shop/rules.js";
import { requireVendor } from "./businesses.js";
import { BusinessQuery } from "./sales.js";

const security: Record<string, string[]>[] = [{ bearer: [] }, { cookie: [] }];
const MAX_NAMED = 3;

const Named = Type.Array(Strict({ product: Type.String(), variant: Type.Union([Type.String(), Type.Null()]), left: Type.Integer() }), { description: `The first ${MAX_NAMED}, fewest left first` });

/** Products on sale that are running out, for each local shop and grocery store. */
const stock: FastifyPluginAsyncTypebox = async (app) => {
  const db = () => requireDatabase(app.db);

  app.get(
    "/stock-alerts",
    {
      preHandler: requireVendor,
      schema: {
        tags: ["vendor"],
        summary: "Shops with sizes or packs that are sold out or running low, by each shop's own low-stock number",
        description: "Products on sale only. A shop with nothing to restock isn't listed.",
        querystring: BusinessQuery,
        response: {
          200: Envelope(
            Type.Array(
              Strict({
                business: Strict({ id: ObjectIdString, name: Type.String() }),
                module: Type.Union([Type.Literal("shop"), Type.Literal("grocery")]),
                lowStockAt: Type.Integer(),
                out: Strict({ count: Type.Integer(), items: Named }),
                low: Strict({ count: Type.Integer(), items: Named }),
              }),
            ),
          ),
          ...Errors,
        },
        security,
      },
    },
    async (request) => {
      const { business } = request.query;
      const shops = await db()
        .businesses.find({ ownerId: request.auth!.userId, module: { $in: ["shop", "grocery"] }, ...(business ? { _id: new ObjectId(business) } : {}) })
        .sort({ createdAt: 1 })
        .toArray();
      const rows = await Promise.all(
        shops.map(async (shop) => {
          const at = lowStockOf(shop);
          const products = await db()
            .shopProducts.find({ businessId: shop._id, status: "live", "variants.stock": { $lte: at } }, { projection: { title: 1, variants: 1 } })
            .toArray();
          const variants = products
            .flatMap((p) => p.variants.map((v) => ({ product: p.title, variant: v.pack ? `${v.pack.quantity} ${v.pack.unit}` : v.values.join(" · ") || null, left: v.stock })))
            .filter((v) => v.left <= at)
            .sort((a, b) => a.left - b.left);
          const part = (list: typeof variants) => ({ count: list.length, items: list.slice(0, MAX_NAMED) });
          return {
            business: { id: shop._id.toHexString(), name: shop.name },
            module: shop.module === "grocery" ? ("grocery" as const) : ("shop" as const),
            lowStockAt: at,
            out: part(variants.filter((v) => v.left <= 0)),
            low: part(variants.filter((v) => v.left > 0)),
          };
        }),
      );
      return ok(request, rows.filter((r) => r.out.count + r.low.count > 0));
    },
  );
};

export default stock;
