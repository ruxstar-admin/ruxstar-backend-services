import { ObjectId, type ClientSession } from "mongodb";
import type {
  ApptBookingDoc,
  BusinessDoc,
  CoachingOrderDoc,
  Database,
  EventOrderDoc,
  GigOrderDoc,
  GstModule,
  GymMembershipDoc,
  GstRules,
  GstSeller,
  HallBookingDoc,
  HallPaymentDoc,
  InvoiceDoc,
  InvoiceKind,
  InvoiceLineDoc,
  InvoiceParty,
  InvoiceRefDoc,
  PodOrderDoc,
  ShopOrderDoc,
  StayReservationDoc,
  TurfBookingDoc,
} from "../../platform/db.js";
import { stamp } from "../../platform/db.js";
import { clip } from "../notifications/notify.js";
import { supplyPartOf } from "../halls/rules.js";
import { bookingWhen } from "../halls/sessions.js";
import { allocate } from "../turf/rules.js";
import { whenText } from "../turf/slots.js";
import { bpsAt, financialYear, gstRules, gstSeller, nextInvoiceNumber, rateFor, STATE_CODES, stateOfGstin, stateOfPlace, taxOf } from "./gst.js";

type Issuer = InvoiceDoc["issuer"];
type SourceType = InvoiceDoc["source"]["type"];

const PREFIX: Record<Issuer, Record<InvoiceKind, string>> = {
  vendor: { tax_invoice: "INV", bill_of_supply: "BOS", credit_note: "CN" },
  ruxstar: { tax_invoice: "RXI", bill_of_supply: "RXB", credit_note: "RXC" },
};

/** A line before tax: `value` is what was charged for it, tax included. */
interface DraftLine {
  description: string;
  code: string;
  codeKind: "hsn" | "sac";
  quantity: number;
  unitPrice: number;
  discount: number;
  value: number;
  rateBps: number;
}

interface Context {
  module: GstModule;
  source: InvoiceDoc["source"];
  business: BusinessDoc | null;
  businessId: ObjectId;
  businessName: string;
  vendorId: ObjectId | null;
  /** The seller when there is no business: a community running an event. */
  seller?: InvoiceParty;
  customerId: ObjectId;
  buyer: InvoiceParty;
  /** Where the goods or service are supplied; null for the seller's own state. */
  supplyState: string | null;
  /** Where Ruxstar's fee is supplied: the buyer's state when known. */
  feeState: string | null;
  lines: (rules: GstRules) => DraftLine[];
  platformFee: number;
  /** A Ruxstar coupon: the customer paid this much less and Ruxstar paid it to the seller. */
  ruxstarDiscount: number;
  /** An order paid in parts gets a sale invoice for each; every part after the first is keyed by this. */
  part?: string;
}

const party = (p: Omit<InvoiceParty, "stateCode">): InvoiceParty => ({ ...p, stateCode: p.state ? (STATE_CODES[p.state] ?? null) : null });

function addressOf(location: BusinessDoc["location"]): string | null {
  if (!location) return null;
  const parts = [location.doorNo, location.building, location.street, location.area, location.city].filter(Boolean);
  return `${parts.join(", ")}${location.pincode ? ` ${location.pincode}` : ""}, ${location.state}`;
}

function vendorParty(business: BusinessDoc | null, name: string): InvoiceParty {
  const gstin = business?.gstin?.number ?? null;
  return party({
    name,
    legalName: business?.gstin?.legalName ?? null,
    gstin,
    address: addressOf(business?.location ?? null),
    state: stateOfGstin(gstin) ?? business?.location?.state ?? null,
  });
}

function ruxstarParty(seller: GstSeller): InvoiceParty {
  const a = seller.address;
  return party({
    name: seller.tradeName,
    legalName: seller.legalName,
    gstin: seller.gstin,
    address: a ? `${a.line}, ${a.city} ${a.pincode}, ${a.state}` : null,
    state: stateOfGstin(seller.gstin) ?? a?.state ?? null,
  });
}

/** In the seller's own state, or when either side's state isn't known: CGST and SGST. Across states: IGST. */
function supplyOf(seller: InvoiceParty, state: string | null) {
  const place = state ?? seller.state;
  const code = place ? (STATE_CODES[place] ?? null) : null;
  return {
    placeOfSupply: place && code ? { state: place, code } : null,
    supply: seller.stateCode && code && seller.stateCode !== code ? ("inter" as const) : ("intra" as const),
  };
}

function taxedLines(drafts: DraftLine[], kind: InvoiceKind, supply: "intra" | "inter"): InvoiceLineDoc[] {
  return drafts.map(({ value, ...line }) => {
    const rateBps = kind === "bill_of_supply" ? 0 : line.rateBps;
    return { ...line, rateBps, ...taxOf(value, rateBps, supply) };
  });
}

function totalsOf(lines: InvoiceLineDoc[], ruxstarDiscount: number): InvoiceDoc["totals"] {
  const sum = (field: "taxable" | "cgst" | "sgst" | "igst" | "total") => lines.reduce((s, l) => s + l[field], 0);
  const total = sum("total");
  return {
    taxable: sum("taxable"),
    cgst: sum("cgst"),
    sgst: sum("sgst"),
    igst: sum("igst"),
    tax: sum("cgst") + sum("sgst") + sum("igst"),
    total,
    ruxstarDiscount,
    payable: total - ruxstarDiscount,
  };
}

