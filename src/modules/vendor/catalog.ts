import type { BusinessModule } from "../../platform/db.js";

/** What a vendor picks first when adding a business: one category per module, as in v1. */
export const CATEGORIES: readonly { module: BusinessModule; label: string; description: string }[] = [
  { module: "pod", label: "Print on demand", description: "Custom printing, merchandise and branding on order" },
  { module: "events", label: "Events and tournaments", description: "Sell tickets and manage live events" },
  { module: "coaching", label: "Coaching & classes", description: "Tutoring, fitness and skill coaching" },
  { module: "stays", label: "PG & hostel stays", description: "Rooms and beds by the month" },
  { module: "turf", label: "Sports & turf", description: "Grounds and courts booked by the slot" },
  { module: "shop", label: "Local shops", description: "Sell products in your city, delivered or picked up" },
  { module: "grocery", label: "Groceries", description: "Groceries in fixed packs, delivered in slots or as soon as possible" },
  // Listed for its state and labels only: freelancers start at POST /v1/gigs/me, and POST /v1/vendor/businesses refuses it.
  { module: "gigs", label: "Freelancers", description: "Design, editing, writing and other work sold as fixed packages" },
  { module: "salon", label: "Salon & spa", description: "Hair, beauty, grooming and spa services booked by appointment" },
  { module: "clinic", label: "Hospitals & clinics", description: "Doctor consultations booked by appointment" },
  { module: "halls", label: "Function halls & banquets", description: "Halls for weddings, parties and events, booked by the date and session" },
  { module: "gym", label: "Gyms & fitness", description: "Memberships, day passes and trials, with check-in at the desk" },
];

export const BUSINESS_TYPES = [
  "print_shop",
  "concert",
  "sports_event",
  "meetup",
  "coaching",
  "pg",
  "hostel",
  "coliving",
  "turf",
  "sports_complex",
  "court",
  "clothing",
  "electronics",
  "grocery",
  "gifts",
  "bakery",
  "general_store",
  "supermarket",
  "kirana",
  "fruits_vegetables",
  "dairy",
  "freelancer",
  "salon",
  "spa",
  "barber",
  "beauty_parlour",
  "clinic",
  "dental",
  "hospital",
  "diagnostic",
  "function_hall",
  "banquet_hall",
  "convention_centre",
  "party_hall",
  "gym",
  "fitness_studio",
] as const;
export type BusinessType = (typeof BUSINESS_TYPES)[number];

