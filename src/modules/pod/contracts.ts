import { deliveryRatingFields } from "../delivery/feedback.js";
import { Type, type Static, type TSchema } from "typebox";
import { DateTime, Envelope, ListEnvelope, ObjectIdString, PageQuery, Paise, Strict } from "../../contracts/common.js";
import { AppliedCoupon, Offer } from "../coupons/contracts.js";
import { InvoiceRefs } from "../invoices/contracts.js";
import { Rating } from "../reviews/contracts.js";
import { Photo } from "../social/photo-contract.js";
import { TeamPermission } from "../team/contracts.js";
import { BusinessTypeId, DeliveryFeeView, PodProductId, Point } from "../vendor/contracts.js";

const Nullable = <T extends TSchema>(schema: T, options?: { description: string }) => Type.Union([schema, Type.Null()], options);
const PaiseNote = (description: string) => Type.Integer({ minimum: 0, description: `Amount in paise. ${description}` });
const Unit = Type.Union([Type.Literal("unit"), Type.Literal("page")]);

/** The payment conditions of print on demand, as Ruxstar has them set now. */
export const Terms = Strict({
  commissionBps: Type.Integer({ description: "Ruxstar's commission on the items, in basis points. 1000 = 10%" }),
  platformFee: PaiseNote("What the customer pays Ruxstar on each order, on top of the price."),
  acceptHours: Type.Integer({ description: "A paid order the shop hasn't accepted in this long is cancelled and fully refunded" }),
  reportHours: Type.Integer({ description: "After delivery, the customer has this long to report a problem; the shop's share waits for it" }),
  filesDays: Type.Integer({ description: "Days after delivery the customer can open the order's print files; then they are deleted" }),
  shopFilesHours: Type.Integer({ description: "Hours after delivery the shop can still open them" }),
  refundDays: Type.Integer({ description: "Days a bank can take to show a refund" }),
  payoutFee: PaiseNote("Taken from each withdrawal."),
  minPayout: PaiseNote("The least a vendor can withdraw."),
});
export const TermsOne = Envelope(Terms);

/** A print shop as Discover shows it. */
export const ShopCard = Strict({
  id: ObjectIdString,
  name: Type.String(),
  type: BusinessTypeId,
  typeLabel: Type.String(),
  cover: Nullable(Photo),
  area: Nullable(Type.String()),
  city: Type.String(),
  state: Type.String(),
  open: Type.Boolean({ description: "Taking orders now" }),
  deliversEverywhere: Type.Boolean(),
  fromPrice: Nullable(Paise),
  fromUnit: Nullable(Unit),
  turnaroundDays: Type.Integer({ description: "Usual days to get an order ready; 0 is the same day" }),
  products: Type.Array(PodProductId),
  rating: Rating,
});
export type ShopCard = Static<typeof ShopCard>;

const ShopProduct = Strict({
  id: PodProductId,
  group: Type.String({ description: "The heading customers see it under: Documents & cards, Posters, banners & photos, or Merchandise" }),
  label: Type.String(),
  description: Type.String(),
  pricing: Type.Union([Type.Literal("per_unit"), Type.Literal("per_page")]),
  minQuantity: Type.Integer(),
  turnaroundDays: Type.Integer({ description: "This product's own time, or the shop's usual time" }),
  basePrice: Nullable(Paise),
  bw: Nullable(Paise),
  color: Nullable(Paise),
  extras: Type.Array(Strict({ option: Type.String(), value: Type.String(), price: Paise })),
  tiers: Type.Array(Strict({ from: Type.Integer(), unitPrice: Paise })),
  options: Type.Array(Strict({ option: Type.String(), values: Type.Array(Type.String()) }), {
    description: "Every value a customer can choose, extra or not",
  }),
  byCourier: Type.Optional(Type.Boolean({ description: "The customer may get a choice of couriers: quote with `courier` and the address's pincode to see them" })),
});

/** The public page of a print shop: what customers can order and how much it costs. The phone is not shown, and the street address only when it offers pickup. */
export const Shop = Strict({
  ...ShopCard.properties,
  description: Nullable(Type.String()),
  photos: Type.Array(Photo, { description: "The first is the cover" }),
  pincode: Nullable(Type.String()),
  cities: Type.Array(Type.String(), { description: "Where it delivers, when not everywhere" }),
  minOrder: Paise,
  notes: Nullable(Type.String()),
  catalog: Type.Array(ShopProduct, { description: "Products with a price, in catalog order" }),
  deliveryFee: DeliveryFeeView,
  pickup: Nullable(Strict({ line: Type.String(), city: Type.String(), pincode: Type.String(), point: Nullable(Point) }), {
    description: "Where customers can collect an order; null when the shop only delivers",
  }),
  yours: Type.Boolean({ description: "True when the signed-in person owns this shop. False when they are signed out or it is someone else's." }),
});
export type Shop = Static<typeof Shop>;