const refOf = (doc: InvoiceDoc): InvoiceRefDoc => ({
  id: doc._id,
  kind: doc.kind,
  number: doc.number,
  issuer: doc.issuer,
  role: doc.role,
  total: doc.totals.total,
  refundId: doc.refund?.id ?? null,
  issuedAt: doc.issuedAt,
});

async function number(db: Database, issuer: Issuer, kind: InvoiceKind, businessId: ObjectId, at: Date, session: ClientSession) {
  const fy = financialYear(at);
  const prefix = PREFIX[issuer][kind];
  const series = `invoice:${issuer === "vendor" ? `business:${businessId.toHexString()}` : "ruxstar"}:${prefix}:${fy}`;
  return { fy, series, number: await nextInvoiceNumber(db, series, prefix, fy, session) };
}

async function remember(db: Database, type: SourceType, id: ObjectId, refs: InvoiceRefDoc[], session: ClientSession) {
  if (!refs.length) return;
  const update = { $push: { invoices: { $each: refs } } };
  if (type === "pod_order") await db.podOrders.updateOne({ _id: id }, update, { session });
  else if (type === "coaching_order") await db.coachingOrders.updateOne({ _id: id }, update, { session });
  else if (type === "turf_booking") await db.turfBookings.updateOne({ _id: id }, update, { session });
  else if (type === "stay_reservation") await db.staysReservations.updateOne({ _id: id }, update, { session });
  else if (type === "shop_order" || type === "grocery_order") await db.shopOrders.updateOne({ _id: id }, update, { session });
  else if (type === "gig_order") await db.gigOrders.updateOne({ _id: id }, update, { session });
  else if (type === "salon_booking" || type === "clinic_booking") await db.apptBookings.updateOne({ _id: id }, update, { session });
  else if (type === "hall_booking") await db.hallBookings.updateOne({ _id: id }, update, { session });
  else if (type === "gym_membership") await db.gymMemberships.updateOne({ _id: id }, update, { session });
  else await db.eventOrders.updateOne({ _id: id }, update, { session });
}

/**
 * Issues an order's GST documents when it is paid: the sale, from the vendor (a tax invoice with a GSTIN, a bill of supply
 * without) or from Ruxstar where the module's rules say so, and Ruxstar's own invoice for its platform fee. Runs inside the
 * payment's transaction, so a paid order always has them and the numbers have no gaps.
 */
async function issue(db: Database, ctx: Context, session: ClientSession): Promise<InvoiceRefDoc[]> {
  const rules = await gstRules(db, ctx.module, session);
  if (!rules.enabled) return [];
  const ruxstar = await gstSeller(db, session);
  const ruxstarSeller = ruxstarParty(ruxstar);
  const now = new Date();
  const docs: InvoiceDoc[] = [];
  const base = {
    module: ctx.module,
    source: ctx.source,
    businessId: ctx.businessId,
    businessName: ctx.businessName,
    vendorId: ctx.vendorId,
    customerId: ctx.customerId,
    buyer: ctx.buyer,
    against: null,
    refund: null,
    credited: 0,
    issuedAt: now,
    ...stamp(now),
  };

  const drafts = ctx.lines(rules).filter((l) => l.value > 0);
  if (drafts.length) {
    const registered = Boolean(ctx.business?.gstin);
    const byRuxstar = rules.seller === "ruxstar" || (!registered && rules.withoutGstin === "ruxstar");
    const issuer: Issuer = byRuxstar ? "ruxstar" : "vendor";
    const seller = byRuxstar ? ruxstarSeller : (ctx.seller ?? vendorParty(ctx.business, ctx.businessName));
    // Exempt supplies, such as cheap event tickets, take a bill of supply even from a registered seller.
    const taxed = drafts.some((l) => l.rateBps > 0);
    const kind: InvoiceKind = (byRuxstar ? ruxstar.gstin : registered) && taxed ? "tax_invoice" : "bill_of_supply";
    const { placeOfSupply, supply } = supplyOf(seller, ctx.supplyState);
    const lines = taxedLines(drafts, kind, supply);
    const totals = totalsOf(lines, ctx.ruxstarDiscount);
    const operatorPays = byRuxstar && rules.seller === "vendor";
    const notes = [
      byRuxstar ? `Sold on Ruxstar by ${ctx.businessName}.` : `Sold through Ruxstar${ruxstar.gstin ? ` (GSTIN ${ruxstar.gstin})` : ""}, the e-commerce operator.`,
      ...(operatorPays && kind === "tax_invoice" ? ["GST on this sale is paid by Ruxstar as the e-commerce operator under section 9(5) of the CGST Act."] : []),
      ...(kind === "bill_of_supply" ? ["Bill of supply: no GST is charged on it."] : []),
      ...(ctx.ruxstarDiscount > 0 ? ["The Ruxstar discount was paid to the seller by Ruxstar."] : []),
    ];
    docs.push({
      _id: new ObjectId(),
      key: `${ctx.source.type}:${ctx.source.id.toHexString()}:supply${ctx.part ? `:${ctx.part}` : ""}`,
      kind,
      ...(await number(db, issuer, kind, ctx.businessId, now, session)),
      issuer,
      role: "supply",
      seller,
      operator: byRuxstar ? null : { name: ruxstar.legalName, gstin: ruxstar.gstin },
      placeOfSupply,
      supply,
      operatorPays,
      lines,
      totals,
      tcs: issuer === "vendor" && kind === "tax_invoice" && rules.tcsBps > 0 ? { rateBps: rules.tcsBps, amount: Math.round((totals.taxable * rules.tcsBps) / 10_000) } : null,
      notes,
      ...base,
    });
  }

  if (ctx.platformFee > 0) {
    const kind: InvoiceKind = ruxstar.gstin && ruxstar.feeRateBps > 0 ? "tax_invoice" : "bill_of_supply";
    const { placeOfSupply, supply } = supplyOf(ruxstarSeller, ctx.feeState);
    const fee: DraftLine = {
      description: `Ruxstar platform fee, order #${ctx.source.orderNo}`,
      code: ruxstar.feeCode,
      codeKind: "sac",
      quantity: 1,
      unitPrice: ctx.platformFee,
      discount: 0,
      value: ctx.platformFee,
      rateBps: ruxstar.feeRateBps,
    };
    const lines = taxedLines([fee], kind, supply);
    docs.push({
      _id: new ObjectId(),
      key: `${ctx.source.type}:${ctx.source.id.toHexString()}:fee`,
      kind,
      ...(await number(db, "ruxstar", kind, ctx.businessId, now, session)),
      issuer: "ruxstar",
      role: "fee",
      seller: ruxstarSeller,
      operator: null,
      placeOfSupply,
      supply,
      operatorPays: false,
      lines,
      totals: totalsOf(lines, 0),
      tcs: null,
      notes: kind === "bill_of_supply" ? ["Bill of supply: no GST is charged on it."] : [],
      ...base,
    });
  }

  // One at a time: the driver refuses insertMany inside a transaction with a timeout.
  for (const doc of docs) await db.invoices.insertOne(doc, { session });
  const refs = docs.map(refOf);
  await remember(db, ctx.source.type, ctx.source.id, refs, session);
  // Saved with the invoice, so there is exactly one. Phones already hear about the order itself.
  const first = docs[0];
  if (first) {
    await db.notifications.insertOne(
      {
        _id: new ObjectId(),
        userId: ctx.customerId,
        type: "invoice.issued",
        actorId: ctx.vendorId ?? ctx.customerId,
        title: `Invoice for order #${ctx.source.orderNo}`,
        body: `${clip(ctx.businessName, 60)} · ${first.number}. Open it to see or download the PDF.`,
        link: { screen: "invoice", id: first._id.toHexString() },
        readAt: null,
        createdAt: now,
      },
      { session },
    );
  }
  return refs;
}