export const TYPES: readonly {
  id: BusinessType;
  module: BusinessModule;
  label: string;
  description: string;
  examples: string;
  namePlaceholder: string;
  detailHint: string;
}[] = [
  {
    id: "print_shop",
    module: "pod",
    label: "Print on demand",
    description: "Custom printing, apparel, merchandise and branding, made to order",
    examples: "Print shop, merch, banners, corporate and event printing",
    namePlaceholder: "e.g. City Print Hub",
    detailHint: "You'll pick the print categories you serve and your area after this step.",
  },
  {
    id: "concert",
    module: "events",
    label: "Concerts & live shows",
    description: "Live events, festivals, performances",
    examples: "Concert hall, event organiser",
    namePlaceholder: "e.g. Live Arena",
    detailHint: "Describe your venue or brand. Event listings come after onboarding.",
  },
  {
    id: "sports_event",
    module: "events",
    label: "Sports events",
    description: "Matches, tournaments, ticketed sports",
    examples: "Stadium, sports club events",
    namePlaceholder: "e.g. Champions Turf Events",
    detailHint: "Your organisation name and where events are held.",
  },
  {
    id: "meetup",
    module: "events",
    label: "Workshops & meetups",
    description: "Meetups, workshops, talks and online sessions",
    examples: "Community group, workshop host, webinar organiser",
    namePlaceholder: "e.g. Hyderabad Makers",
    detailHint: "Your group or brand name. Events can be at a venue or online.",
  },
  {
    id: "coaching",
    module: "coaching",
    label: "Coaching & classes",
    description: "Tutoring, fitness, skill coaching",
    examples: "Tuition, yoga, music class",
    namePlaceholder: "e.g. Ace Coaching",
    detailHint: "Your coaching brand or academy name.",
  },
  {
    id: "pg",
    module: "stays",
    label: "PG",
    description: "Paying guest rooms with meals and house rules",
    examples: "Boys PG, girls PG, co-ed PG",
    namePlaceholder: "e.g. Green Nest PG",
    detailHint: "The name residents know your PG by. Rooms and beds come after this step.",
  },
  {
    id: "hostel",
    module: "stays",
    label: "Hostel",
    description: "Shared dorms and rooms for students and working people",
    examples: "Student hostel, working professionals hostel",
    namePlaceholder: "e.g. Campus Stay Hostel",
    detailHint: "The name residents know your hostel by. Rooms and beds come after this step.",
  },
  {
    id: "coliving",
    module: "stays",
    label: "Co-living",
    description: "Furnished shared homes with private rooms and common spaces",
    examples: "Co-living homes, shared flats, serviced rooms",
    namePlaceholder: "e.g. Nest Co-living Koramangala",
    detailHint: "The name residents know your home by. Rooms and beds come after this step.",
  },
  {
    id: "turf",
    module: "turf",
    label: "Turf & ground",
    description: "Football, cricket and other turfs booked by the hour",
    examples: "Football turf, box cricket, cricket nets",
    namePlaceholder: "e.g. Kick Off Arena",
    detailHint: "The name players know your turf by. Grounds, courts and prices come after this step.",
  },
  {
    id: "sports_complex",
    module: "turf",
    label: "Sports complex",
    description: "Several courts and sports at one venue",
    examples: "Multi-sport arena, club, academy with courts",
    namePlaceholder: "e.g. Play Arena Sports Complex",
    detailHint: "Your complex's name. Add each court and its sport after this step.",
  },
  {
    id: "court",
    module: "turf",
    label: "Courts",
    description: "Badminton, pickleball, tennis or other courts by the slot",
    examples: "Badminton hall, pickleball courts, tennis court",
    namePlaceholder: "e.g. Smash Badminton Courts",
    detailHint: "The name players know your courts by. Courts and prices come after this step.",
  },
  {
    id: "clothing",
    module: "shop",
    label: "Clothing & footwear",
    description: "Clothes, shoes and accessories in sizes and colours",
    examples: "Boutique, menswear, kids' wear, shoe store",
    namePlaceholder: "e.g. Style Street Boutique",
    detailHint: "The name customers know your shop by. Delivery, returns and products come after this step.",
  },
  {
    id: "electronics",
    module: "shop",
    label: "Electronics & mobiles",
    description: "Phones, accessories, gadgets and appliances",
    examples: "Mobile store, accessories, computer shop",
    namePlaceholder: "e.g. City Mobiles",
    detailHint: "The name customers know your shop by. Delivery, returns and products come after this step.",
  },
  {
    id: "grocery",
    module: "shop",
    label: "Grocery & daily needs",
    description: "Groceries, fruit, vegetables and household items",
    examples: "Kirana, supermarket, organic store",
    namePlaceholder: "e.g. Fresh Mart",
    detailHint: "The name customers know your shop by. Delivery, returns and products come after this step.",
  },
  {
    id: "gifts",
    module: "shop",
    label: "Gifts & flowers",
    description: "Gifts, flowers, toys and stationery",
    examples: "Gift shop, florist, toy store, stationery",
    namePlaceholder: "e.g. Petals & Presents",
    detailHint: "The name customers know your shop by. Delivery, returns and products come after this step.",
  },
  {
    id: "bakery",
    module: "shop",
    label: "Bakery & sweets",
    description: "Cakes, bakes and sweets made fresh",
    examples: "Bakery, cake studio, sweet shop",
    namePlaceholder: "e.g. Sweet Crumbs Bakery",
    detailHint: "The name customers know your shop by. Delivery, returns and products come after this step.",
  },
  {
    id: "general_store",
    module: "shop",
    label: "General store",
    description: "Anything else sold from a local shop",
    examples: "Department store, home goods, books",
    namePlaceholder: "e.g. Corner Store",
    detailHint: "The name customers know your shop by. Delivery, returns and products come after this step.",
  },
  {
    id: "supermarket",
    module: "grocery",
    label: "Supermarket",
    description: "Groceries, fresh food and household needs under one roof",
    examples: "Supermarket, mini mart, hypermarket",
    namePlaceholder: "e.g. Daily Basket Supermart",
    detailHint: "The name customers know your store by. Delivery slots, returns and products come after this step.",
  },
  {
    id: "kirana",
    module: "grocery",
    label: "Kirana & general stores",
    description: "Staples, packaged food and daily needs from the neighbourhood store",
    examples: "Kirana store, provision store, organic store",
    namePlaceholder: "e.g. Lakshmi Kirana",
    detailHint: "The name customers know your store by. Delivery slots, returns and products come after this step.",
  },
  {
    id: "fruits_vegetables",
    module: "grocery",
    label: "Fruits & vegetables",
    description: "Fresh fruit and vegetables, by the pack",
    examples: "Vegetable shop, fruit stall, farm fresh store",
    namePlaceholder: "e.g. Green Leaf Fresh",
    detailHint: "The name customers know your store by. Delivery slots and products come after this step.",
  },
  {
    id: "dairy",
    module: "grocery",
    label: "Dairy & eggs",
    description: "Milk, curd, paneer, butter and eggs",
    examples: "Milk booth, dairy store, egg shop",
    namePlaceholder: "e.g. Nandini Dairy Point",
    detailHint: "The name customers know your store by. Delivery slots and products come after this step.",
  },
  {
    id: "freelancer",
    module: "gigs",
    label: "Freelancer",
    description: "Design, editing, writing and other work sold as fixed packages",
    examples: "Logo designer, video editor, photographer, translator",
    namePlaceholder: "e.g. Asha Rao",
    detailHint: "Made with Start freelancing, one per person; it isn't added here.",
  },
  {
    id: "salon",
    module: "salon",
    label: "Salon",
    description: "Haircuts, colour, styling and beauty services",
    examples: "Unisex salon, hair studio, beauty salon",
    namePlaceholder: "e.g. Glow Unisex Salon",
    detailHint: "The name customers know your salon by. Stylists, services and hours come after this step.",
  },
  {
    id: "spa",
    module: "salon",
    label: "Spa & wellness",
    description: "Massages, body treatments and relaxation",
    examples: "Day spa, ayurvedic spa, wellness centre",
    namePlaceholder: "e.g. Serene Day Spa",
    detailHint: "The name customers know your spa by. Therapists, treatments and hours come after this step.",
  },
  {
    id: "barber",
    module: "salon",
    label: "Barber shop",
    description: "Haircuts, shaves and beard grooming",
    examples: "Barber shop, men's grooming lounge",
    namePlaceholder: "e.g. Sharp Cuts Barbers",
    detailHint: "The name customers know your shop by. Barbers, services and hours come after this step.",
  },
  {
    id: "beauty_parlour",
    module: "salon",
    label: "Beauty parlour",
    description: "Threading, waxing, facials, makeup and bridal",
    examples: "Ladies' parlour, bridal studio, nail studio",
    namePlaceholder: "e.g. Roop Beauty Parlour",
    detailHint: "The name customers know your parlour by. Staff, services and hours come after this step.",
  },
  {
    id: "clinic",
    module: "clinic",
    label: "Clinic",
    description: "A doctor's or a group practice's consultations",
    examples: "General physician, skin clinic, child specialist, physiotherapy",
    namePlaceholder: "e.g. Sunrise Family Clinic",
    detailHint: "The name patients know your clinic by. Doctors, consultations and hours come after this step.",
  },
  {
    id: "dental",
    module: "clinic",
    label: "Dental clinic",
    description: "Check-ups, cleaning and dental treatment",
    examples: "Dental clinic, orthodontist",
    namePlaceholder: "e.g. Bright Smile Dental",
    detailHint: "The name patients know your clinic by. Dentists, consultations and hours come after this step.",
  },
  {
    id: "hospital",
    module: "clinic",
    label: "Hospital",
    description: "Out-patient consultations across departments",
    examples: "Multi-speciality hospital, nursing home",
    namePlaceholder: "e.g. City Care Hospital",
    detailHint: "The name patients know your hospital by. Doctors, departments and OPD hours come after this step.",
  },
  {
    id: "diagnostic",
    module: "clinic",
    label: "Diagnostic centre",
    description: "Consultations at a lab or scan centre",
    examples: "Diagnostic centre, polyclinic",
    namePlaceholder: "e.g. Precision Diagnostics",
    detailHint: "The name patients know your centre by. Doctors, consultations and hours come after this step.",
  },
  {
    id: "function_hall",
    module: "halls",
    label: "Function hall",
    description: "A hall for weddings, receptions and family functions",
    examples: "Kalyana mandapam, marriage hall, community hall",
    namePlaceholder: "e.g. Sri Lakshmi Function Hall",
    detailHint: "The name guests know your hall by. Venues, halls, sessions and packages come after this step.",
  },
  {
    id: "banquet_hall",
    module: "halls",
    label: "Banquet hall",
    description: "Banquets with catering for weddings, parties and corporate events",
    examples: "Hotel banquet, banquet and lawn",
    namePlaceholder: "e.g. Grand Royal Banquets",
    detailHint: "The name guests know your banquets by. Venues, halls, sessions and packages come after this step.",
  },
  {
    id: "convention_centre",
    module: "halls",
    label: "Convention centre",
    description: "Large halls for conferences, exhibitions and big weddings",
    examples: "Convention centre, exhibition hall",
    namePlaceholder: "e.g. Pearl Convention Centre",
    detailHint: "The name people know your centre by. Venues, halls, sessions and packages come after this step.",
  },
  {
    id: "party_hall",
    module: "halls",
    label: "Party hall",
    description: "Smaller halls for birthdays, get-togethers and small events",
    examples: "Party hall, rooftop party venue",
    namePlaceholder: "e.g. Celebrations Party Hall",
    detailHint: "The name guests know your hall by. Venues, halls, sessions and packages come after this step.",
  },
  {
    id: "gym",
    module: "gym",
    label: "Gym",
    description: "Weights, cardio and training, sold as memberships",
    examples: "Gym, health club, CrossFit box",
    namePlaceholder: "e.g. Iron Temple Fitness",
    detailHint: "The name members know your gym by. Plans, trainers and hours come after this step.",
  },
  {
    id: "fitness_studio",
    module: "gym",
    label: "Fitness studio",
    description: "Yoga, Zumba, Pilates and group classes, sold as memberships",
    examples: "Yoga studio, dance fitness, Pilates studio",
    namePlaceholder: "e.g. Flow Yoga Studio",
    detailHint: "The name members know your studio by. Plans, trainers and hours come after this step.",
  },
];