export const ShopList = ListEnvelope(ShopCard);
export const NearestQuery = Strict({
  product: PodProductId,
  lat: Type.Number({ minimum: -90, maximum: 90 }),
  lng: Type.Number({ minimum: -180, maximum: 180 }),
});
export const NearestOne = Envelope(
  Nullable(Strict({ shop: ShopCard, km: Type.Integer({ minimum: 1, description: "About how far by road, in whole km" }) }), {
    description: "Null when no open shop nearby prints it",
  }),
);
export const ShopOne = Envelope(Shop);
export const ShopParams = Strict({ id: ObjectIdString });
export const ShopsQuery = Strict({
  ...PageQuery,
  city: Type.Optional(Type.String({ minLength: 2, maxLength: 60, description: "Shops in or delivering to this city" })),
  product: Type.Optional(PodProductId),
  q: Type.Optional(
    Type.String({
      minLength: 1,
      maxLength: 60,
      description: "Part of the shop name, what it prints (\"banner\", \"visiting cards\", \"xerox\") or its city or area",
    }),
  ),
});

// Ordering.

export const PRINT_FILE_MAX_BYTES = 25 * 1024 * 1024;
export const MAX_ORDER_FILES = 10;
export const MAX_QUANTITY = 10_000;

export const PrintFile = Strict({
  id: ObjectIdString,
  name: Type.String(),
  contentType: Type.Union([Type.Literal("application/pdf"), Type.Literal("image/jpeg"), Type.Literal("image/png")]),
  bytes: Type.Integer(),
  pages: Type.Integer({ description: "PDF pages to print; 1 for a photo" }),
  pageRange: Type.Optional(Type.String({ description: "On an order, when only some of the PDF's pages were chosen, like `1-3, 5`. The file then opens with just those pages" })),
  locked: Type.Optional(Type.Boolean({ description: "A password-protected PDF: pages can't be chosen, so all of them print" })),
  colourPages: Type.Optional(Type.String({ description: "Pages of the file as it opens to print in colour, like `2-3, 5`; the rest are black and white. Empty for none. Left out: the order's colour" })),
  cover: Type.Optional(
    Strict(
      {
        colour: Type.Union([Type.Literal("bw"), Type.Literal("color")]),
        binding: Type.String(),
        doubleSided: Type.Boolean(),
        first: Type.Union([Type.Literal("pdf"), Type.Literal("insert"), Type.Literal("replace")], { description: "Whether the first inside sheet is the PDF's own or the cover design" }),
        spine: Nullable(Strict({ text: Type.String(), direction: Type.Union([Type.Literal("down"), Type.Literal("up")]), widthMm: Type.Number() })),
      },
      { description: "Set on a book's outer cover. Page 1 is the front, page 2 the spine when it has text" },
    ),
  ),
});
export const PrintFileOne = Envelope(PrintFile);