export async function invoicePodOrder(db: Database, order: PodOrderDoc, session: ClientSession): Promise<InvoiceRefDoc[]> {
  const business = await db.businesses.findOne({ _id: order.shopId }, { session });
  const { price } = order;
  const discount = price.discount ?? 0;
  const vendorDiscount = price.coupon?.fundedBy === "vendor" ? discount : 0;
  const state = stateOfPlace(order.address.city, order.address.pincode);
  const options = Object.values(order.options);
  return issue(
    db,
    {
      module: "pod",
      source: { type: "pod_order", id: order._id, orderNo: order.orderNo },
      business,
      businessId: order.shopId,
      businessName: business?.name ?? order.shopName,
      vendorId: order.vendorId,
      customerId: order.customerId,
      // A pickup is supplied at the shop, and the address on it is the shop's.
      buyer: party({
        name: order.address.name,
        legalName: null,
        gstin: null,
        address: order.method === "pickup" ? null : `${order.address.line}, ${order.address.city} ${order.address.pincode}`,
        state,
      }),
      supplyState: state,
      feeState: state,
      lines: (rules) => {
        const rate = rateFor(rules, order.product);
        const unitPrice = price.unitPrice + price.extrasPerUnit;
        const rateBps = bpsAt(rate, unitPrice);
        const product: DraftLine = {
          description: [order.productLabel, ...options].join(", "),
          code: rate.code,
          codeKind: rate.codeKind,
          quantity: price.units,
          unitPrice,
          discount: vendorDiscount,
          value: price.items - vendorDiscount,
          rateBps,
        };
        const names = { bw: "black & white pages", color: "colour pages", cover: "cover" };
        const parts = price.parts?.map((p) => ({ ...p, unitPrice: p.unitPrice + (p.what === "cover" ? 0 : price.extrasPerUnit) }));
        const offs = parts && spread(parts.map((p) => p.units * p.unitPrice), vendorDiscount);
        const products: DraftLine[] =
          parts?.map((p, i) => ({
            ...product,
            description: `${product.description}: ${names[p.what]}`,
            quantity: p.units,
            unitPrice: p.unitPrice,
            discount: offs![i]!,
            value: p.units * p.unitPrice - offs![i]!,
            rateBps: bpsAt(rate, p.unitPrice),
          })) ?? [product];
        // Delivery is part of the same supply, so it takes the product's rate.
        const delivery = price.delivery ?? 0;
        return delivery > 0
          ? [...products, { ...product, description: "Delivery", quantity: 1, unitPrice: delivery, discount: 0, value: delivery }]
          : products;
      },
      platformFee: price.platformFee,
      ruxstarDiscount: price.coupon?.fundedBy === "ruxstar" ? discount : 0,
    },
    session,
  );
}

/**
 * A community running an event sells like an events business without a GSTIN. A college community or club names its
 * institution, with the institution's address.
 */