export const typeOf = (id: BusinessType) => TYPES.find((t) => t.id === id)!;
/** The type an older business gets when it has none. */
export const DEFAULT_TYPE: Record<BusinessModule, BusinessType> = {
  pod: "print_shop",
  events: "concert",
  coaching: "coaching",
  stays: "pg",
  turf: "turf",
  shop: "general_store",
  grocery: "supermarket",
  gigs: "freelancer",
  salon: "salon",
  clinic: "clinic",
  halls: "function_hall",
  gym: "gym",
};

const APPAREL_SIZES = ["XS", "S", "M", "L", "XL", "XXL", "3XL"];
const PAPER_SIZES = ["A6", "A5", "A4", "A3", "A2", "A1", "Custom"];
const APPAREL_PRINT = ["Screen Print", "Digital / DTG", "Sublimation", "Vinyl", "Embroidery"];
const PAPER_PRINT = ["Digital", "Offset", "UV Print"];
const COLOURS = ["Full Colour", "Black & White", "Single Colour", "Custom Palette"];
const APPAREL_SIDES = ["Front", "Back", "Both"];
/** Shown to customers once the shop turns them on, so a shop that charges extra for "Back" never gets one of these for free. */
const APPAREL_POSITIONS = ["Front top", "Front centre", "Front bottom", "Back top", "Back centre", "Back bottom", "Left sleeve", "Right sleeve"];
const FABRIC_COLOURS = [
  "White", "Black", "Grey", "Navy", "Royal Blue", "Sky Blue", "Red", "Maroon",
  "Green", "Bottle Green", "Yellow", "Orange", "Pink", "Purple", "Brown", "Beige",
];
/** What the print itself is made in, apart from the cloth. */
const INK_COLOURS = ["White", "Black", "Red", "Blue", "Green", "Yellow", "Orange", "Pink", "Purple", "Gold", "Silver"];
const FABRICS = ["Cotton", "Polyester", "Cotton Blend", "Other"];

