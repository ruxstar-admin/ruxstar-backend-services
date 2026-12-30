import { ObjectId, type Filter, type WithId } from "mongodb";
import type { BusinessDoc, Database, PostDoc, PostPhoto } from "../../platform/db.js";
import { AppError } from "../../platform/errors.js";
import { isModuleLive } from "../../platform/module-switch.js";
import { escapeRegex, shopView, visibleShops } from "../pod/shops.js";
import { ratingOf } from "../reviews/reviews.js";
import { productCard } from "../shop/views.js";
import type { Offer, OfferAction, PostOffer } from "./offer-contracts.js";

/** How many of a business's items are listed at once; a search finds the rest. */
const LISTED = 60;

type Tag = NonNullable<PostDoc["tag"]>;
type Row = { business: string; offer: Offer };
type Shop = WithId<BusinessDoc>;

const photoOf = (p: PostPhoto | null | undefined) => (p ? { url: p.url, width: p.width, height: p.height } : null);
const hex = (id: ObjectId) => id.toHexString();

/** What each kind of business sells now. With `ids`, only those items; otherwise the newest, matching `q`. */
async function itemsOf(db: Database, shops: Shop[], pick: { ids?: string[]; q?: string | undefined }): Promise<Row[]> {
  const module = shops[0]!.module;
  const byId = new Map(shops.map((s) => [hex(s._id), s]));
  const businessIds = shops.map((s) => s._id);
  const wanted = pick.ids?.filter((id) => ObjectId.isValid(id)).map((id) => new ObjectId(id));
  const words = (field: string) => (pick.q ? { [field]: { $regex: escapeRegex(pick.q.trim()), $options: "i" } } : {});
  const live = <T>(field: string) =>
    ({ businessId: { $in: businessIds }, status: "live", ...(wanted ? { _id: { $in: wanted } } : {}), ...words(field) }) as Filter<T>;
  const row = (
    doc: { _id: ObjectId; businessId: ObjectId },
    page: ObjectId,
    fields: Pick<Offer, "title" | "photo" | "price" | "per" | "actions"> & { whyNot?: string | null; rating?: Offer["rating"]; mrp?: number | null; product?: Offer["product"] },
  ): Row => ({
    business: hex(doc.businessId),
    offer: {
      id: hex(doc._id),
      page: hex(page),
      mrp: null,
      rating: ratingOf(byId.get(hex(doc.businessId))!),
      product: null,
      ...fields,
      available: !fields.whyNot,
      whyNot: fields.whyNot ?? null,
    },
  });

  switch (module) {
    case "shop":
    case "grocery": {
      const products = await db.shopProducts.find(live("title")).sort({ createdAt: -1, _id: -1 }).limit(LISTED).toArray();
      return products.map((p) =>
        row(p, p._id, {
          title: p.title,
          photo: photoOf(p.photo),
          price: p.priceFrom,
          mrp: p.mrpFrom,
          per: null,
          rating: ratingOf(p),
          actions: ["buy", "cart"],
          whyNot: !p.inStock ? "Sold out" : !byId.get(hex(p.businessId))!.open ? "The shop is closed right now" : null,
          product: productCard(p),
        }),
      );
    }
    case "pod":
      return shops.flatMap((shop) => {
        const q = pick.q?.trim().toLowerCase();
        return shopView(shop)
          .catalog.filter((c) => (pick.ids ? pick.ids.includes(c.id) : !q || c.label.toLowerCase().includes(q)))
          .map((c): Row => {
            const prices = [c.basePrice, c.bw, c.color, ...c.tiers.map((t) => t.unitPrice)].filter((n): n is number => typeof n === "number" && n > 0);
            return {
              business: hex(shop._id),
              offer: {
                id: c.id,
                page: hex(shop._id),
                title: c.label,
                photo: null,
                price: prices.length ? Math.min(...prices) : null,
                mrp: null,
                per: c.pricing === "per_page" ? "page" : "unit",
                rating: ratingOf(shop),
                available: shop.open,
                whyNot: shop.open ? null : "The shop is closed right now",
                actions: ["customize"],
                product: null,
              },
            };
          });
      });
    case "coaching": {
      const courses = await db.coachingCourses.find(live("title")).sort({ publishedAt: -1 }).limit(LISTED).toArray();
      const batches = courses.length
        ? await db.coachingBatches
            .find({ courseId: { $in: courses.map((c) => c._id) }, status: "live", firstAt: { $gt: new Date() } }, { projection: { courseId: 1, fee: 1, seatsLeft: 1 } })
            .toArray()
        : [];
      return courses.map((c) => {
        const coming = batches.filter((b) => b.courseId.equals(c._id));
        const open = coming.filter((b) => b.seatsLeft > 0);
        return row(c, c._id, {
          title: c.title,
          photo: photoOf(c.photo),
          price: open.length ? Math.min(...open.map((b) => b.fee)) : null,
          per: null,
          actions: c.demo ? ["enroll", "demo"] : ["enroll"],
          whyNot: open.length ? null : coming.length ? "Every batch is full" : "No batches are open now",
        });
      });
    }
    case "stays":
      return (await db.staysProperties.find(live("name")).sort({ publishedAt: -1 }).limit(LISTED).toArray()).map((p) =>
        row(p, p._id, {
          title: p.name,
          photo: photoOf(p.photos[0]),
          price: p.priceFrom.month ?? p.priceFrom.night,
          per: p.priceFrom.month !== null ? "month" : p.priceFrom.night !== null ? "night" : null,
          actions: ["rooms"],
          whyNot: p.units.length ? null : "No rooms are open now",
        }),
      );
    case "turf":
      return (await db.turfGrounds.find(live("name")).sort({ publishedAt: -1 }).limit(LISTED).toArray()).map((g) =>
        row(g, g._id, { title: g.name, photo: photoOf(g.photos[0]), price: g.priceFrom, per: "slot", actions: ["slot"], whyNot: g.priceFrom === null ? "No courts are open now" : null }),
      );
    case "gigs":
      return (await db.gigs.find(live("title")).sort({ publishedAt: -1 }).limit(LISTED).toArray()).map((g) =>
        row(g, g._id, { title: g.title, photo: photoOf(g.photos[0]), price: g.priceFrom, per: null, rating: ratingOf(g), actions: ["hire"] }),
      );
    case "halls":
      return (await db.hallVenues.find(live("name")).sort({ publishedAt: -1 }).limit(LISTED).toArray()).map((v) =>
        row(v, v._id, { title: v.name, photo: photoOf(v.photos[0]), price: v.priceFrom, per: "session", actions: ["dates"], whyNot: v.priceFrom === null ? "No halls are open now" : null }),
      );
    case "gym":
      return (await db.gyms.find(live("name")).limit(LISTED).toArray()).map((g) => {
        const prices = g.plans.filter((p) => p.enabled).map((p) => p.price);
        return row(g, g._id, { title: g.name, photo: photoOf(g.photos[0]), price: prices.length ? Math.min(...prices) : null, per: null, actions: ["join"], whyNot: prices.length ? null : "No plans are on sale now" });
      });
    case "salon":
    case "clinic": {
      const services = await db.apptServices.find(live("name")).sort({ order: 1 }).limit(LISTED).toArray();
      const places = services.length ? await db.apptPlaces.find({ _id: { $in: services.map((s) => s.placeId) }, status: "live" }, { projection: { photos: 1 } }).toArray() : [];
      return services.flatMap((s) => {
        const place = places.find((p) => p._id.equals(s.placeId));
        return place ? [row(s, place._id, { title: s.name, photo: photoOf(place.photos[0]), price: s.price, per: null, actions: ["book"] })] : [];
      });
    }
    default:
      // Events are linked with `eventId`.
      return [];
  }
}