async function communitySeller(db: Database, community: NonNullable<EventOrderDoc["community"]>, name: string, session: ClientSession): Promise<InvoiceParty> {
  const institution = community.institutionId
    ? await db.institutions.findOne({ _id: community.institutionId }, { session, projection: { name: 1, address: 1, cityName: 1 } })
    : null;
  const state = institution ? stateOfPlace(institution.cityName) : null;
  return party({
    name,
    legalName: institution?.name ?? null,
    gstin: null,
    address: institution ? `${institution.address}, ${institution.cityName}` : null,
    state,
  });
}

export async function invoiceEventOrder(db: Database, order: EventOrderDoc, session: ClientSession): Promise<InvoiceRefDoc[]> {
  // One at a time: a transaction's reads share its session.
  const business = order.businessId ? await db.businesses.findOne({ _id: order.businessId }, { session }) : null;
  const seller = order.community ? await communitySeller(db, order.community, order.businessName, session) : undefined;
  const event = await db.events.findOne({ _id: order.eventId }, { session, projection: { kind: 1, venue: 1, online: 1 } });
  const customer = await db.users.findOne({ _id: order.customerId }, { session, projection: { name: 1 } });
  const holder = customer?.name ? null : await db.eventTickets.findOne({ orderId: order._id }, { session, projection: { "holder.name": 1 } });
  // Admission to an event is supplied where it happens; an online one where the organiser is.
  const venueState = event?.venue ? (stateOfPlace(event.venue.city) ?? business?.location?.state ?? seller?.state ?? null) : null;
  const discount = order.price.discount ?? 0;
  const vendorDiscount = order.price.coupon?.fundedBy === "vendor" ? discount : 0;
  // The organiser's coupon comes off the lines by their value; the last line takes what rounding leaves.
  let left = vendorDiscount;
  const offs = order.lines.map((l, i) => {
    const off = i === order.lines.length - 1 || !vendorDiscount ? left : Math.min(left, Math.round((vendorDiscount * l.quantity * l.unitPrice) / order.price.items));
    left -= off;
    return off;
  });
  return issue(
    db,
    {
      module: "events",
      source: { type: "event_order", id: order._id, orderNo: order.orderNo },
      business,
      businessId: order.businessId ?? order.community!.id,
      businessName: business?.name ?? order.businessName,
      vendorId: order.vendorId,
      ...(seller ? { seller } : {}),
      customerId: order.customerId,
      buyer: party({ name: customer?.name ?? holder?.holder.name ?? "Customer", legalName: null, gstin: null, address: null, state: null }),
      supplyState: venueState,
      feeState: null,
      lines: (rules) => {
        const rate = rateFor(rules, event?.kind ?? null);
        return order.lines.map((l, i) => ({
          description: `${order.eventTitle}: ${l.name}${order.team ? " (team entry)" : ""}`,
          code: rate.code,
          codeKind: rate.codeKind,
          quantity: l.quantity,
          unitPrice: l.unitPrice,
          discount: offs[i]!,
          value: l.quantity * l.unitPrice - offs[i]!,
          rateBps: bpsAt(rate, l.unitPrice),
        }));
      },
      platformFee: order.price.platformFee,
      ruxstarDiscount: order.price.coupon?.fundedBy === "ruxstar" ? discount : 0,
    },
    session,
  );
}

export async function invoiceCoachingOrder(db: Database, order: CoachingOrderDoc, session: ClientSession): Promise<InvoiceRefDoc[]> {
  const business = await db.businesses.findOne({ _id: order.businessId }, { session });
  const course = await db.coachingCourses.findOne({ _id: order.courseId }, { session, projection: { category: 1, venue: 1 } });
  const customer = await db.users.findOne({ _id: order.customerId }, { session, projection: { name: 1 } });
  // Classes are supplied where they're taught; online ones where the institute is.
  const state = course?.venue ? (stateOfPlace(course.venue.city) ?? business?.location?.state ?? null) : null;
  const discount = order.price.discount ?? 0;
  const vendorDiscount = order.price.coupon?.fundedBy === "vendor" ? discount : 0;
  return issue(
    db,
    {
      module: "coaching",
      source: { type: "coaching_order", id: order._id, orderNo: order.orderNo },
      business,
      businessId: order.businessId,
      businessName: business?.name ?? order.businessName,
      vendorId: order.vendorId,
      customerId: order.customerId,
      buyer: party({ name: customer?.name ?? order.student.name, legalName: null, gstin: null, address: null, state: null }),
      supplyState: state,
      feeState: null,
      lines: (rules) => {
        const rate = rateFor(rules, course?.category ?? null);
        return [
          {
            description: `${order.kind === "demo" ? "Demo class" : "Batch fee"}: ${order.courseTitle}, ${order.batchName} (${order.student.name})`,
            code: rate.code,
            codeKind: rate.codeKind,
            quantity: 1,
            unitPrice: order.price.items,
            discount: vendorDiscount,
            value: order.price.items - vendorDiscount,
            rateBps: bpsAt(rate, order.price.items),
          },
        ];
      },
      platformFee: order.price.platformFee,
      ruxstarDiscount: order.price.coupon?.fundedBy === "ruxstar" ? discount : 0,
    },
    session,
  );
}