const Colour = Type.Union([Type.Literal("bw"), Type.Literal("color")]);
const BookText = Strict({
  text: Type.String({ maxLength: 120 }),
  align: Type.Union([Type.Literal("left"), Type.Literal("center"), Type.Literal("right")]),
  top: Type.Number({ minimum: 0, maximum: 1, description: "From the top of the page, 0 to 1" }),
  size: Type.Integer({ minimum: 8, maximum: 72, description: "Points" }),
});
export const BookBody = Strict({
  cover: Strict({
    source: Type.Union([Type.Literal("page"), Type.Literal("artwork"), Type.Literal("template")]),
    page: Type.Optional(Type.Integer({ minimum: 1, description: "For `page`: which PDF page" })),
    artworkId: Type.Optional(ObjectIdString),
    colour: Colour,
    college: Type.Optional(BookText),
    title: Type.Optional(BookText),
  }),
  keepCoverPage: Type.Boolean({ description: "Keep the PDF page used as the cover inside the book too" }),
  first: Strict({
    use: Type.Union([Type.Literal("pdf"), Type.Literal("insert"), Type.Literal("replace")], {
      description: "`pdf`: the PDF's own first page. `insert`: the cover design before it. `replace`: the cover design instead of it",
    }),
    colour: Colour,
  }),
  spine: Type.Optional(Strict({ text: Type.String({ minLength: 1, maxLength: 80 }), direction: Type.Union([Type.Literal("down"), Type.Literal("up")]) })),
  binding: Type.String({ maxLength: 60 }),
  doubleSided: Type.Boolean(),
});
export const DesignBody = Strict({
  mode: Type.Union([Type.Literal("bw"), Type.Literal("color"), Type.Literal("smart")]),
  pageRange: Type.Optional(Nullable(Type.String({ maxLength: 200 }))),
  colourPages: Type.String({ maxLength: 20_000, description: "In the file's own page numbers; empty for none. Only read with `smart`" }),
  book: Type.Optional(Nullable(BookBody)),
});
export const DesignParams = Strict({ fileId: ObjectIdString });
export const DesignQuery = Strict({ exp: Type.Integer(), t: Type.String({ maxLength: 100 }) });
export const DesignLinkOne = Envelope(Strict({ exp: Type.Integer(), t: Type.String(), url: Type.String({ description: "The design page, for a browser" }) }));
const DesignView = Strict({
  mode: DesignBody.properties.mode,
  pageRange: Nullable(Type.String()),
  colourPages: Type.String(),
  book: Nullable(BookBody),
  files: Type.Array(PrintFile, { description: "Order these: the file itself, or the book and cover made from it" }),
});
export const DesignOne = Envelope(
  Strict({
    file: PrintFile,
    url: Type.String({ description: "Opens the customer's file; works for 10 minutes" }),
    design: Nullable(DesignView),
    links: Type.Array(Strict({ id: ObjectIdString, url: Type.String() }), { description: "Opens each of the design's files" }),
  }),
);
export const PrintFileHeaders = Type.Object({
  "x-file-name": Type.Optional(Type.String({ maxLength: 300, description: "The file's name, URI-encoded" })),
});

export const OrderStatus = Type.Union(
  [
    Type.Literal("awaiting_payment"),
    Type.Literal("placed"),
    Type.Literal("accepted"),
    Type.Literal("printing"),
    Type.Literal("ready"),
    Type.Literal("out_for_delivery"),
    Type.Literal("delivered"),
    Type.Literal("rejected"),
    Type.Literal("cancelled"),
    Type.Literal("refunded"),
  ],
  {
    description:
      "`placed` is paid and waiting for the shop; `rejected` and `cancelled` after payment are refunded. " +
      "`refunded` is an accepted order Ruxstar refunded in full.",
  },
);

const Method = Type.Union([Type.Literal("delivery"), Type.Literal("pickup")]);
const OrderChoice = {
  shopId: ObjectIdString,
  method: Type.Optional(Type.Union(Method.anyOf, { description: "`delivery` when left out. `pickup` has no delivery charge, and only works at shops with `pickup`" })),
  product: PodProductId,
  options: Type.Record(Type.String({ maxLength: 40 }), Type.String({ maxLength: 60 }), {
    description: "Option to value, from the shop's catalog. `size` (or `paperSize` for documents) is required.",
  }),
  colour: Type.Optional(Type.Union([Type.Literal("bw"), Type.Literal("color")], { description: "Documents only, and required for them" })),
  quantity: Type.Integer({ minimum: 1, maximum: MAX_QUANTITY, description: "Pieces, or copies of the files for documents" }),
  pageRanges: Type.Optional(
    Type.Array(Strict({ fileId: ObjectIdString, pages: Type.String({ minLength: 1, maxLength: 200, description: "Like `1-3, 5`" }) }), {
      maxItems: MAX_ORDER_FILES,
      description: "Documents only: the pages to print from a PDF. A file left out prints every page",
    }),
  ),
  couponCode: Type.Optional(Type.String({ minLength: 1, maxLength: 20, description: "A coupon to take off the items; any case" })),
  customSize: Type.Optional(
    Strict(
      {
        width: Type.Number({ exclusiveMinimum: 0, maximum: 10_000 }),
        height: Type.Number({ exclusiveMinimum: 0, maximum: 10_000 }),
        unit: Type.Union([Type.Literal("cm"), Type.Literal("in"), Type.Literal("ft")]),
      },
      { description: "Required when the size (or paper size) is Custom. The order keeps it in that option, like `Custom (30 × 40 cm)`" },
    ),
  ),
};