export const POD_PRODUCTS = [
  "tshirts",
  "hoodies",
  "jerseys",
  "business_cards",
  "posters",
  "flex_banners",
  "stickers",
  "invitations",
  "photo_prints",
  "documents",
] as const;
export type PodProduct = (typeof POD_PRODUCTS)[number];

/** Priced by the unit (base price plus extras) or, for documents, by the page. */
export type PricingModel = "per_unit" | "per_page";
/** "Fabric colour" and "Ink colour" are worded for people because apps from before it show an option they don't know by its key. */
export type UnitOption = "sides" | "size" | "printType" | "material" | "color" | "Fabric colour" | "Ink colour";
export type PageOption = "paperSize" | "binding" | "doubleSided";

/** What customers see products under. */
export const PRODUCT_GROUPS = ["Documents & cards", "Posters, banners & photos", "Merchandise"] as const;
export type ProductGroup = (typeof PRODUCT_GROUPS)[number];

export interface PodProductInfo {
  id: PodProduct;
  group: ProductGroup;
  label: string;
  description: string;
  pricing: PricingModel;
  /** The smallest order a customer can place, unless the vendor sets a higher one. */
  minQuantity: number;
  /** The values a vendor can charge extra for, by option. */
  options: Partial<Record<UnitOption | PageOption, readonly string[]>>;
  /** Values customers see only once the shop turns them on. The rest are on until it turns them off. */
  optIn?: Partial<Record<UnitOption | PageOption, readonly string[]>>;
}