export async function invoiceTurfBooking(db: Database, booking: TurfBookingDoc, session: ClientSession): Promise<InvoiceRefDoc[]> {
  const business = await db.businesses.findOne({ _id: booking.businessId }, { session });
  const ground = await db.turfGrounds.findOne({ _id: booking.groundId }, { session, projection: { venue: 1 } });
  const customer = await db.users.findOne({ _id: booking.customerId }, { session, projection: { name: 1 } });
  // Use of a ground is supplied where it is.
  const state = stateOfPlace(ground?.venue.city, ground?.venue.pincode) ?? business?.location?.state ?? null;
  const discount = booking.price.discount ?? 0;
  const vendorFunded = booking.price.coupon?.fundedBy === "vendor";
  return issue(
    db,
    {
      module: "turf",
      source: { type: "turf_booking", id: booking._id, orderNo: booking.orderNo },
      business,
      businessId: booking.businessId,
      businessName: business?.name ?? booking.businessName,
      vendorId: booking.vendorId,
      customerId: booking.customerId,
      buyer: party({ name: customer?.name ?? booking.customerName, legalName: null, gstin: null, address: null, state: null }),
      supplyState: state,
      feeState: null,
      lines: (rules) => {
        const rate = rateFor(rules, booking.sport);
        return booking.occurrences.map((o) => {
          const off = vendorFunded ? o.discount : 0;
          return {
            description: `${booking.groundName}, ${booking.courtName}: ${whenText(o.startAt, o.endAt)}${booking.addOns.length ? `, with ${booking.addOns.map((a) => a.name).join(", ")}` : ""}`,
            code: rate.code,
            codeKind: rate.codeKind,
            quantity: 1,
            unitPrice: o.items,
            discount: off,
            value: o.items - off,
            rateBps: bpsAt(rate, o.items),
          };
        });
      },
      platformFee: booking.price.platformFee,
      ruxstarDiscount: booking.price.coupon?.fundedBy === "ruxstar" ? discount : 0,
    },
    session,
  );
}

export async function invoiceApptBooking(db: Database, booking: ApptBookingDoc, session: ClientSession): Promise<InvoiceRefDoc[]> {
  const business = await db.businesses.findOne({ _id: booking.businessId }, { session });
  const place = await db.apptPlaces.findOne({ _id: booking.placeId }, { session, projection: { venue: 1 } });
  const customer = await db.users.findOne({ _id: booking.customerId }, { session, projection: { name: 1 } });
  // A salon's or clinic's service is supplied where it is.
  const state = stateOfPlace(place?.venue.city, place?.venue.pincode) ?? business?.location?.state ?? null;
  const discount = booking.price.discount ?? 0;
  const vendorFunded = booking.price.coupon?.fundedBy === "vendor";
  const offs = allocate(vendorFunded ? discount : 0, booking.services.map((s) => s.price));
  const type = booking.module === "salon" ? ("salon_booking" as const) : ("clinic_booking" as const);
  return issue(
    db,
    {
      module: booking.module,
      source: { type, id: booking._id, orderNo: booking.orderNo },
      business,
      businessId: booking.businessId,
      businessName: business?.name ?? booking.businessName,
      vendorId: booking.vendorId,
      customerId: booking.customerId,
      buyer: party({ name: customer?.name ?? booking.customerName, legalName: null, gstin: null, address: null, state: null }),
      supplyState: state,
      feeState: null,
      lines: (rules) =>
        booking.services.map((s, i) => {
          const rate = rateFor(rules, s.category);
          return {
            description: `${s.name} with ${booking.staffName}, ${booking.placeName}: ${whenText(booking.startAt, booking.endAt)}`,
            code: rate.code,
            codeKind: rate.codeKind,
            quantity: 1,
            unitPrice: s.price,
            discount: offs[i]!,
            value: s.price - offs[i]!,
            rateBps: bpsAt(rate, s.price),
          };
        }),
      platformFee: booking.price.platformFee,
      ruxstarDiscount: booking.price.coupon?.fundedBy === "ruxstar" ? discount : 0,
    },
    session,
  );
}

/**
 * A hall booking is invoiced as each payment arrives: the advance for its share of the sale with the platform fee, the
 * balance for the rest. A booking paid in full up front gets one invoice like any order.
 */