const Pincode = Type.String({ pattern: "^[1-9][0-9]{5}$" });
const Landmark = Type.Optional(
  Nullable(Type.String({ maxLength: 120 }), { description: "A gate, block or landmark, so the rider can find the door. Null when there isn't one." }),
);
const DropPoint = Type.Optional(
  Nullable(Point, { description: "A pin from the phone. Without it the address is looked up on the map." }),
);

const CourierDay = Nullable(Type.String({ description: "YYYY-MM-DD: printing plus the courier's own time. Null when the courier gives none" }));
const CourierChoice = Strict({
  id: Type.Integer(),
  name: Type.String(),
  charge: PaiseNote("The delivery fee with this courier."),
  due: CourierDay,
  labels: Type.Array(Type.String(), { description: "Recommended, Cheapest, Fastest" }),
  why: Type.String(),
});

export const QuoteBody = Strict({
  ...OrderChoice,
  courier: Type.Optional(
    Nullable(Type.Integer({ minimum: 0 }), {
      description: "The courier picked from `couriers`; null for the recommended one. Left out, the price has the shop's own delivery fee and no couriers",
    }),
  ),
  fileIds: Type.Array(ObjectIdString, { maxItems: MAX_ORDER_FILES, uniqueItems: true, description: "Documents are priced by their pages; none counts as 1 page, or `pages`" }),
  pages: Type.Optional(Type.Integer({ minimum: 1, maximum: 5_000, description: "Documents: pages to estimate with before a file is added. Ignored once there are files" })),
  colourCount: Type.Optional(Type.Integer({ minimum: 0, maximum: 5_000, description: "With `pages`: how many of them are in colour, the rest black and white" })),
  cover: Type.Optional(Type.Union([Type.Literal("bw"), Type.Literal("color")], { description: "With `pages`: a book cover too, printed like this" })),
  address: Type.Optional(
    Strict(
      {
        line: Type.Optional(Type.String({ maxLength: 300 })),
        city: Type.Optional(Type.String({ maxLength: 60 })),
        pincode: Type.Optional(Pincode),
        landmark: Landmark,
        point: DropPoint,
      },
      { description: "Where it goes, as far as the customer has filled it in, to price delivery by distance" },
    ),
  ),
});

export const OrderAddress = Strict({
  name: Type.String({ minLength: 2, maxLength: 80 }),
  phone: Type.String({ pattern: "^[6-9][0-9]{9}$", description: "10 digits" }),
  line: Type.String({ minLength: 5, maxLength: 300, description: "House, street and area" }),
  landmark: Landmark,
  city: Type.String({ minLength: 2, maxLength: 60 }),
  pincode: Pincode,
  point: DropPoint,
});
const OrderAddressView = Strict({ ...OrderAddress.properties, point: Nullable(Point) });

const ReturnTo = Type.String({
  maxLength: 500,
  description: "Where the checkout page sends the customer afterwards: this site, or the app's own link. `order=<id>` is added.",
});

export const CreateOrderBody = Strict({
  ...OrderChoice,
  courier: Type.Optional(
    Strict(
      { id: Type.Integer({ minimum: 0 }), charge: Type.Integer({ minimum: 0 }), due: CourierDay },
      { description: "The courier from the quote, as it was shown. CONFLICT when it now costs more or arrives later" },
    ),
  ),
  fileIds: Type.Array(ObjectIdString, { minItems: 1, maxItems: MAX_ORDER_FILES, uniqueItems: true }),
  address: Type.Optional(OrderAddress),
  contact: Type.Optional(
    Strict({ name: OrderAddress.properties.name, phone: OrderAddress.properties.phone }, { description: "Who collects it. Needed for pickup, instead of `address`" }),
  ),
  note: Type.Optional(Type.String({ maxLength: 500, description: "For the shop" })),
  designCheck: Type.Optional(
    Type.Boolean({
      description:
        "Not for documents. True: the shop sends a picture of the design to approve before printing. A picture not answered within 4 days " +
        "of reminders cancels the order without a refund, so say that before payment. Left out: print without asking",
    }),
  ),
  returnTo: ReturnTo,
});
export const PayBody = Strict({ returnTo: ReturnTo });