const product = (
  id: PodProduct,
  label: string,
  description: string,
  o: { group: ProductGroup; minQuantity?: number; sizes?: string[]; materials?: string[]; printTypes?: string[]; colors?: string[]; sides?: string[] },
): PodProductInfo => ({
  id,
  group: o.group,
  label,
  description,
  pricing: "per_unit",
  minQuantity: o.minQuantity ?? 1,
  options: {
    ...(o.sides ? { sides: [...o.sides, ...APPAREL_POSITIONS], "Fabric colour": FABRIC_COLOURS, "Ink colour": INK_COLOURS } : {}),
    size: o.sizes ?? APPAREL_SIZES,
    printType: o.printTypes ?? APPAREL_PRINT,
    material: o.materials ?? FABRICS,
    color: o.colors ?? COLOURS,
  },
  ...(o.sides ? { optIn: { sides: APPAREL_POSITIONS, "Fabric colour": FABRIC_COLOURS, "Ink colour": INK_COLOURS } } : {}),
});

/** The v1 print catalog. */
export const PRODUCTS: readonly PodProductInfo[] = [
  product("tshirts", "T-Shirts", "Custom printed tees", { group: "Merchandise", sides: APPAREL_SIDES }),
  product("hoodies", "Hoodies", "Hooded sweatshirts", { group: "Merchandise", sides: APPAREL_SIDES }),
  product("jerseys", "Jerseys", "Team & sports jerseys", { group: "Merchandise", printTypes: ["Sublimation", "Screen Print", "Heat Transfer", "Embroidery"], sides: APPAREL_SIDES }),
  product("business_cards", "Business Cards", "Professional visiting cards", { group: "Documents & cards",
    minQuantity: 100,
    sizes: ["Standard (90×54 mm)", "Square", "Mini", "Custom"],
    materials: ["300 GSM Art Card", "350 GSM Premium", "Textured", "Kraft"],
    printTypes: ["Single-sided", "Double-sided", "Matte lamination", "Gloss lamination"],
    colors: ["Full Colour", "Black & White", "Single Colour"],
  }),
  product("posters", "Posters", "Posters & wall prints", { group: "Posters, banners & photos", sizes: PAPER_SIZES, materials: ["Art Paper", "Matte", "Glossy", "Canvas"], printTypes: PAPER_PRINT }),
  product("flex_banners", "Flex Banners", "Outdoor & event banners", { group: "Posters, banners & photos",
    sizes: ["2×3 ft", "3×5 ft", "4×6 ft", "6×8 ft", "Custom"],
    materials: ["Flex Vinyl", "Star Flex", "Backlit", "Fabric"],
    printTypes: ["Frontlit", "Backlit", "Star flex", "Mesh"],
    colors: ["Full Colour"],
  }),
  product("stickers", "Stickers", "Labels & sticker sheets", { group: "Merchandise",
    minQuantity: 25,
    sizes: ["Small (5 cm)", "Medium (8 cm)", "Large (12 cm)", "Custom shape"],
    materials: ["Vinyl", "Paper", "Transparent", "Holographic"],
    printTypes: ["Die-cut", "Kiss-cut", "Sheet stickers"],
    colors: ["Full Colour", "Single Colour", "White ink"],
  }),
  product("invitations", "Invitations", "Wedding & event invites", { group: "Documents & cards",
    minQuantity: 25,
    sizes: PAPER_SIZES,
    materials: ["Textured", "Matte", "Glossy", "Handmade paper"],
    printTypes: ["Flat card", "Folded card", "With envelope"],
  }),
  product("photo_prints", "Photo Prints", "Photo lab prints", { group: "Posters, banners & photos",
    sizes: ["4×6 in", "5×7 in", "8×10 in", "12×18 in", "Custom"],
    materials: ["Glossy", "Matte", "Lustre", "Canvas"],
    printTypes: ["Standard print", "Canvas wrap", "Framed (vendor quote)"],
    colors: ["Full Colour"],
  }),
  {
    id: "documents",
    group: "Documents & cards",
    label: "Document Printing",
    description: "Documents, reports & xerox",
    pricing: "per_page",
    minQuantity: 1,
    options: { paperSize: PAPER_SIZES, binding: ["None", "Stapled", "Spiral bind", "Soft cover"], doubleSided: ["Double-sided"] },
  },
];