export async function invoiceHallBooking(db: Database, booking: HallBookingDoc, payment: HallPaymentDoc, session: ClientSession): Promise<InvoiceRefDoc[]> {
  const business = await db.businesses.findOne({ _id: booking.businessId }, { session });
  const venue = await db.hallVenues.findOne({ _id: booking.venueId }, { session, projection: { venue: 1 } });
  const customer = await db.users.findOne({ _id: booking.customerId }, { session, projection: { name: 1 } });
  // A hall, its catering and extras are supplied where the venue is.
  const state = stateOfPlace(venue?.venue.city, venue?.venue.pincode) ?? business?.location?.state ?? null;
  const discount = booking.price.discount ?? 0;
  const vendorFunded = booking.price.coupon?.fundedBy === "vendor";
  const value = supplyPartOf(booking, payment.kind);
  const paying = payment.amount - (payment.deposit ?? 0) - (payment.kind === "balance" ? 0 : booking.price.platformFee);
  const when = bookingWhen(booking);
  const label = payment.kind === "advance" ? "Advance: " : payment.kind === "balance" ? "Balance: " : "";
  return issue(
    db,
    {
      module: "halls",
      source: { type: "hall_booking", id: booking._id, orderNo: booking.orderNo },
      business,
      businessId: booking.businessId,
      businessName: business?.name ?? booking.businessName,
      vendorId: booking.vendorId,
      customerId: booking.customerId,
      buyer: party({ name: customer?.name ?? booking.customerName, legalName: null, gstin: null, address: null, state: null }),
      supplyState: state,
      feeState: null,
      lines: (rules) => {
        const base = rateFor(rules, null);
        const catering = rateFor(rules, "catering");
        const pkg = booking.package;
        const full: { description: string; rate: typeof base; quantity: number; unitPrice: number }[] = [
          { description: `${booking.hallName}, ${booking.venueName}: ${when}`, rate: base, quantity: 1, unitPrice: booking.price.hall },
          ...(pkg && pkg.kind === "catering" && booking.price.catering > 0
            ? [{ description: `Catering: ${pkg.name}, ${pkg.plates} plates`, rate: catering, quantity: pkg.plates, unitPrice: pkg.platePrice ?? 0 }]
            : []),
          ...booking.addOns.map((a) => ({ description: a.name, rate: base, quantity: 1, unitPrice: a.price })),
          ...(booking.services ?? [])
            .filter((s) => s.price > 0)
            .map((s) => ({ description: s.by === "venue" ? s.name : `${s.name}: royalty for an outside provider`, rate: base, quantity: 1, unitPrice: s.price })),
          ...(booking.charges ?? []).map((c) => ({ description: c.kind === "electricity" ? "Electricity" : "Cleaning", rate: base, quantity: 1, unitPrice: c.price })),
        ];
        const worth = full.map((l) => l.quantity * l.unitPrice);
        if (payment.kind === "full") {
          const offs = allocate(vendorFunded ? discount : 0, worth);
          return full.map((l, i) => ({
            description: l.description,
            code: l.rate.code,
            codeKind: l.rate.codeKind,
            quantity: l.quantity,
            unitPrice: l.unitPrice,
            discount: offs[i]!,
            value: worth[i]! - offs[i]!,
            rateBps: bpsAt(l.rate, l.unitPrice),
          }));
        }
        // A part payment covers its share of every line.
        const parts = allocate(value, worth);
        return full.map((l, i) => ({
          description: `${label}${l.description}`,
          code: l.rate.code,
          codeKind: l.rate.codeKind,
          quantity: 1,
          unitPrice: parts[i]!,
          discount: 0,
          value: parts[i]!,
          rateBps: bpsAt(l.rate, l.unitPrice),
        }));
      },
      platformFee: payment.kind === "balance" ? 0 : booking.price.platformFee,
      ruxstarDiscount: booking.price.coupon?.fundedBy === "ruxstar" ? Math.max(0, value - paying) : 0,
      ...(payment.kind === "balance" ? { part: "balance" } : {}),
    },
    session,
  );
}

export async function invoiceGymMembership(db: Database, m: GymMembershipDoc, session: ClientSession): Promise<InvoiceRefDoc[]> {
  const business = await db.businesses.findOne({ _id: m.businessId }, { session });
  const gym = await db.gyms.findOne({ _id: m.gymId }, { session, projection: { venue: 1 } });
  const customer = await db.users.findOne({ _id: m.customerId }, { session, projection: { name: 1 } });
  // A gym membership is supplied where the gym is.
  const state = stateOfPlace(gym?.venue.city, gym?.venue.pincode) ?? business?.location?.state ?? null;
  const discount = m.price.discount ?? 0;
  const off = m.price.coupon?.fundedBy === "vendor" ? discount : 0;
  const days = m.startDate === m.endDate ? m.startDate : `${m.startDate} to ${m.endDate}`;
  return issue(
    db,
    {
      module: "gym",
      source: { type: "gym_membership", id: m._id, orderNo: m.orderNo },
      business,
      businessId: m.businessId,
      businessName: business?.name ?? m.businessName,
      vendorId: m.vendorId,
      customerId: m.customerId,
      buyer: party({ name: customer?.name ?? m.customerName, legalName: null, gstin: null, address: null, state: null }),
      supplyState: state,
      feeState: null,
      lines: (rules) => {
        const rate = rateFor(rules, m.plan.kind);
        return [
          {
            description: `${m.plan.label} membership, ${m.gymName}: ${days}`,
            code: rate.code,
            codeKind: rate.codeKind,
            quantity: 1,
            unitPrice: m.plan.price,
            discount: off,
            value: m.plan.price - off,
            rateBps: bpsAt(rate, m.plan.price),
          },
        ];
      },
      platformFee: m.price.platformFee,
      ruxstarDiscount: m.price.coupon?.fundedBy === "ruxstar" ? discount : 0,
    },
    session,
  );
}