const Price = Strict({
  units: Type.Integer({ description: "Pieces, or pages times copies for documents" }),
  unitPrice: Paise,
  extrasPerUnit: Paise,
  extras: Type.Optional(
    Type.Array(Strict({ option: Type.String(), value: Type.String(), price: Paise }), {
      description: "The chosen options that `extrasPerUnit` adds up, each priced per unit. Missing on older orders",
    }),
  ),
  parts: Type.Optional(
    Type.Array(Strict({ what: Type.Union([Type.Literal("bw"), Type.Literal("color"), Type.Literal("cover")]), units: Type.Integer(), unitPrice: Paise }), {
      description: "Documents with both black and white and colour pages, or a book cover: each priced on its own, before the extras. Use it instead of `units` × `unitPrice`",
    }),
  ),
  items: Paise,
  discount: PaiseNote("Taken off the items by the coupon."),
  coupon: Nullable(AppliedCoupon),
  platformFee: Paise,
  delivery: PaiseNote("The shop's delivery fee."),
  deliveryKm: Nullable(Type.Integer({ minimum: 0 }), { description: "Road km the delivery fee was worked out on; null when not known" }),
  total: PaiseNote("The items less the discount, plus delivery and the platform fee."),
});

const Refund = Strict({
  amount: Paise,
  kind: Type.Union([Type.Literal("full"), Type.Literal("partial")], { description: "Partial refunds come out of the shop's share" }),
  reason: Nullable(Type.String()),
  status: Type.Union([Type.Literal("pending"), Type.Literal("done")]),
  at: DateTime,
});

export const PROBLEM_PHOTOS_MAX = 3;
export const PROBLEM_PHOTO_MAX_BYTES = 8 * 1024 * 1024;
export const ProblemKind = Type.Union([
  Type.Literal("not_received"),
  Type.Literal("wrong_item"),
  Type.Literal("poor_quality"),
  Type.Literal("damaged"),
  Type.Literal("other"),
]);
const Problem = Strict({
  kind: ProblemKind,
  note: Type.String(),
  photos: Type.Array(Strict({ id: ObjectIdString, url: Type.String({ description: "Opens the photo without signing in; works for 10 minutes" }) })),
  status: Type.Union([Type.Literal("open"), Type.Literal("resolved")]),
  reportedAt: DateTime,
  resolution: Nullable(
    Strict({
      outcome: Type.Union([Type.Literal("refunded"), Type.Literal("partial"), Type.Literal("dismissed")]),
      amount: Paise,
      note: Type.String({ description: "Ruxstar's answer, shown to the customer and the shop" }),
      at: DateTime,
    }),
  ),
});
export const ProblemBody = Strict({
  kind: ProblemKind,
  note: Type.String({ minLength: 3, maxLength: 1000, description: "What went wrong" }),
});

export const Quote = Strict({
  ...Price.properties,
  pages: Type.Integer({ description: "Pages in the files, or the `pages` asked about, for documents" }),
  deliveryKnown: Type.Boolean({ description: "False while the shop charges by distance and there is no address yet: `delivery` is then only its starting fee" }),
  minOrder: Paise,
  turnaroundDays: Type.Integer(),
  couponProblem: Nullable(Type.String({ description: "Why `couponCode` can't be used; the price is then without it" })),
  offers: Type.Array(Offer, { description: "Coupons the customer can pick, best first" }),
  couriers: Type.Optional(Type.Array(CourierChoice, { description: "Couriers to pick from, when `courier` was sent and this order goes by courier" })),
  courier: Type.Optional(Type.Integer({ description: "The one in the price" })),
});
export const QuoteOne = Envelope(Quote);

export const CourierView = Strict({
  name: Type.String(),
  reference: Type.String({ description: "The tracking (AWB) number" }),
  trackingUrl: Nullable(Type.String()),
  at: DateTime,
  due: Type.Optional(Nullable(Type.String({ description: "The day the courier expects to deliver, YYYY-MM-DD. Left out or null while it gives none" }))),
  failed: Type.Optional(
    Nullable(Strict({ attempt: Type.Integer(), reason: Nullable(Type.String()) }), { description: "The courier tried to deliver and couldn't. Null once the parcel moves again" }),
  ),
});