/** "Custom" or "Custom shape": the customer gives the width and height. */
export const isCustomSize = (value: string | undefined) => !!value?.startsWith("Custom");
const CM_PER = { cm: 1, in: 2.54, ft: 30.48 } as const;
export type SizeUnit = keyof typeof CM_PER;
/** The largest custom size, either way round: 10 × 20 ft for banners, A0 for the rest. */
const customMax = (id: PodProduct) => (id === "flex_banners" ? { short: 304.8, long: 609.6, label: "10 × 20 ft (about 3 × 6 m)" } : { short: 84.1, long: 118.9, label: "A0 (84.1 × 118.9 cm)" });

/** Why a custom size can't be printed, or null when it can. */
export function customSizeProblem(id: PodProduct, size: { width: number; height: number; unit: SizeUnit }): string | null {
  const [short, long] = [size.width * CM_PER[size.unit], size.height * CM_PER[size.unit]].sort((a, b) => a - b) as [number, number];
  const max = customMax(id);
  if (short < 1) return "Each side must be at least 1 cm.";
  // A hair of room, so 10 ft typed in inches isn't refused for rounding.
  return short > max.short + 0.01 || long > max.long + 0.01 ? `The largest custom size is ${max.label}.` : null;
}

/** What a shop lets customers choose for a product: its own choice where it made one, in catalog order. An option with nothing left is gone. */
export function offeredOf(info: PodProductInfo, offered: { option: string; values: string[] }[] = []): Record<string, string[]> {
  const result: Record<string, string[]> = {};
  for (const [option, all] of Object.entries(info.options)) {
    const chosen = offered.find((o) => o.option === option)?.values;
    const optIn = info.optIn?.[option as keyof typeof info.options] ?? [];
    const values = all.filter((v) => (chosen ? chosen.includes(v) || v === "None" : !optIn.includes(v)));
    if (values.some((v) => v !== "None")) result[option] = values;
  }
  return result;
}

export const productOf = (id: PodProduct) => PRODUCTS.find((p) => p.id === id)!;

export const MAX_POD_CITIES = 50;
export const MAX_TURNAROUND_DAYS = 30;
export const MAX_PRICE_TIERS = 10;