export async function invoiceStayReservation(db: Database, r: StayReservationDoc, session: ClientSession): Promise<InvoiceRefDoc[]> {
  const business = await db.businesses.findOne({ _id: r.businessId }, { session });
  const property = await db.staysProperties.findOne({ _id: r.propertyId }, { session, projection: { address: 1 } });
  const customer = await db.users.findOne({ _id: r.customerId }, { session, projection: { name: 1 } });
  // A stay is supplied where the property is.
  const state = stateOfPlace(property?.address.city, property?.address.pincode) ?? business?.location?.state ?? null;
  const discount = r.price.discount ?? 0;
  const off = r.price.coupon?.fundedBy === "vendor" ? discount : 0;
  const quantity = r.price.quantity * r.units;
  const per = r.unit === "month" ? "month" : "night";
  return issue(
    db,
    {
      module: "stays",
      source: { type: "stay_reservation", id: r._id, orderNo: r.orderNo },
      business,
      businessId: r.businessId,
      businessName: business?.name ?? r.businessName,
      vendorId: r.vendorId,
      customerId: r.customerId,
      buyer: party({ name: customer?.name ?? r.customerName, legalName: null, gstin: null, address: null, state: null }),
      supplyState: state,
      feeState: null,
      lines: (rules) => {
        // The limits are per bed (or private room) per month or night, so each line is priced at that.
        const rate = rateFor(rules, r.unit === "month" ? "pg" : "hostel");
        if (r.rooms) {
          const offs = spread(r.rooms.map((p) => p.items), off);
          return r.rooms.map((p, i) => ({
            description: `${r.propertyName}, ${p.name}${p.kind === "private" ? "" : p.whole ? `, all ${p.bedLabels.length} beds` : `, bed ${p.bedLabels.join(", ")}`}: ${r.units} ${per}${r.units === 1 ? "" : "s"} from ${r.moveIn}`,
            code: rate.code,
            codeKind: rate.codeKind,
            quantity: p.quantity * r.units,
            unitPrice: p.unitPrice,
            discount: offs[i]!,
            value: p.items - offs[i]!,
            rateBps: bpsAt(rate, p.unitPrice),
          }));
        }
        const beds = r.whole && r.roomKind === "shared" ? `, all ${r.bedLabels.length} beds` : r.roomKind === "shared" ? `, bed ${r.bedLabels.join(", ")}` : "";
        return [
          {
            description: `${r.propertyName}, ${r.roomName}${beds}: ${r.units} ${per}${r.units === 1 ? "" : "s"} from ${r.moveIn}`,
            code: rate.code,
            codeKind: rate.codeKind,
            quantity,
            unitPrice: r.price.unitPrice,
            discount: off,
            value: r.price.items - off,
            rateBps: bpsAt(rate, r.price.unitPrice),
          },
        ];
      },
      platformFee: r.price.platformFee,
      ruxstarDiscount: r.price.coupon?.fundedBy === "ruxstar" ? discount : 0,
    },
    session,
  );
}

export async function invoiceShopOrder(db: Database, order: ShopOrderDoc, session: ClientSession): Promise<InvoiceRefDoc[]> {
  const business = await db.businesses.findOne({ _id: order.businessId }, { session });
  const customer = await db.users.findOne({ _id: order.customerId }, { session, projection: { name: 1 } });
  // Goods go where they're delivered; a pickup is supplied at the shop.
  const state = (order.address ? stateOfPlace(order.address.city, order.address.pincode) : null) ?? business?.location?.state ?? null;
  const discount = order.price.discount;
  const vendorFunded = order.price.coupon?.fundedBy === "vendor";
  const offs = vendorFunded ? spread(order.lines.map((l) => l.unitPrice * l.quantity), discount) : order.lines.map(() => 0);
  const grocery = order.module === "grocery";
  return issue(
    db,
    {
      module: grocery ? "grocery" : "ecommerce",
      source: { type: grocery ? "grocery_order" : "shop_order", id: order._id, orderNo: order.orderNo },
      business,
      businessId: order.businessId,
      businessName: business?.name ?? order.businessName,
      vendorId: order.vendorId,
      customerId: order.customerId,
      buyer: party({ name: order.address?.name ?? customer?.name ?? order.customerName, legalName: null, gstin: null, address: null, state }),
      supplyState: state,
      feeState: state,
      lines: (rules) => {
        const lines = order.lines.map((l, i): DraftLine => {
          const rate = { ...rateFor(rules, l.category ?? null), ...(l.tax.hsn ? { code: l.tax.hsn, codeKind: "hsn" as const } : {}), ...(l.tax.rateBps !== null ? { rateBps: l.tax.rateBps, lowRate: null } : {}) };
          const value = l.unitPrice * l.quantity;
          const options = l.options.map((o) => o.value).join(", ");
          return {
            description: `${l.title}${options ? ` (${options})` : ""}`,
            code: rate.code,
            codeKind: rate.codeKind,
            quantity: l.quantity,
            unitPrice: l.unitPrice,
            discount: offs[i]!,
            value: value - offs[i]!,
            rateBps: bpsAt(rate, l.unitPrice),
          };
        });
        // Delivery is part of the same supply, so it takes the first item's rate.
        const first = lines[0]!;
        const delivery = order.price.delivery;
        return delivery > 0 ? [...lines, { ...first, description: "Delivery", quantity: 1, unitPrice: delivery, discount: 0, value: delivery }] : lines;
      },
      platformFee: order.price.platformFee,
      ruxstarDiscount: order.price.coupon?.fundedBy === "ruxstar" ? discount : 0,
    },
    session,
  );
}