export const SendingView = Strict({
  state: Type.Union([Type.Literal("finding"), Type.Literal("courier"), Type.Literal("returning"), Type.Literal("stuck")], {
    description: "finding: being offered to the next one who can take it. courier: a courier company is booked. returning: it couldn't deliver. stuck: nobody could take it",
  }),
  turn: Nullable(Type.Union([Type.Literal("team"), Type.Literal("partner"), Type.Literal("courier")]), { description: "Who was asked last" }),
  why: Nullable(Type.String({ description: "Why the last one couldn't" })),
  hasParcel: Type.Boolean({ description: "The parcel's weight and size are known" }),
  courier: Nullable(
    Strict({
      name: Type.String(),
      charge: PaiseNote("Out of the shop's share"),
      status: Nullable(Type.String({ description: "The courier's latest update" })),
      labelUrl: Nullable(Type.String({ description: "The label to print and stick on the parcel" })),
      canCancel: Type.Boolean({ description: "The Ruxstar team can still cancel it: the courier hasn't collected it" }),
    }),
  ),
});

export const DesignCheck = Strict(
  {
    state: Type.Union([Type.Literal("wanted"), Type.Literal("sent"), Type.Literal("changes"), Type.Literal("approved"), Type.Literal("expired")], {
      description:
        "`wanted` waits for the shop's picture, `sent` for the customer's answer, `changes` for a new picture. `expired`: never answered, so the order was cancelled and Ruxstar kept the payment",
    }),
    picture: Nullable(Strict({ id: ObjectIdString, url: Type.String({ description: "Works for 10 minutes" }) }), { description: "The latest one" }),
    round: Type.Integer({ description: "How many pictures the shop has sent" }),
    changes: Nullable(Type.String(), { description: "What the customer last asked to change" }),
    sentAt: Nullable(DateTime),
    answerBy: Nullable(DateTime, { description: "While `sent`: without an answer by then the order is cancelled and not refunded" }),
  },
  { description: "Set when the customer asked to see the design before it is printed" },
);
export const DesignAnswerBody = Strict({
  answer: Type.Union([Type.Literal("approve"), Type.Literal("changes")]),
  pictureId: Type.String({ pattern: "^[0-9a-f]{24}$", description: "The picture being answered, so a newer one is never approved unseen" }),
  changes: Type.Optional(Type.String({ maxLength: 500, description: "Needed with `changes`: what to change" })),
});

const OrderCore = {
  id: ObjectIdString,
  orderNo: Type.Integer(),
  shop: Strict({ id: ObjectIdString, name: Type.String() }),
  product: PodProductId,
  productLabel: Type.String(),
  pricing: Type.Union([Type.Literal("per_unit"), Type.Literal("per_page")]),
  options: Type.Record(Type.String(), Type.String()),
  colour: Nullable(Type.Union([Type.Literal("bw"), Type.Literal("color")])),
  quantity: Type.Integer(),
  files: Type.Array(PrintFile),
  method: Method,
  address: Type.Union([OrderAddressView], { description: "Where it goes. On a pickup, who collects it and where the shop is" }),
  note: Nullable(Type.String()),
  status: OrderStatus,
  timeline: Type.Array(Strict({ status: OrderStatus, at: DateTime })),
  paidAt: Nullable(DateTime),
  paymentId: Nullable(Type.String({ description: "The payment gateway's ID for it, once it confirmed the payment" })),
  refunds: Type.Array(Refund, { description: "Oldest first" }),
  refunded: Paise,
  reason: Nullable(Type.String({ description: "Why the shop turned it down, or why it was cancelled" })),
  paymentPending: Type.Boolean({ description: "The bank is still confirming the last payment. Don't offer to pay again; look again shortly" }),
  acceptBy: Nullable(DateTime, { description: "While placed: cancelled and refunded if the shop hasn't accepted by then" }),
  readyBy: Nullable(DateTime, { description: "When the shop says it will be ready: accepted plus the ready-in days, or the later date it moved to" }),
  readyMoved: Type.Optional(
    Nullable(Strict({ from: DateTime, reason: Type.String(), at: DateTime }), { description: "Set when the shop needed longer: the date it first promised, and why" }),
  ),
  deliveredAt: Nullable(DateTime),
  pickedCourier: Type.Optional(
    Strict({ name: Type.String(), charge: Paise, due: CourierDay }, { description: "The courier company the customer picked and paid for; `courier` is the one that took it" }),
  ),
  courier: Type.Optional(Nullable(CourierView, { description: "Set when a courier company has it, booked by the Ruxstar team" })),
  canReport: Type.Boolean({ description: "The customer can report a problem now" }),
  reportUntil: Nullable(DateTime, { description: "The last moment to report a problem after delivery" }),
  reviewUntil: Nullable(DateTime, {
    description: "The last moment the customer can write or change a review: 30 days after delivery. Null when it can't be reviewed now",
  }),
  problem: Nullable(Problem),
  designCheck: Type.Optional(DesignCheck),
  invoices: InvoiceRefs,
  createdAt: DateTime,
  updatedAt: DateTime,
};