/** Items of several businesses, a lookup for each kind. Closed, held and switched-off businesses have none. */
async function rowsOf(db: Database, businessIds: ObjectId[], pickFor: (shops: Shop[]) => { ids?: string[]; q?: string | undefined }): Promise<Row[]> {
  if (!businessIds.length) return [];
  const shops = await db.businesses.find({ _id: { $in: businessIds }, status: "live", suspension: visibleShops.suspension! }).toArray();
  const modules = [...new Set(shops.map((s) => s.module))];
  const rows = await Promise.all(
    modules.map(async (module) => {
      if (!(await isModuleLive(db, module === "shop" ? "shop" : module))) return [];
      const mine = shops.filter((s) => s.module === module);
      return itemsOf(db, mine, pickFor(mine));
    }),
  );
  return rows.flat();
}

/** What a business sells now, for the tag picker and its owner's profile. */
export const offersOf = async (db: Database, businessId: ObjectId, q?: string) => (await rowsOf(db, [businessId], () => ({ q }))).map((r) => r.offer);

/** Each post's tagged item as it is now, by post id. One that's no longer sold is missing: the post still opens the shop. */
export async function taggedOffers(db: Database, posts: WithId<PostDoc>[]): Promise<Map<string, PostOffer>> {
  const tagged = posts.filter((p) => p.tag && p.businessId);
  const rows = await rowsOf(
    db,
    tagged.map((p) => p.businessId!),
    (shops) => ({ ids: tagged.filter((p) => shops.some((s) => s._id.equals(p.businessId!))).map((p) => p.tag!.id) }),
  );
  return new Map(
    tagged.flatMap((p) => {
      const found = rows.find((r) => r.business === hex(p.businessId!) && r.offer.id === p.tag!.id)?.offer;
      if (!found) return [];
      // A course that dropped its demo falls back to what it still offers.
      const action = found.actions.includes(p.tag!.action) ? p.tag!.action : found.actions[0]!;
      return [[hex(p._id), { ...found, action }] as const];
    }),
  );
}

/** The item and button a new post is tagged with, checked against what the business sells now. */
export async function tagFor(db: Database, businessId: ObjectId | null, asked: { id: string; action: OfferAction }): Promise<Tag> {
  const wrong = (message: string) => new AppError("VALIDATION_FAILED", message, [{ path: "body/tag", message }]);
  if (!businessId) throw wrong("Only a business post can have a product or service.");
  const found = (await rowsOf(db, [businessId], () => ({ ids: [asked.id] })))[0]?.offer;
  if (!found) throw wrong("Pick something this business sells now.");
  if (!found.actions.includes(asked.action)) throw wrong("That button doesn't work for this item. Pick another.");
  return { id: found.id, action: asked.action };
}