export async function invoiceGigOrder(db: Database, order: GigOrderDoc, session: ClientSession): Promise<InvoiceRefDoc[]> {
  const business = await db.businesses.findOne({ _id: order.businessId }, { session });
  const customer = await db.users.findOne({ _id: order.customerId }, { session, projection: { name: 1 } });
  const discount = order.price.discount;
  const off = order.price.coupon?.fundedBy === "vendor" ? discount : 0;
  // Work done from anywhere is supplied where the freelancer is.
  const state = stateOfPlace(business?.freelancer?.city) ?? business?.location?.state ?? null;
  return issue(
    db,
    {
      module: "gigs",
      source: { type: "gig_order", id: order._id, orderNo: order.orderNo },
      business,
      businessId: order.businessId,
      businessName: business?.name ?? order.businessName,
      vendorId: order.vendorId,
      customerId: order.customerId,
      buyer: party({ name: customer?.name ?? order.customerName, legalName: null, gstin: null, address: null, state: null }),
      supplyState: state,
      feeState: null,
      lines: (rules) => {
        const rate = rateFor(rules, order.category);
        return [
          {
            description: `${order.title}: ${order.package.name}`,
            code: rate.code,
            codeKind: rate.codeKind,
            quantity: 1,
            unitPrice: order.price.items,
            discount: off,
            value: order.price.items - off,
            rateBps: bpsAt(rate, order.price.items),
          },
        ];
      },
      platformFee: order.price.platformFee,
      ruxstarDiscount: order.price.coupon?.fundedBy === "ruxstar" ? discount : 0,
    },
    session,
  );
}

/** Shares `amount` across parts by their size; the last takes what rounding leaves. */
function spread(parts: number[], amount: number): number[] {
  const whole = parts.reduce((s, p) => s + p, 0);
  let left = amount;
  return parts.map((p, i) => {
    const part = i === parts.length - 1 ? left : Math.min(left, whole ? Math.round((amount * p) / whole) : 0);
    left -= part;
    return part;
  });
}

/** Shares `amount` across lines by their totals; the last line takes what rounding leaves. */
function share(lines: InvoiceLineDoc[], amount: number): number[] {
  const whole = lines.reduce((s, l) => s + l.total, 0);
  let left = amount;
  return lines.map((l, i) => {
    const part = i === lines.length - 1 ? left : Math.min(left, Math.round((amount * l.total) / whole));
    left -= part;
    return part;
  });
}

/**
 * Issues credit notes for a refund, inside its transaction. `amount` null credits what is left of every document on the
 * order (a full refund); a number credits that much of the sale, as partial refunds come out of the vendor's share, and
 * `fee` that much of Ruxstar's platform fee invoice. `lines` credits those lines of the sale (by their place on it) in
 * full instead, for items refunded one by one.
 */
export async function creditOrder(
  db: Database,
  type: SourceType,
  id: ObjectId,
  refund: { id: string; reason: string | null; amount: number | null; fee?: number; lines?: number[] },
  session: ClientSession,
): Promise<InvoiceRefDoc[]> {
  const invoices = await db.invoices.find({ "source.id": id, kind: { $ne: "credit_note" } }, { session }).sort({ issuedAt: 1, _id: 1 }).toArray();
  const now = new Date();
  const notes: InvoiceDoc[] = [];
  let left = refund.amount ?? Infinity;
  let feeLeft = refund.amount === null ? Infinity : (refund.fee ?? 0);
  for (const invoice of invoices) {
    const fee = invoice.role === "fee";
    const picked = !fee && refund.lines ? refund.lines.filter((i) => i < invoice.lines.length) : null;
    const wanted = picked ? picked.reduce((s, i) => s + invoice.lines[i]!.total, 0) : fee ? feeLeft : left;
    const value = Math.min(wanted, invoice.totals.total - invoice.credited);
    if (value <= 0) continue;
    if (fee) feeLeft -= value;
    else if (!picked) left -= value;
    const whole = invoice.credited === 0 && value === invoice.totals.total;
    const pickedParts = picked ? share(picked.map((i) => invoice.lines[i]!), value) : [];
    const parts = picked ? invoice.lines.map((_, i) => (picked.includes(i) ? pickedParts[picked.indexOf(i)]! : 0)) : share(invoice.lines, value);
    const lines = invoice.lines.flatMap((line, i): InvoiceLineDoc[] => {
      if (picked && !whole && parts[i] === line.total) return [line];
      const part = whole ? line.total : parts[i]!;
      if (part <= 0) return [];
      const taxed = taxOf(part, line.rateBps, invoice.supply);
      return [whole ? { ...line, ...taxed } : { ...line, quantity: 1, unitPrice: part, discount: 0, ...taxed }];
    });
    const totals = totalsOf(lines, 0);
    notes.push({
      ...invoice,
      _id: new ObjectId(),
      key: `credit:${invoice._id.toHexString()}:${refund.id}`,
      kind: "credit_note",
      ...(await number(db, invoice.issuer, "credit_note", invoice.businessId, now, session)),
      lines,
      totals,
      tcs: invoice.tcs ? { rateBps: invoice.tcs.rateBps, amount: Math.round((totals.taxable * invoice.tcs.rateBps) / 10_000) } : null,
      against: { id: invoice._id, number: invoice.number, issuedAt: invoice.issuedAt },
      refund: { id: refund.id, reason: refund.reason },
      credited: 0,
      notes: [`Credit note for ${invoice.number}: money refunded to the customer.`],
      issuedAt: now,
      ...stamp(now),
    });
    await db.invoices.updateOne({ _id: invoice._id }, { $inc: { credited: value }, $set: { updatedAt: now } }, { session });
  }
  for (const doc of notes) await db.invoices.insertOne(doc, { session });
  const refs = notes.map(refOf);
  await remember(db, type, id, refs, session);
  return refs;
}