export const DeliveryStatus = Type.Union(
  [Type.Literal("offered"), Type.Literal("accepted"), Type.Literal("picked_up"), Type.Literal("delivered"), Type.Literal("cancelled")],
  { description: "`offered` waits for a rider to accept; `cancelled` sent it back to the shop" },
);
export const Vehicle = Strict({ type: Type.Union([Type.Literal("bike"), Type.Literal("scooter")]), number: Type.String({ description: "The number plate" }) });
const Rider = Strict({
  name: Type.String(),
  avatarUrl: Nullable(Type.String()),
  phone: Type.String({ description: "To call them about the delivery" }),
  vehicle: Vehicle,
});
const deliveryCore = {
  carrier: Type.Union([Type.Literal("team"), Type.Literal("partner")], { description: "Someone on the shop's team, or a Ruxstar delivery partner" }),
  status: DeliveryStatus,
  rider: Nullable(Rider, { description: "Once someone accepted it" }),
};

/** A print order as its customer sees it. */
export const Order = Strict({
  ...OrderCore,
  price: Price,
  delivery: Nullable(
    Strict({
      ...deliveryCore,
      dropCode: Nullable(Type.String({ description: "Give it to the rider at the door; null once delivered or cancelled" })),
    }),
    { description: "Null while the shop delivers it itself" },
  ),
  ...deliveryRatingFields,
});
export type Order = Static<typeof Order>;
export const OrderOne = Envelope(Order);
export const OrderList = ListEnvelope(Order);
export const PlacedOrder = Envelope(Strict({ order: Order, checkoutUrl: Type.String({ description: "Open it to pay" }) }));
export const CheckoutLink = Envelope(Strict({ checkoutUrl: Type.String() }));

const ShopDelivery = Nullable(
  Strict({
    ...deliveryCore,
    jobId: ObjectIdString,
    pay: PaiseNote("To the Ruxstar partner, out of your share at delivery; 0 for your team"),
    offerUntil: Nullable(DateTime, { description: "A partner offer nobody accepts is cancelled then" }),
  }),
  { description: "Null while the shop delivers it itself. The last job stays here after it is cancelled" },
);

/** The same order as the shop sees it, with what Ruxstar keeps and what the shop is paid. */
export const ShopOrder = Strict({
  ...OrderCore,
  price: Strict({
    ...Price.properties,
    commissionBps: Type.Integer(),
    commission: PaiseNote("On the items, or on the items less the discount when the coupon is yours."),
    payout: PaiseNote("Items and delivery less commission, and less the discount when the coupon is yours."),
    payoutLeft: PaiseNote("The payout less partial refunds and a Ruxstar partner's pay; 0 once the order is refunded, turned down or cancelled."),
  }),
  releaseAt: Nullable(DateTime, { description: "When your share becomes available: 48 hours after delivery, later while a problem is open" }),
  releasedAt: Nullable(DateTime),
  refundable: PaiseNote("The most you can refund now; 0 once your share is released."),
  delivery: ShopDelivery,
  sending: Type.Optional(Nullable(SendingView, { description: "Automatic delivery, while it is at work" })),
});
export type ShopOrder = Static<typeof ShopOrder>;
export const ShopOrderOne = Envelope(ShopOrder);
export const ShopOrderList = ListEnvelope(ShopOrder);

/** The same order as someone on the shop's team sees it. The shop's money is null without "See the shop's earnings". */
export const TeamOrder = Strict({
  ...OrderCore,
  price: Strict({
    ...Price.properties,
    commissionBps: Nullable(Type.Integer()),
    commission: Nullable(Paise),
    payout: Nullable(Paise),
    payoutLeft: Nullable(Paise),
  }),
  releaseAt: Nullable(DateTime),
  releasedAt: Nullable(DateTime),
  refundable: PaiseNote("The most you can refund now; 0 without permission to refund, or once the shop's share is released."),
  delivery: ShopDelivery,
  sending: Type.Optional(Nullable(SendingView)),
  placeId: ObjectIdString,
  permissions: Type.Array(TeamPermission, { description: "What you may do at this shop" }),
});
export type TeamOrder = Static<typeof TeamOrder>;
export const TeamOrderOne = Envelope(TeamOrder);
export const TeamOrderList = ListEnvelope(TeamOrder);

export const FileLink = Envelope(
  Strict({ url: Type.String({ description: "Opens the file without signing in; works for 10 minutes. Add `download=1` to save it instead" }), expiresAt: DateTime }),
);
export const PreviewParams = Strict({ fileId: ObjectIdString });
export const PreviewQuery = Strict({ pages: Type.Optional(Type.String({ minLength: 1, maxLength: 200, description: "Like `1-3, 5`; every page without it" })) });
export const OrderParams = Strict({ id: ObjectIdString });
export const OrderFileParams = Strict({ id: ObjectIdString, fileId: ObjectIdString });
export const OrdersQuery = Strict({ ...PageQuery });
const OrderView = Type.Optional(
  Type.Union([Type.Literal("new"), Type.Literal("active"), Type.Literal("past")], {
    description: "`new` waits for you to accept, `active` is being made or delivered, `past` is delivered, turned down or cancelled",
  }),
);
export const ShopOrdersQuery = Strict({ ...PageQuery, business: Type.Optional(ObjectIdString), view: OrderView });
export const TeamOrdersQuery = Strict({ ...PageQuery, view: OrderView });

export const ShopStatus = Type.Union([
  Type.Literal("accepted"),
  Type.Literal("printing"),
  Type.Literal("ready"),
  Type.Literal("out_for_delivery"),
  Type.Literal("delivered"),
  Type.Literal("rejected"),
]);
export const ParcelBody = Strict(
  {
    grams: Type.Integer({ minimum: 50, maximum: 30_000 }),
    length: Type.Integer({ minimum: 1, maximum: 150, description: "Centimetres, as the rest" }),
    breadth: Type.Integer({ minimum: 1, maximum: 150 }),
    height: Type.Integer({ minimum: 1, maximum: 150 }),
  },
  { description: "The packed parcel, for a courier's price. Shops on Automatic send it when the order is ready; without it no courier can be booked" },
);
export const ShopStatusBody = Strict({
  status: ShopStatus,
  parcel: Type.Optional(ParcelBody),
  reason: Type.Optional(Type.String({ minLength: 5, maxLength: 300, description: "Required to turn an order down; the customer sees it" })),
});

/** A shop can move its ready date to at most this many days after the first one it promised. */
export const READY_DELAY_MAX = 30;
export const ReadyDelayBody = Strict({
  days: Type.Integer({ minimum: 1, maximum: READY_DELAY_MAX, description: "Days after the ready date shown now, or after today once that has passed" }),
  reason: Type.String({ minLength: 5, maxLength: 300, description: "The customer sees it" }),
});

/** Cashfree's smallest refund is ₹1. */
const RefundAmount = Type.Integer({ minimum: 100, description: "Amount in paise, at least ₹1" });
export const ShopRefundBody = Strict({
  amount: RefundAmount,
  reason: Type.String({ minLength: 5, maxLength: 300, description: "The customer sees it" }),
});

// The console's order problems.

export const StaffOrder = Strict({
  ...ShopOrder.properties,
  customer: Strict({ id: ObjectIdString, name: Type.String(), username: Nullable(Type.String()) }),
  vendor: Strict({ id: ObjectIdString, name: Type.String() }),
});
export type StaffOrder = Static<typeof StaffOrder>;
export const StaffOrderOne = Envelope(StaffOrder);
export const StaffOrderList = ListEnvelope(StaffOrder);
export const ProblemsQuery = Strict({
  ...PageQuery,
  status: Type.Optional(
    Type.Union([Type.Literal("open"), Type.Literal("resolved")], { description: "`open` (the default) waits for Ruxstar, newest report first" }),
  ),
});
export const SettleBody = Strict({
  outcome: Type.Union([Type.Literal("refund_full"), Type.Literal("refund_partial"), Type.Literal("dismiss")], {
    description: "`refund_full` refunds what is left of the order and ends it; `refund_partial` takes `amount` from the shop's share",
  }),
  amount: Type.Optional(RefundAmount),
  note: Type.String({ minLength: 5, maxLength: 500, description: "Shown to the customer and the shop" }),
});
