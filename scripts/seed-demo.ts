/**
 * Fills the dev database with a client demo: new businesses with photos, listings, posts, follows, orders in every state,
 * delivery partners and payout accounts, on four existing accounts and fifteen new demo logins. Function halls, gyms, groceries,
 * salons and spas, clinics and sports grounds included. Everything goes through the real API routes, in-process, against
 * ruxstar_dev; only SMS, identity checks, payments and push are stood in for.
 *
 *   npm run seed:demo                          dry run: checks the accounts and prints the plan
 *   npm run seed:demo -- --apply               writes it, once
 *   npm run seed:demo -- --apply --resume      carries on after a stop, or adds the steps a finished run doesn't have yet
 *   npm run seed:demo -- --refresh --apply     just before a demo: fresh orders to accept and a fresh delivery offer
 *   npm run seed:demo -- --remove              lists what it made
 *   npm run seed:demo -- --remove --apply      deletes it
 *
 * Writes only to ruxstar_dev. Logins for the new accounts go to .temp/demo-accounts.txt; nothing secret is printed.
 */
import { execSync } from "node:child_process";
import { randomBytes, randomInt, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import type { FastifyBaseLogger, FastifyInstance, FastifyRequest } from "fastify";
import { ObjectId, type Collection, type Document } from "mongodb";
import { PDFDocument, StandardFonts } from "pdf-lib";
import sharp from "sharp";
import { createChatPhotoStore } from "../src/adapters/chat-photos.js";
import { FakeGateway } from "../src/adapters/payments.js";
import { createMediaStore, createPhotoStore, type PhotoStore } from "../src/adapters/photos.js";
import { createPrintFileStore, type PrintFileStore } from "../src/adapters/print-files.js";
import type { PushSender } from "../src/adapters/push.js";
import type { SmsSender } from "../src/adapters/sms.js";
import { FakeVerifier } from "../src/adapters/verification.js";
import { buildApp } from "../src/app.js";
import { ConfigError, loadConfig, type Config } from "../src/config.js";
import { startSession } from "../src/modules/account/sessions.js";
import { refreshRating } from "../src/modules/reviews/reviews.js";
import { productOf, type PodProduct } from "../src/modules/vendor/catalog.js";
import { signAccessToken } from "../src/platform/auth.js";
import { createDatabase, type BusinessDoc, type Database } from "../src/platform/db.js";

export const DEMO_DB = "ruxstar_dev";
/** Every request comes from this documentation-only address, so the audit entries it writes can be found again. */
const SEEDER_IP = "198.51.100.77";
const RUN_ID = "run";
const RETURN_TO = "ruxstar://orders";
const HERE = dirname(fileURLToPath(import.meta.url));
const TEMP = resolve(HERE, "..", ".temp");
const IMAGE_DIR = join(TEMP, "demo-images");
const ACCOUNTS_FILE = join(TEMP, "demo-accounts.txt");

/** A refusal or a failed step. Its message is safe to print. */
export class SeedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SeedError";
  }
}

// JSON from the API, read loosely: the routes' own schemas already checked it.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Data = any;
type Point = { lat: number; lng: number };
type Home = { line: string; area: string; city: string; pincode: string; point: Point };

// The four accounts that already exist. The admin only approves and switches; its own data is never changed.
const EXISTING = {
  owner: { phone: "+917777912365", label: "vendor" },
  customer: { phone: "+919182465856", label: "customer" },
  rider: { phone: "+918885194997", label: "delivery partner" },
  admin: { phone: "+919949945193", label: "Ruxstar admin", username: "ruxstar.admin" },
} as const;
type ExistingKey = keyof typeof EXISTING;

const CUSTOMER_HOME: Home = { line: "Flat 302, Sai Residency, Bantumilli Road", area: "Bantumilli Road", city: "Gudivada", pincode: "521301", point: { lat: 16.4318, lng: 80.9991 } };

interface Person {
  key: string;
  role: "vendor" | "customer" | "rider";
  name: string;
  username: string;
  phone: string;
  gender: "female" | "male";
  avatar: string;
  kyc: boolean;
  home: Home;
  note: string;
}

const PEOPLE: Person[] = [
  { key: "vijaya", role: "vendor", name: "Vijaya Lakshmi Pendyala", username: "vijaya_prints", phone: "9000000101", gender: "female", avatar: "avatar_vijaya", kyc: true, note: "Vijaya Prints, Vijayawada",
    home: { line: "Flat 101, Krishna Towers, Governorpet", area: "Governorpet", city: "Vijayawada", pincode: "520002", point: { lat: 16.5148, lng: 80.6302 } } },
  { key: "arjun", role: "vendor", name: "Arjun Varma Kalidindi", username: "hyd_sportshub", phone: "9000000102", gender: "male", avatar: "avatar_arjun", kyc: true, note: "Hyderabad Sports Hub, Kondapur",
    home: { line: "Villa 14, Whitefields Road", area: "Kondapur", city: "Hyderabad", pincode: "500084", point: { lat: 17.4628, lng: 78.3649 } } },
  { key: "srinivas", role: "vendor", name: "Srinivasa Rao Gaddam", username: "ameerpet_hostel", phone: "9000000103", gender: "male", avatar: "avatar_srinivas", kyc: true, note: "Ameerpet Boys Hostel",
    home: { line: "H.No 7-1-48, Mythrivanam Road", area: "Ameerpet", city: "Hyderabad", pincode: "500038", point: { lat: 17.4379, lng: 78.4489 } } },
  { key: "lakshmi", role: "customer", name: "Lakshmi Prasanna Bandi", username: "lakshmi_prasanna", phone: "9000000104", gender: "female", avatar: "avatar_lakshmi", kyc: true, note: "Hyderabad",
    home: { line: "Flat 3B, Srinivasa Residency, Srinivasa Nagar", area: "Ameerpet", city: "Hyderabad", pincode: "500038", point: { lat: 17.4362, lng: 78.4432 } } },
  { key: "saikiran", role: "customer", name: "Sai Kiran Reddy", username: "saikiran_reddy", phone: "9000000105", gender: "male", avatar: "avatar_saikiran", kyc: true, note: "Gudivada",
    home: { line: "H.No 4-56, Mandapadu Road", area: "Mandapadu", city: "Gudivada", pincode: "521301", point: { lat: 16.4452, lng: 80.9893 } } },
  { key: "divya", role: "customer", name: "Divya Sri Kommineni", username: "divya_sri", phone: "9000000106", gender: "female", avatar: "avatar_divya", kyc: false, note: "Vijayawada",
    home: { line: "Flat 204, Sri Sai Towers, Patamata", area: "Patamata", city: "Vijayawada", pincode: "520010", point: { lat: 16.4935, lng: 80.6625 } } },
  { key: "ravi", role: "customer", name: "Ravi Teja Chowdary", username: "raviteja_c", phone: "9000000107", gender: "male", avatar: "avatar_ravi", kyc: true, note: "Hyderabad",
    home: { line: "Flat 5B, Lumbini Enclave", area: "Madhapur", city: "Hyderabad", pincode: "500081", point: { lat: 17.4486, lng: 78.3908 } } },
  { key: "harika", role: "customer", name: "Harika Nallamothu", username: "harika_n", phone: "9000000108", gender: "female", avatar: "avatar_harika", kyc: false, note: "Gudivada",
    home: { line: "Door 12-3-7, Gowri Shankar Puram", area: "Gowri Shankar Puram", city: "Gudivada", pincode: "521301", point: { lat: 16.4371, lng: 81.004 } } },
  { key: "naveen", role: "rider", name: "Naveen Kumar Yadav", username: "naveen_rides", phone: "9000000109", gender: "male", avatar: "avatar_naveen", kyc: true, note: "Vijayawada",
    home: { line: "H.No 32-14-5, Bhavanipuram", area: "Bhavanipuram", city: "Vijayawada", pincode: "520012", point: { lat: 16.5332, lng: 80.5975 } } },
  { key: "ramakrishna", role: "vendor", name: "Ramakrishna Prasad Yarlagadda", username: "rk_banquets", phone: "9000000110", gender: "male", avatar: "avatar_ramakrishna", kyc: true,
    note: "Sri Venkateswara Banquets, Hyderabad; Kanaka Durga Kalyana Mandapam, Vijayawada",
    home: { line: "Villa 9, Vasanth Nagar Colony", area: "Kukatpally", city: "Hyderabad", pincode: "500072", point: { lat: 17.4948, lng: 78.3996 } } },
  { key: "sravanthi", role: "vendor", name: "Sravanthi Gorantla", username: "sravanthi_fitness", phone: "9000000111", gender: "female", avatar: "avatar_sravanthi", kyc: true,
    note: "Iron Paradise Fitness, Hyderabad; Shakti Women's Yoga & Fitness, Vijayawada",
    home: { line: "Flat 701, Cyber Meadows", area: "Madhapur", city: "Hyderabad", pincode: "500081", point: { lat: 17.4462, lng: 78.3866 } } },
  { key: "suresh", role: "vendor", name: "Suresh Babu Chennupati", username: "suresh_groceries", phone: "9000000112", gender: "male", avatar: "avatar_suresh", kyc: true,
    note: "Annapurna Supermarket, Hyderabad; Sri Balaji Kirana, Gudivada",
    home: { line: "H.No 11-8-23, Eluru Road", area: "Near Bus Stand", city: "Gudivada", pincode: "521301", point: { lat: 16.4381, lng: 80.9948 } } },
  { key: "anitha", role: "vendor", name: "Anitha Rani Vemuri", username: "anitha_salons", phone: "9000000113", gender: "female", avatar: "avatar_anitha", kyc: true,
    note: "Glow Unisex Salon, Hyderabad; Serene Ayurvedic Spa, Vijayawada",
    home: { line: "Flat 402, Lakshmi Enclave, Moghalrajpuram", area: "Moghalrajpuram", city: "Vijayawada", pincode: "520010", point: { lat: 16.5078, lng: 80.6413 } } },
  { key: "ramana", role: "vendor", name: "Venkata Ramana Tummala", username: "dr_ramana", phone: "9000000114", gender: "male", avatar: "avatar_ramana", kyc: true,
    note: "Sai Family Clinic, Gudivada; Smile Care Dental & Skin Clinic, Vijayawada",
    home: { line: "Door 6-2-14, Rajendra Nagar", area: "Rajendra Nagar", city: "Gudivada", pincode: "521301", point: { lat: 16.4347, lng: 80.9921 } } },
  { key: "kiran", role: "vendor", name: "Kiran Kumar Kolli", username: "guntur_arena", phone: "9000000115", gender: "male", avatar: "avatar_kiran", kyc: true,
    note: "Guntur Sports Arena, Guntur",
    home: { line: "H.No 4-14-9, Brodipet 2nd Lane", area: "Brodipet", city: "Guntur", pincode: "522002", point: { lat: 16.3021, lng: 80.4417 } } },
];

/** Unsplash photos (Unsplash License: free to use, no attribution required), matched by hand to what they show. */
const IMAGES: Record<string, { id: string; what: string; face?: boolean }> = {
  badminton_jump: { id: "1626224583764-f87db24ac4ea", what: "badminton player on an indoor court" },
  badminton_racket: { id: "1521537634581-0dced2fee2ef", what: "badminton racket and shuttlecock" },
  badminton_player: { id: "1599474924187-334a4ae5bd3c", what: "badminton player with racket" },
  football_ball: { id: "1575361204480-aadea25e6e68", what: "football on turf" },
  football_boots: { id: "1529900748604-07564a03e7a6", what: "football boots on artificial turf" },
  football_night: { id: "1431324155629-1a6deb1dec8d", what: "floodlit football pitch at night" },
  football_stadium: { id: "1489944440615-453fc2b6a9a9", what: "football stadium" },
  football_balls: { id: "1551958219-acbc608c6377", what: "footballs on grass" },
  concert_light: { id: "1470229722913-7c0e2dbbafd3", what: "concert crowd and stage light" },
  concert_colour: { id: "1514525253161-7a46d19cd819", what: "concert crowd with colourful lights" },
  concert_singer: { id: "1493225457124-a3eb161ffa5f", what: "singer on stage" },
  concert_crowd: { id: "1459749411175-04bf5292ceea", what: "crowd at a live show" },
  concert_stage: { id: "1540039155733-5bb30b53aa14", what: "crowd facing a lit stage" },
  comedy_stage: { id: "1585699324551-f6c309eedeca", what: "audience in front of a small stage" },
  comedy_laugh: { id: "1527224857830-43a7acc85260", what: "LAUGH neon sign" },
  comedy_mic: { id: "1516280440614-37939bbacd81", what: "microphone on stage" },
  class_room: { id: "1509062522246-3755977927d7", what: "classroom with teacher and students" },
  class_student: { id: "1596495578065-6e0763fa1178", what: "student smiling at a desk" },
  class_maths: { id: "1635070041078-e363dbe005cb", what: "maths formulas on a blackboard" },
  class_board: { id: "1453733190371-0a9bedd82893", what: "chalkboard with maths" },
  class_online: { id: "1588196749597-9ff075ee6b5b", what: "online class on a laptop" },
  class_laptop: { id: "1516321318423-f06f85e504b3", what: "learning on a laptop" },
  class_group: { id: "1543269865-cbf427effbad", what: "students studying together" },
  room_bed: { id: "1505693416388-ac5ce068fe85", what: "bedroom" },
  room_white: { id: "1595526114035-0d45ed16cfbf", what: "bright white bedroom" },
  room_hotel: { id: "1631049307264-da0ec9d70304", what: "furnished bedroom" },
  room_bunk: { id: "1555854877-bab0e564b8d5", what: "bunk beds in a hostel room" },
  room_bunk_wood: { id: "1520277739336-7bf67edfa768", what: "wooden bunk beds in a hostel" },
  room_living: { id: "1560448204-e02f11c3d0e2", what: "common lounge" },
  room_lounge: { id: "1502672260266-1c1ef2d93688", what: "lounge with plants" },
  food_thali: { id: "1546833999-b9f581a1996d", what: "Indian thali" },
  food_curry: { id: "1585937421612-70a008356fbe", what: "Indian curries" },
  food_paneer: { id: "1567188040759-fb8a883dc6d8", what: "paneer tikka" },
  food_samosa: { id: "1601050690597-df0568f70950", what: "samosas" },
  food_idli: { id: "1589301760014-d929f3979dbc", what: "idli on a banana leaf" },
  grocery_shelves: { id: "1542838132-92c53300491e", what: "vegetable shelves in a grocery" },
  grocery_aisle: { id: "1604719312566-8912e9227c6a", what: "grocery store aisle" },
  grocery_veg: { id: "1579113800032-c38bd7635818", what: "fresh vegetables" },
  grocery_market: { id: "1488459716781-31db52582fe9", what: "vegetable market stall" },
  product_rice: { id: "1586201375761-83865001e31c", what: "rice grains" },
  product_oil: { id: "1474979266404-7eaacbcd87c5", what: "cooking oil" },
  product_milk: { id: "1550583724-b2692b85b150", what: "milk being poured" },
  product_tomatoes: { id: "1546094096-0df4bcaaa337", what: "tomatoes" },
  product_bananas: { id: "1571771894821-ce9b6c11b08e", what: "bananas" },
  product_eggs: { id: "1506976785307-8732e854ad03", what: "eggs in a tray" },
  product_onions: { id: "1618512496248-a07fe83aa8cb", what: "red onions" },
  product_masala: { id: "1596040033229-a9821ebd058d", what: "spices" },
  product_watermelon: { id: "1587049352846-4a222e784d38", what: "watermelon" },
  print_printer: { id: "1612815154858-60aa4c59eaa6", what: "office printer" },
  print_stickers: { id: "1572375992501-4b0892d50c69", what: "wall of printed stickers" },
  print_tee_white: { id: "1521572163474-6864f9cf17ab", what: "white t-shirt" },
  print_tee_black: { id: "1503341504253-dff4815485f1", what: "printed black t-shirt" },
  print_merch: { id: "1633533452148-a9657d2c9a5f", what: "printed merchandise" },
  print_design: { id: "1611532736597-de2d4265fba3", what: "design sketches on a tablet" },
  print_papers: { id: "1562564055-71e051d33c19", what: "printed documents" },
  avatar_vijaya: { id: "1573496359142-b8d87734a5a2", what: "portrait, woman", face: true },
  avatar_arjun: { id: "1557862921-37829c790f19", what: "portrait, man", face: true },
  avatar_srinivas: { id: "1629425733761-caae3b5f2e50", what: "portrait, man", face: true },
  avatar_lakshmi: { id: "1488426862026-3ee34a7d66df", what: "portrait, woman", face: true },
  avatar_saikiran: { id: "1595152772835-219674b2a8a6", what: "portrait, man", face: true },
  avatar_divya: { id: "1580489944761-15a19d654956", what: "portrait, woman", face: true },
  avatar_ravi: { id: "1547425260-76bcadfb4f2c", what: "portrait, man", face: true },
  avatar_harika: { id: "1607746882042-944635dfe10e", what: "portrait, woman", face: true },
  avatar_naveen: { id: "1492562080023-ab3db95bfbce", what: "portrait, man", face: true },
  hall_banquet: { id: "1519167758481-83f550bb49b3", what: "banquet hall with round tables and chandeliers" },
  hall_reception: { id: "1464366400600-7168b8af9bc3", what: "decorated wedding reception tables" },
  hall_table: { id: "1511795409834-ef04bbd61622", what: "dinner table laid with flowers" },
  gym_floor: { id: "1540497077202-7c8a3999166f", what: "gym floor with machines" },
  gym_weights: { id: "1534438327276-14e5300c3a48", what: "dumbbell racks in a gym" },
  gym_lifting: { id: "1517836357463-d25dfeac3438", what: "barbell deadlift" },
  gym_workout: { id: "1571019613454-1cb2f99b2d8b", what: "woman exercising on a mat" },
  yoga_pose: { id: "1575052814086-f385e2e2ad1b", what: "woman in a yoga pose indoors" },
  yoga_group: { id: "1588286840104-8957b019727f", what: "women's yoga class" },
  salon_interior: { id: "1560066984-138dadb4c035", what: "salon chairs and mirrors" },
  salon_tools: { id: "1527799820374-dcf8d9d4a388", what: "hair dryer and brushes" },
  salon_barber: { id: "1503951914875-452162b0f3f1", what: "man at a barber" },
  spa_massage: { id: "1544161515-4ab6ce6db874", what: "oil massage" },
  spa_essentials: { id: "1540555700478-4be289fbecef", what: "spa towel, lotion and tulips" },
  spa_stones: { id: "1600334129128-685c5582fd35", what: "hot stone massage" },
  clinic_reception: { id: "1519494026892-80bbd2d6fd0d", what: "clinic reception" },
  clinic_doctor: { id: "1576091160399-112ba8d25d1d", what: "doctor with a stethoscope" },
  clinic_stethoscope: { id: "1505751172876-fa1923c5c528", what: "stethoscope" },
  dental_room: { id: "1629909613654-28e377c37b09", what: "dental clinic room" },
  dental_checkup: { id: "1606811971618-4486d14f3f99", what: "dental check-up" },
  cricket_stadium: { id: "1540747913346-19e32dc3e97e", what: "floodlit cricket ground" },
  cricket_batsman: { id: "1624526267942-ab0ff8a3e972", what: "batsman at the crease" },
  cricket_ball: { id: "1531415074968-036ba1b575da", what: "cricket ball on grass" },
  product_wheat: { id: "1574323347407-f5e1ad6d020b", what: "wheat grains" },
  product_pulses: { id: "1532336414038-cf19250c5757", what: "bowls of pulses and spices" },
  product_curd: { id: "1488477181946-6428a0291777", what: "curd in glass jars" },
  product_bread: { id: "1509440159596-0249088772ff", what: "loaves of bread" },
  product_chips: { id: "1566478989037-eec170784d0b", what: "packets of chips" },
  product_coffee: { id: "1447933601403-0c6688de566e", what: "coffee beans" },
  product_tea: { id: "1564890369478-c89ca6d9cde9", what: "tea cup and pot" },
  product_chilli: { id: "1583119022894-919a68a3d0e3", what: "red chilli" },
  product_soap: { id: "1600857544200-b2f666a9a2ec", what: "handmade soap bars" },
  avatar_ramakrishna: { id: "1500648767791-00dcc994a43e", what: "portrait, man", face: true },
  avatar_sravanthi: { id: "1531123897727-8f129e1688ce", what: "portrait, woman", face: true },
  avatar_suresh: { id: "1607990281513-2c110a25bd8c", what: "portrait, man", face: true },
  avatar_anitha: { id: "1438761681033-6461ffad8d80", what: "portrait, woman", face: true },
  avatar_ramana: { id: "1622253692010-333f2da6031d", what: "portrait, doctor in scrubs", face: true },
  avatar_kiran: { id: "1564564321837-a57b7070ac4f", what: "portrait, man", face: true },
};

const imageUrl = (name: string) => {
  const image = IMAGES[name]!;
  const size = image.face ? "w=800&h=800&fit=crop&crop=faces" : "w=1600&fit=max";
  return `https://images.unsplash.com/photo-${image.id}?${size}&q=80&fm=jpg`;
};

// Dates in India time, which every listing and slot uses.
const IST_MS = 5.5 * 3600_000;
function istParts(daysAhead: number) {
  const d = new Date(Date.now() + IST_MS + daysAhead * 86_400_000);
  return { y: d.getUTCFullYear(), m: d.getUTCMonth(), d: d.getUTCDate(), day: d.getUTCDay() };
}
const pad = (n: number) => String(n).padStart(2, "0");
const istDate = (daysAhead: number) => {
  const p = istParts(daysAhead);
  return `${p.y}-${pad(p.m + 1)}-${pad(p.d)}`;
};
const istAt = (daysAhead: number, hhmm: string) => {
  const p = istParts(daysAhead);
  const [h, min] = hhmm.split(":").map(Number);
  return new Date(Date.UTC(p.y, p.m, p.d, h!, min!) - IST_MS).toISOString();
};
/** Days from today to the next given weekday (0 Sunday), at least `min` days away. */
const daysUntil = (weekday: number, min = 1) => {
  for (let i = min; i < min + 7; i++) if (istParts(i).day === weekday) return i;
  return min;
};
const firstOfNextMonth = () => {
  const p = istParts(0);
  const next = new Date(Date.UTC(p.y, p.m + 1, 1));
  return `${next.getUTCFullYear()}-${pad(next.getUTCMonth() + 1)}-01`;
};

const maskPhone = (phone: string) => `+91••••${phone.slice(-4)}`;
const rupees = (paise: number) => `₹${(paise / 100).toLocaleString("en-IN")}`;
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
const HEX = /[0-9a-f]{24}/g;

// The run's record in demo_seed.

type StoreKind = "photos" | "media" | "printFiles" | "chatPhotos";

interface RunDoc {
  _id: string;
  status: "running" | "done";
  startedAt: Date;
  finishedAt: Date | null;
  /** Each finished step's result, so --resume skips it. */
  steps: Record<string, unknown>;
  /** Demo key to user id. */
  demoUsers: Record<string, string>;
  /** Ids the API answered with: businesses, listings, orders, posts, follows and the rest. */
  ids: string[];
  /** Every object written to a bucket, with its store. */
  keys: { store: StoreKind; key: string }[];
  /** Sessions minted for the seeder, revoked when it finishes. */
  sessions: string[];
  /** Values changed on things that already existed, put back by --remove. */
  before: { modules: { module: string; field: string; value: unknown }[]; riderState: { online: boolean; city: string | null; point: Point | null } | null };
  /** What the run made, by collection, worked out when it finished. */
  claimed: Record<string, string[]>;
  refreshes: number;
}

interface Actor {
  key: string;
  name: string;
  phone: string;
  userId: ObjectId;
  sessionId: ObjectId;
}

type Say = (line: string) => void;

/** Fastify's logger shape for the bucket adapters, printing only their short messages. */
function adapterLog(say: Say): FastifyBaseLogger {
  const at = (level: string) => (obj: unknown, msg?: string) => {
    const text = typeof obj === "string" ? obj : msg;
    const err = typeof obj === "object" && obj && "err" in obj ? ` (${String((obj as { err: unknown }).err)})` : "";
    if (text) say(`  [${level}] ${text}${err}`);
  };
  const log: Record<string, unknown> = { level: "warn", fatal: at("fatal"), error: at("error"), warn: at("warn"), info: () => {}, debug: () => {}, trace: () => {}, silent: () => {} };
  log.child = () => log;
  return log as unknown as FastifyBaseLogger;
}

interface BucketAuth {
  cachedCredential: unknown;
  getAccessToken(): Promise<unknown>;
}

/**
 * The stores sign in with Application Default Credentials. When those need an interactive Google re-auth,
 * the same account's gcloud CLI login is used instead, held in memory only. The buckets stay the real ones.
 */
async function bucketAuth(stores: object[], say: Say): Promise<void> {
  const auths = stores
    .map((store) => (store as { bucket?: { storage?: { authClient?: BucketAuth } } }).bucket?.storage?.authClient)
    .filter((auth): auth is BucketAuth => Boolean(auth));
  if (!auths.length) return;
  try {
    await Promise.race([auths[0]!.getAccessToken(), sleep(60_000).then(() => Promise.reject(new Error("timed out")))]);
    return;
  } catch {
    // fall through to the CLI login
  }
  let token = "";
  let fetchedAt = 0;
  const fresh = (): string => {
    if (Date.now() - fetchedAt > 40 * 60_000) {
      try {
        token = execSync("gcloud auth print-access-token", { stdio: ["ignore", "pipe", "ignore"], encoding: "utf8", timeout: 60_000 }).trim();
      } catch {
        throw new SeedError("Google sign-in for the buckets has expired (run gcloud auth application-default login), and the gcloud CLI login did not work either.");
      }
      fetchedAt = Date.now();
    }
    return token;
  };
  fresh();
  const credential = {
    getRequestHeaders: async () => new Headers({ authorization: `Bearer ${fresh()}` }),
    getAccessToken: async () => ({ token: fresh() }),
  };
  for (const auth of auths) auth.cachedCredential = credential;
  say("  Google default credentials need a re-auth; bucket uploads use the gcloud CLI login of the same account");
}

/** Images: cached in .temp/demo-images, with the credits beside them. A failed download is skipped. */
async function loadImages(say: Say): Promise<Map<string, Buffer>> {
  mkdirSync(IMAGE_DIR, { recursive: true });
  const images = new Map<string, Buffer>();
  const credits: string[] = [
    "Demo images used by scripts/seed-demo.ts. All from Unsplash under the Unsplash License (https://unsplash.com/license):",
    "free to use, commercially too, without asking or crediting. Photo pages: https://unsplash.com/photos/<id>.",
    "",
  ];
  const missing: string[] = [];
  for (const name of Object.keys(IMAGES)) {
    const file = join(IMAGE_DIR, `${name}.jpg`);
    let data: Buffer | null = existsSync(file) ? readFileSync(file) : null;
    if (!data) {
      try {
        const res = await fetch(imageUrl(name), { signal: AbortSignal.timeout(30_000) });
        const type = res.headers.get("content-type") ?? "";
        if (res.ok && type.startsWith("image/")) {
          data = await sharp(Buffer.from(await res.arrayBuffer())).jpeg({ quality: 85 }).toBuffer();
          writeFileSync(file, data);
        }
      } catch {
        data = null;
      }
    }
    if (!data) {
      missing.push(name);
      continue;
    }
    images.set(name, data);
    credits.push(`${name}.jpg | ${IMAGES[name]!.what} | ${imageUrl(name)} | Unsplash License`);
  }
  writeFileSync(join(IMAGE_DIR, "credits.txt"), `${credits.join("\n")}\n`);
  say(`Images: ${images.size} of ${Object.keys(IMAGES).length} ready in .temp/demo-images${missing.length ? `; skipped ${missing.join(", ")}` : ""}`);
  return images;
}

const escapeXml = (s: string) => s.replace(/[<>&"']/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&apos;" })[c]!);

/** A plain made-up picture: for private uploads (selfie, licence, proof) and when a stock photo could not be fetched. */
async function card(title: string, sub: string, width = 1200, height = 900, colour = "#7c3aed"): Promise<Buffer> {
  const svg = `<svg width="${width}" height="${height}" xmlns="http://www.w3.org/2000/svg"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${colour}"/><stop offset="1" stop-color="#111827"/></linearGradient></defs><rect width="100%" height="100%" fill="url(#g)"/><text x="50%" y="46%" font-family="Arial" font-size="${Math.round(width / 16)}" font-weight="bold" fill="#ffffff" text-anchor="middle">${escapeXml(title)}</text><text x="50%" y="58%" font-family="Arial" font-size="${Math.round(width / 32)}" fill="#e5e7eb" text-anchor="middle">${escapeXml(sub)}</text></svg>`;
  return sharp(Buffer.from(svg)).jpeg({ quality: 85 }).toBuffer();
}

async function notesPdf(title: string, pages: number): Promise<Buffer> {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  for (let i = 1; i <= pages; i++) {
    const page = pdf.addPage([595, 842]);
    page.drawText(title, { x: 56, y: 770, size: 20, font });
    page.drawText(`Page ${i} of ${pages}`, { x: 56, y: 740, size: 12, font });
    for (let line = 0; line < 20; line++) page.drawText(`${i}.${line + 1}  Practice problem and worked solution.`, { x: 56, y: 700 - line * 28, size: 11, font });
  }
  return Buffer.from(await pdf.save());
}

// The plan: what goes where.

const OWNER_BUSINESSES = {
  krishna: {
    module: "events", type: "concert", name: "Krishna Events", phone: "9000000201", photos: ["concert_light", "comedy_stage", "concert_stage"],
    description: "Live music nights, stand-up comedy and cultural shows in Vijayawada.",
    location: { state: "Andhra Pradesh", city: "Vijayawada", doorNo: "Plot 18", building: "Krishna Events Hall", street: "MG Road", area: "Labbipet", pincode: "520010", point: { lat: 16.504, lng: 80.646 } },
  },
  brightminds: {
    module: "coaching", type: "coaching", name: "Bright Minds Academy", phone: "9000000202", photos: ["class_room", "class_maths", "class_group"],
    description: "Maths tuition for classes 8 to 10 and spoken English courses, in Gudivada and online.",
    location: { state: "Andhra Pradesh", city: "Gudivada", doorNo: "2nd Floor", building: "Sri Lakshmi Complex", street: "NTR Stadium Road", area: "Rajendra Nagar", pincode: "521301", point: { lat: 16.4352, lng: 80.9897 } },
  },
  srisai: {
    module: "stays", type: "pg", name: "Sri Sai Ladies PG", phone: "9000000203", photos: ["room_white", "room_bed", "food_thali"],
    description: "Safe, homely PG for women near Ameerpet Metro, with three veg meals a day.",
    location: { state: "Telangana", city: "Hyderabad", doorNo: "H.No 7-1-212/A", building: null, street: "Balkampet Road", area: "Ameerpet", pincode: "500016", point: { lat: 17.441, lng: 78.444 } },
  },
  freshmart: {
    module: "shop", type: "grocery", name: "Fresh Mart", phone: "9000000204", photos: ["grocery_shelves", "grocery_aisle", "grocery_market"],
    description: "Daily groceries, fresh vegetables and dairy in Gudivada, delivered home.",
    location: { state: "Andhra Pradesh", city: "Gudivada", doorNo: "Door 9-12-34", building: null, street: "Eluru Road", area: "Near Bus Stand", pincode: "521301", point: { lat: 16.4389, lng: 80.9962 } },
  },
} as const;

const DEMO_BUSINESSES = {
  vijayaprints: {
    owner: "vijaya", module: "pod", type: "print_shop", name: "Vijaya Prints", phone: "9000000205", photos: ["print_printer", "print_stickers", "print_tee_white"],
    description: "Custom t-shirts, posters, visiting cards, stickers and document printing in Vijayawada.",
    location: { state: "Andhra Pradesh", city: "Vijayawada", doorNo: "Shop 7", building: "Sai Plaza", street: "Eluru Road", area: "Governorpet", pincode: "520002", point: { lat: 16.5143, lng: 80.6295 } },
  },
  sportshub: {
    owner: "arjun", module: "turf", type: "turf", name: "Hyderabad Sports Hub", phone: "9000000206", photos: ["football_night", "football_ball", "football_balls"],
    description: "Floodlit football turf in Kondapur with two courts, open till midnight.",
    location: { state: "Telangana", city: "Hyderabad", doorNo: "Survey No. 66", building: null, street: "Whitefields Road", area: "Kondapur", pincode: "500084", point: { lat: 17.4615, lng: 78.3657 } },
  },
  boyshostel: {
    owner: "srinivas", module: "stays", type: "hostel", name: "Ameerpet Boys Hostel", phone: "9000000207", photos: ["room_bunk", "room_bunk_wood", "food_curry"],
    description: "Budget hostel for students and working men, two minutes from Ameerpet Metro.",
    location: { state: "Telangana", city: "Hyderabad", doorNo: "Plot 45", building: null, street: "Mythrivanam Road", area: "Ameerpet", pincode: "500038", point: { lat: 17.4375, lng: 78.4483 } },
  },
} as const;

const PRODUCTS = [
  { title: "Sona Masoori Rice", description: "Aged, premium raw rice from the Godavari delta.", photo: "product_rice", options: [{ name: "Pack", values: ["5 kg", "10 kg"] }], variants: [{ values: ["5 kg"], price: 34900, mrp: 39900, stock: 60 }, { values: ["10 kg"], price: 66900, mrp: 76000, stock: 30 }] },
  { title: "Cold Pressed Groundnut Oil 1 L", description: "Wood-pressed groundnut oil.", photo: "product_oil", variants: [{ price: 18500, mrp: 21000, stock: 40 }] },
  { title: "Fresh Toned Milk 1 L", description: "Delivered fresh every morning.", photo: "product_milk", variants: [{ price: 6400, mrp: 6600, stock: 80 }] },
  { title: "Country Tomatoes 1 kg", description: "Farm-fresh tomatoes from Krishna district.", photo: "product_tomatoes", variants: [{ price: 3800, mrp: 4500, stock: 100 }] },
  { title: "Robusta Bananas (1 dozen)", description: "Ripe, sweet bananas.", photo: "product_bananas", variants: [{ price: 6000, mrp: 7000, stock: 50 }] },
  { title: "Farm Fresh Eggs (12)", description: "A tray of 12 brown eggs.", photo: "product_eggs", variants: [{ price: 9600, mrp: 10200, stock: 60 }] },
  { title: "Red Onions 1 kg", description: "Nashik red onions.", photo: "product_onions", variants: [{ price: 4200, mrp: 5000, stock: 120 }] },
  { title: "Sambar Masala 100 g", description: "Stone-ground spice blend, Andhra style.", photo: "product_masala", variants: [{ price: 5500, mrp: 6000, stock: 70 }] },
] as const;

const POSTS: { business: string; by: string; text: string; photo: string }[] = [
  { business: "collegeprint", by: "owner", text: "Exam season! Spiral binding and black-and-white printouts ready within the hour. Send your PDF on Ruxstar.", photo: "print_papers" },
  { business: "collegeprint", by: "owner", text: "Custom printed tees for college fests and cricket teams. Upload your design and pick a size.", photo: "print_tee_black" },
  { business: "playarena", by: "owner", text: "Weekend box cricket leagues are back at Play Arena. Grab your evening slot!", photo: "football_balls" },
  { business: "playarena", by: "owner", text: "Kids court now opens at 6 am. Football, box cricket and pickleball under one roof.", photo: "football_ball" },
  { business: "smash", by: "owner", text: "Three new wooden-floor badminton courts are live at Smash! Book from ₹300 an hour.", photo: "badminton_jump" },
  { business: "smash", by: "owner", text: "Racket rental and Mavis 350 shuttles at the counter. Just bring your shoes.", photo: "badminton_racket" },
  { business: "krishna", by: "owner", text: "Telugu Melodies Live is coming to Labbipet. Tickets are selling fast!", photo: "concert_singer" },
  { business: "krishna", by: "owner", text: "Laugh out loud this month: Stand-up Comedy Night, Vijayawada edition.", photo: "comedy_mic" },
  { business: "brightminds", by: "owner", text: "New Class 10 Maths batch starts this week. Small groups, weekly tests, doubt sessions.", photo: "class_board" },
  { business: "brightminds", by: "owner", text: "Speak English with confidence. Our weekend online batch opens for admissions.", photo: "class_laptop" },
  { business: "srisai", by: "owner", text: "Home-style veg food, three meals a day. Idli and chutney every Sunday!", photo: "food_idli" },
  { business: "srisai", by: "owner", text: "CCTV, a security guard and a bright common lounge, 600 m from Ameerpet Metro.", photo: "room_living" },
  { business: "freshmart", by: "owner", text: "Fresh vegetables every morning, straight from local farms. Delivered in Gudivada.", photo: "grocery_veg" },
  { business: "freshmart", by: "owner", text: "Summer special: sweet watermelons in store this week.", photo: "product_watermelon" },
  { business: "vijayaprints", by: "vijaya", text: "Team tees printed in 48 hours. Screen print, DTG or vinyl.", photo: "print_merch" },
  { business: "vijayaprints", by: "vijaya", text: "From sketch to sticker: send us your design and we'll print it.", photo: "print_design" },
  { business: "sportshub", by: "arjun", text: "Floodlit 7-a-side turf open till midnight. Bring your squad!", photo: "football_night" },
  { business: "sportshub", by: "arjun", text: "Corporate football leagues every Saturday at Kondapur.", photo: "football_stadium" },
  { business: "boyshostel", by: "srinivas", text: "Non-veg Sundays at Ameerpet Boys Hostel. Paneer for the veg folks.", photo: "food_paneer" },
  { business: "boyshostel", by: "srinivas", text: "Beds from ₹5,500 a month with Wi-Fi, power backup and a lounge.", photo: "room_lounge" },
];

const PERSONAL_POSTS: { by: string; text: string; photo: string }[] = [
  { by: "lakshmi", text: "Can't wait for the comedy night in Vijayawada with my cousins!", photo: "concert_crowd" },
  { by: "saikiran", text: "Evening smash session at the new courts in Gudivada.", photo: "badminton_player" },
  { by: "divya", text: "Evening snacks after a long day. Samosa and chai!", photo: "food_samosa" },
  { by: "ravi", text: "Sunday football with the office gang in Kondapur.", photo: "football_boots" },
  { by: "harika", text: "First week of Class 10 maths tuition. Feeling ready for the exams.", photo: "class_student" },
];

// Function halls, gyms, groceries, salons and spas, clinics and one more sports ground, each module on a new demo vendor.

/** Modules the run switches live and open to signups if they aren't; --remove puts back what it changed. */
const SWITCHED_ON = ["halls", "gym", "grocery"] as const;

const MORE_BUSINESSES = {
  banquets: {
    owner: "ramakrishna", module: "halls", type: "banquet_hall", name: "Sri Venkateswara Banquets", phone: "9000000208", photos: ["hall_banquet", "hall_reception", "hall_table"],
    description: "Air-conditioned banquet halls in Kukatpally for weddings, receptions and corporate events, with in-house Andhra and Hyderabadi catering.",
    location: { state: "Telangana", city: "Hyderabad", doorNo: "Plot 12", building: "Sri Venkateswara Towers", street: "JNTU Road", area: "Kukatpally", pincode: "500072", point: { lat: 17.4933, lng: 78.3915 } },
  },
  mandapam: {
    owner: "ramakrishna", module: "halls", type: "function_hall", name: "Kanaka Durga Kalyana Mandapam", phone: "9000000209", photos: ["hall_reception", "hall_table", "hall_banquet"],
    description: "A traditional kalyana mandapam on Bandar Road for weddings, upanayanams and family functions, with banana-leaf Andhra meals.",
    location: { state: "Andhra Pradesh", city: "Vijayawada", doorNo: "Door 40-1-52", building: null, street: "Bandar Road", area: "Labbipet", pincode: "520010", point: { lat: 16.5009, lng: 80.6436 } },
  },
  ironparadise: {
    owner: "sravanthi", module: "gym", type: "gym", name: "Iron Paradise Fitness", phone: "9000000210", photos: ["gym_floor", "gym_weights", "gym_lifting"],
    description: "A 6,000 sq ft gym in Madhapur with strength, cardio and CrossFit zones, certified trainers, steam and lockers.",
    location: { state: "Telangana", city: "Hyderabad", doorNo: "Plot 23", building: "Sai Prithvi Arcade", street: "Ayyappa Society Main Road", area: "Madhapur", pincode: "500081", point: { lat: 17.4474, lng: 78.3915 } },
  },
  shakti: {
    owner: "sravanthi", module: "gym", type: "fitness_studio", name: "Shakti Women's Yoga & Fitness", phone: "9000000211", photos: ["yoga_group", "yoga_pose", "gym_workout"],
    description: "A women-only studio near Benz Circle for yoga, Zumba, Pilates and strength classes, with women trainers.",
    location: { state: "Andhra Pradesh", city: "Vijayawada", doorNo: "1st Floor", building: "Durga Residency", street: "MG Road", area: "Benz Circle", pincode: "520010", point: { lat: 16.4994, lng: 80.6566 } },
  },
  annapurna: {
    owner: "suresh", module: "grocery", type: "supermarket", name: "Annapurna Supermarket", phone: "9000000212", photos: ["grocery_aisle", "grocery_shelves", "grocery_veg"],
    description: "Groceries, fresh vegetables, dairy and household needs in Ameerpet, delivered in slots or as soon as possible.",
    location: { state: "Telangana", city: "Hyderabad", doorNo: "H.No 7-1-621", building: "Annapurna Complex", street: "SR Nagar Main Road", area: "Ameerpet", pincode: "500038", point: { lat: 17.441, lng: 78.4466 } },
  },
  balaji: {
    owner: "suresh", module: "grocery", type: "kirana", name: "Sri Balaji Kirana & General Stores", phone: "9000000213", photos: ["grocery_market", "product_pulses", "product_rice"],
    description: "The neighbourhood kirana on Eluru Road: rice, dals, cold-pressed oils, Guntur chilli powder, milk and vegetables, delivered morning and evening.",
    location: { state: "Andhra Pradesh", city: "Gudivada", doorNo: "Door 11-8-25", building: null, street: "Eluru Road", area: "Near Bus Stand", pincode: "521301", point: { lat: 16.436, lng: 80.9935 } },
  },
  glow: {
    owner: "anitha", module: "salon", type: "salon", name: "Glow Unisex Salon", phone: "9000000214", photos: ["salon_interior", "salon_tools", "salon_barber"],
    description: "Haircuts, colour, hair spa, facials and bridal makeup in Madhapur, for men and women.",
    location: { state: "Telangana", city: "Hyderabad", doorNo: "Plot 8", building: null, street: "100 Feet Road", area: "Madhapur", pincode: "500081", point: { lat: 17.4504, lng: 78.3808 } },
  },
  serene: {
    owner: "anitha", module: "salon", type: "spa", name: "Serene Ayurvedic Spa", phone: "9000000215", photos: ["spa_massage", "spa_stones", "spa_essentials"],
    description: "Kerala-style Ayurvedic massages, Shirodhara and body treatments in Vijayawada, by trained therapists.",
    location: { state: "Andhra Pradesh", city: "Vijayawada", doorNo: "Door 29-37-12", building: "Sri Rama Plaza", street: "MG Road", area: "Governorpet", pincode: "520002", point: { lat: 16.5062, lng: 80.648 } },
  },
  saiclinic: {
    owner: "ramana", module: "clinic", type: "clinic", name: "Sai Family Clinic", phone: "9000000216", photos: ["clinic_reception", "clinic_doctor", "clinic_stethoscope"],
    description: "Family doctors and a child specialist in Gudivada, with a pharmacy and lab on site.",
    location: { state: "Andhra Pradesh", city: "Gudivada", doorNo: "Door 5-3-41", building: null, street: "NTR Stadium Road", area: "Rajendra Nagar", pincode: "521301", point: { lat: 16.4339, lng: 80.9952 } },
  },
  smilecare: {
    owner: "ramana", module: "clinic", type: "dental", name: "Smile Care Dental & Skin Clinic", phone: "9000000217", photos: ["dental_room", "dental_checkup", "clinic_reception"],
    description: "Dental check-ups, cleaning and braces, and a dermatologist for skin and hair, in Patamata.",
    location: { state: "Andhra Pradesh", city: "Vijayawada", doorNo: "Door 54-16-3", building: "Patamata Medical Plaza", street: "Auto Nagar Road", area: "Patamata", pincode: "520010", point: { lat: 16.492, lng: 80.66 } },
  },
  gunturarena: {
    owner: "kiran", module: "turf", type: "sports_complex", name: "Guntur Sports Arena", phone: "9000000218", photos: ["cricket_stadium", "cricket_batsman", "badminton_jump"],
    description: "Floodlit box cricket and indoor badminton courts in Brodipet, open from early morning till midnight.",
    location: { state: "Andhra Pradesh", city: "Guntur", doorNo: "H.No 4-7-18", building: null, street: "Brodipet Main Road", area: "Brodipet", pincode: "522002", point: { lat: 16.3008, lng: 80.4428 } },
  },
} as const;
type MoreKey = keyof typeof MORE_BUSINESSES;

const week = (open: string, close: string, days = [0, 1, 2, 3, 4, 5, 6]) => days.map((day) => ({ day, open, close }));
const MON_SAT = [1, 2, 3, 4, 5, 6];

const VENUES: { key: string; business: MoreKey; photos: string[]; body: object; halls: { photo: string; body: object }[]; packages: object[]; addOns: object[] }[] = [
  {
    key: "banquets",
    business: "banquets",
    photos: ["hall_banquet", "hall_reception", "hall_table"],
    body: {
      name: "Sri Venkateswara Banquets, Kukatpally",
      description: "Two air-conditioned halls on JNTU Road with a stage, bridal room, valet parking and in-house catering. Five minutes from JNTU Metro.",
      venue: { address: "Plot 12, Sri Venkateswara Towers, JNTU Road, Kukatpally", city: "Hyderabad", pincode: "500072", point: { lat: 17.4933, lng: 78.3915 } },
      amenities: ["parking", "valet", "air_conditioning", "power_backup", "lift", "stage", "sound_system", "dining_hall", "kitchen", "bridal_room", "wifi"],
      advancePercent: 30,
      balanceDueDays: 10,
      refunds: { fullDays: 30, halfDays: 10 },
    },
    halls: [
      {
        photo: "hall_banquet",
        body: {
          name: "Grand Ballroom",
          description: "The main hall: 600 seated, a 40 ft stage and a separate dining hall for 400.",
          seated: 600,
          floating: 1000,
          sessions: [
            { session: "morning", start: "08:00", end: "15:00", price: 12000000, weekendPrice: 14000000 },
            { session: "evening", start: "18:00", end: "23:30", price: 18000000, weekendPrice: 22000000 },
            { session: "full_day", start: "08:00", end: "23:30", price: 27500000, weekendPrice: 32000000 },
          ],
        },
      },
      {
        photo: "hall_table",
        body: {
          name: "Lotus Hall",
          description: "A smaller hall for birthdays, engagements and get-togethers of up to 150 guests.",
          seated: 150,
          floating: 250,
          sessions: [
            { session: "morning", start: "09:00", end: "15:00", price: 4500000, weekendPrice: 5500000 },
            { session: "evening", start: "17:00", end: "22:30", price: 6000000, weekendPrice: 7000000 },
            { session: "full_day", start: "09:00", end: "22:30", price: 9500000, weekendPrice: 11000000 },
          ],
        },
      },
    ],
    packages: [
      { kind: "hall_only", name: "Hall only" },
      {
        kind: "catering",
        name: "Andhra Veg Wedding Meals",
        food: "veg",
        platePrice: 65000,
        minPlates: 200,
        menu: "Welcome drink, 2 starters, pulihora, veg biryani, 3 curries, pappu, sambar, rasam, curd rice, 2 sweets, ice cream and paan.",
      },
      {
        kind: "catering",
        name: "Hyderabadi Dum Biryani Feast",
        food: "non_veg",
        platePrice: 95000,
        minPlates: 200,
        menu: "Mutton dum biryani, chicken 65, apollo fish, mirchi ka salan, raita, double ka meetha and qubani ka meetha.",
      },
    ],
    addOns: [
      { name: "Stage & floral decoration", description: "Flower backdrop, entrance arch and table centrepieces.", price: 4500000 },
      { name: "DJ & sound system", description: "DJ with lights and a 4,000 W sound system for 5 hours.", price: 1800000 },
      { name: "Valet parking (5 hours)", price: 800000 },
    ],
  },
  {
    key: "mandapam",
    business: "mandapam",
    photos: ["hall_reception", "hall_table"],
    body: {
      name: "Kanaka Durga Kalyana Mandapam",
      description: "A 400-seat kalyana mandapam with a dining hall, cooking area and guest rooms for the families, ten minutes from Kanaka Durga temple.",
      venue: { address: "Door 40-1-52, Bandar Road, Labbipet", city: "Vijayawada", pincode: "520010", point: { lat: 16.5009, lng: 80.6436 } },
      amenities: ["parking", "power_backup", "stage", "dining_hall", "kitchen", "bridal_room", "guest_rooms"],
    },
    halls: [
      {
        photo: "hall_reception",
        body: {
          name: "Main Mandapam",
          description: "Seats 400, with a raised mandapam for the muhurtham and a dining hall for 250 at a sitting.",
          seated: 400,
          floating: 700,
          sessions: [
            { session: "morning", start: "05:00", end: "14:00", price: 6000000, weekendPrice: 7000000 },
            { session: "evening", start: "16:00", end: "23:30", price: 7500000, weekendPrice: 8500000 },
            { session: "full_day", start: "05:00", end: "23:30", price: 12000000, weekendPrice: 14000000 },
          ],
        },
      },
    ],
    packages: [
      { kind: "hall_only", name: "Mandapam only" },
      {
        kind: "catering",
        name: "Banana-leaf Andhra Bhojanam",
        food: "veg",
        platePrice: 45000,
        minPlates: 250,
        menu: "Pulihora, garelu, 2 kooralu, pappu, avakaya, sambar, rasam, perugu, bobbatlu and paan, served on banana leaves.",
      },
    ],
    addOns: [
      { name: "Pelli mandapam & flower decoration", description: "Traditional mandapam, flower garlands and rangoli.", price: 3500000 },
      { name: "Nadaswaram & mangala vaadyam", description: "A five-member troupe for the muhurtham.", price: 1500000 },
      { name: "Generator backup (full day)", price: 600000 },
    ],
  },
];

const GYMS: { key: string; business: MoreKey; photos: string[]; body: object }[] = [
  {
    key: "ironparadise",
    business: "ironparadise",
    photos: ["gym_floor", "gym_weights", "gym_lifting"],
    body: {
      name: "Iron Paradise Fitness",
      description: "Strength, cardio and CrossFit zones over 6,000 sq ft, with certified trainers, diet counselling, steam and lockers. Free first session with a trainer.",
      venue: { address: "Plot 23, Sai Prithvi Arcade, Ayyappa Society Main Road, Madhapur", city: "Hyderabad", pincode: "500081", point: { lat: 17.4474, lng: 78.3915 } },
      facilities: ["cardio", "weights", "crossfit", "functional", "personal_training", "diet_counselling", "steam_sauna", "lockers", "showers", "air_conditioning", "parking"],
      hours: [...week("05:00", "22:00", MON_SAT), { day: 0, open: "06:00", close: "12:00" }],
      womenOnly: false,
      trainers: [
        { name: "Rahul Naidu", speciality: "Strength & conditioning", about: "ACE-certified; eight years of powerlifting and fat-loss coaching." },
        { name: "Swapna Reddy", speciality: "Functional training & HIIT", about: "Runs the 7 am and 7 pm HIIT batches." },
        { name: "Mohammed Irfan", speciality: "Bodybuilding & nutrition", about: "State-level bodybuilder and certified nutritionist." },
      ],
      plans: [
        { kind: "month_1", price: 250000 },
        { kind: "month_3", price: 650000, freezeDays: 15 },
        { kind: "month_6", price: 1100000, freezeDays: 30 },
        { kind: "month_12", price: 1800000, freezeDays: 45 },
        { kind: "day_pass", price: 30000 },
        { kind: "trial", price: 0, days: 3 },
      ],
    },
  },
  {
    key: "shakti",
    business: "shakti",
    photos: ["yoga_group", "yoga_pose", "gym_workout"],
    body: {
      name: "Shakti Women's Yoga & Fitness",
      description: "A women-only studio with women trainers: morning yoga, evening Zumba and Pilates, and a small strength room.",
      venue: { address: "1st Floor, Durga Residency, MG Road, Benz Circle", city: "Vijayawada", pincode: "520010", point: { lat: 16.4994, lng: 80.6566 } },
      facilities: ["yoga", "zumba", "pilates", "cardio", "functional", "lockers", "showers", "air_conditioning"],
      hours: [...week("05:30", "21:00", MON_SAT), { day: 0, open: "06:00", close: "10:00" }],
      womenOnly: true,
      trainers: [
        { name: "Padmavathi Konidena", speciality: "Hatha & prenatal yoga", about: "Fifteen years of teaching yoga, trained at Kaivalyadhama." },
        { name: "Ritu Sharma", speciality: "Zumba & dance fitness", about: "Licensed Zumba instructor." },
      ],
      plans: [
        { kind: "month_1", price: 180000 },
        { kind: "month_3", price: 480000, freezeDays: 10 },
        { kind: "month_6", price: 850000, freezeDays: 20 },
        { kind: "month_12", price: 1500000, freezeDays: 30 },
        { kind: "day_pass", price: 20000 },
        { kind: "trial", price: 9900, days: 2 },
      ],
    },
  },
];

type Pack = { quantity: number; unit: "g" | "kg" | "ml" | "l" | "pc"; price: number; mrp?: number; stock: number };
type GroceryProduct = { title: string; description: string; category: string; perishable: boolean; photo: string | null; packs: Pack[] };

const STORES: { key: MoreKey; setup: object; products: GroceryProduct[] }[] = [
  {
    key: "annapurna",
    setup: {
      delivery: true,
      pickup: true,
      radiusKm: 12,
      deliveryFee: { base: 2500, includedKm: 3, perKm: 500 },
      minOrder: 19900,
      returns: true,
      notes: "Milk, curd and vegetables arrive fresh by 7 am. Free cloth bag on orders above ₹999.",
      slots: [0, 1, 2, 3, 4, 5, 6].flatMap((day) => [
        { day, start: "07:00", end: "09:00", capacity: 20 },
        { day, start: "11:00", end: "13:00", capacity: 25 },
        { day, start: "18:00", end: "21:00", capacity: 25 },
      ]),
      cutoffMinutes: 60,
      asap: true,
      hours: { from: "08:00", to: "21:30" },
    },
    products: [
      { title: "Sona Masoori Rice (Aged)", description: "One-year aged raw rice from the Godavari delta; cooks soft and fluffy.", category: "staples", perishable: false, photo: "product_rice",
        packs: [{ quantity: 1, unit: "kg", price: 7200, mrp: 8000, stock: 80 }, { quantity: 5, unit: "kg", price: 34500, mrp: 39000, stock: 50 }, { quantity: 10, unit: "kg", price: 67000, mrp: 76000, stock: 30 }] },
      { title: "Toor Dal", description: "Unpolished kandi pappu.", category: "staples", perishable: false, photo: "product_pulses",
        packs: [{ quantity: 500, unit: "g", price: 8500, stock: 60 }, { quantity: 1, unit: "kg", price: 16500, mrp: 18000, stock: 60 }] },
      { title: "Chakki Fresh Whole Wheat Atta", description: "Stone-ground whole wheat flour for soft chapatis.", category: "staples", perishable: false, photo: "product_wheat",
        packs: [{ quantity: 1, unit: "kg", price: 5800, stock: 40 }, { quantity: 5, unit: "kg", price: 26500, mrp: 29900, stock: 40 }] },
      { title: "Refined Sunflower Oil", description: "Light, refined sunflower oil for everyday cooking.", category: "staples", perishable: false, photo: "product_oil",
        packs: [{ quantity: 1, unit: "l", price: 16000, mrp: 18500, stock: 60 }, { quantity: 5, unit: "l", price: 77000, mrp: 89900, stock: 20 }] },
      { title: "Toned Milk", description: "Fresh toned milk, packed this morning.", category: "dairy_eggs", perishable: true, photo: "product_milk",
        packs: [{ quantity: 500, unit: "ml", price: 2800, stock: 120 }, { quantity: 1, unit: "l", price: 5600, stock: 80 }] },
      { title: "Fresh Curd", description: "Thick set curd from the local dairy.", category: "dairy_eggs", perishable: true, photo: "product_curd",
        packs: [{ quantity: 400, unit: "g", price: 3800, stock: 50 }, { quantity: 1, unit: "kg", price: 8500, stock: 30 }] },
      { title: "Farm Fresh Eggs", description: "Brown eggs from farms near Shamshabad.", category: "dairy_eggs", perishable: true, photo: "product_eggs",
        packs: [{ quantity: 6, unit: "pc", price: 4800, stock: 60 }, { quantity: 12, unit: "pc", price: 9200, mrp: 10000, stock: 40 }, { quantity: 30, unit: "pc", price: 21500, stock: 15 }] },
      { title: "Tomatoes", description: "Firm hybrid tomatoes from Madanapalle.", category: "fruits_vegetables", perishable: true, photo: "product_tomatoes",
        packs: [{ quantity: 500, unit: "g", price: 2000, stock: 80 }, { quantity: 1, unit: "kg", price: 3800, stock: 80 }] },
      { title: "Red Onions", description: "Dry red onions, sorted by size.", category: "fruits_vegetables", perishable: true, photo: "product_onions",
        packs: [{ quantity: 1, unit: "kg", price: 4500, stock: 100 }, { quantity: 2, unit: "kg", price: 8600, stock: 50 }] },
      { title: "Robusta Bananas", description: "Ripe and sweet.", category: "fruits_vegetables", perishable: true, photo: "product_bananas",
        packs: [{ quantity: 6, unit: "pc", price: 4200, stock: 40 }, { quantity: 12, unit: "pc", price: 8000, stock: 30 }] },
      { title: "Whole Wheat Bread", description: "Baked fresh every morning.", category: "bakery", perishable: true, photo: "product_bread",
        packs: [{ quantity: 400, unit: "g", price: 5000, stock: 25 }] },
      { title: "Kerala Banana Chips", description: "Thin, crisp chips fried in coconut oil.", category: "snacks", perishable: false, photo: "product_chips",
        packs: [{ quantity: 200, unit: "g", price: 7500, mrp: 9000, stock: 40 }] },
      { title: "Filter Coffee Powder (80:20)", description: "Peaberry and plantation A with 20% chicory.", category: "beverages", perishable: false, photo: "product_coffee",
        packs: [{ quantity: 200, unit: "g", price: 16500, stock: 30 }, { quantity: 500, unit: "g", price: 39500, stock: 20 }] },
      { title: "Neem & Turmeric Bath Soap", description: "Handmade soap with neem and turmeric.", category: "personal_care", perishable: false, photo: "product_soap",
        packs: [{ quantity: 4, unit: "pc", price: 14000, mrp: 16000, stock: 40 }] },
    ],
  },
  {
    key: "balaji",
    setup: {
      delivery: true,
      pickup: true,
      radiusKm: 6,
      deliveryFee: { base: 2000, includedKm: 2, perKm: 500 },
      minOrder: 15000,
      returns: true,
      notes: "Rice and oil in bulk at wholesale prices. Call us for monthly provisions.",
      slots: [
        ...MON_SAT.flatMap((day) => [
          { day, start: "08:00", end: "10:00", capacity: 10 },
          { day, start: "18:00", end: "20:30", capacity: 12 },
        ]),
        { day: 0, start: "08:00", end: "11:00", capacity: 15 },
      ],
      cutoffMinutes: 90,
      asap: false,
      hours: { from: "07:00", to: "21:00" },
    },
    products: [
      { title: "BPT Sona Masoori Rice (New Crop)", description: "Bapatla rice, this season's crop.", category: "staples", perishable: false, photo: "product_rice",
        packs: [{ quantity: 5, unit: "kg", price: 31000, stock: 40 }, { quantity: 25, unit: "kg", price: 148000, mrp: 160000, stock: 20 }] },
      { title: "Moong Dal", description: "Split yellow pesara pappu.", category: "staples", perishable: false, photo: "product_pulses",
        packs: [{ quantity: 500, unit: "g", price: 7000, stock: 50 }, { quantity: 1, unit: "kg", price: 13500, stock: 40 }] },
      { title: "Chana Dal", description: "Senaga pappu for pindi vantalu and chutneys.", category: "staples", perishable: false, photo: "product_pulses",
        packs: [{ quantity: 1, unit: "kg", price: 9800, stock: 40 }] },
      { title: "Wheat Atta", description: "Whole wheat flour.", category: "staples", perishable: false, photo: "product_wheat",
        packs: [{ quantity: 5, unit: "kg", price: 24000, stock: 30 }, { quantity: 10, unit: "kg", price: 46500, stock: 15 }] },
      { title: "Cold-Pressed Groundnut Oil", description: "Wood-pressed (ganuga) groundnut oil from a local mill.", category: "staples", perishable: false, photo: "product_oil",
        packs: [{ quantity: 1, unit: "l", price: 21000, mrp: 24000, stock: 40 }, { quantity: 5, unit: "l", price: 102000, stock: 12 }] },
      { title: "Guntur Red Chilli Powder", description: "Hot and bright red, ground from Guntur Sannam chillies.", category: "staples", perishable: false, photo: "product_chilli",
        packs: [{ quantity: 200, unit: "g", price: 7000, stock: 30 }, { quantity: 500, unit: "g", price: 16500, stock: 20 }] },
      { title: "Sambar Masala", description: "Stone-ground, Andhra style.", category: "staples", perishable: false, photo: "product_masala",
        packs: [{ quantity: 100, unit: "g", price: 5500, mrp: 6000, stock: 40 }] },
      { title: "Toned Milk", description: "Sangam dairy toned milk, delivered fresh.", category: "dairy_eggs", perishable: true, photo: "product_milk",
        packs: [{ quantity: 500, unit: "ml", price: 2700, stock: 80 }, { quantity: 1, unit: "l", price: 5400, stock: 40 }] },
      { title: "Fresh Curd", description: "Set curd, made every morning.", category: "dairy_eggs", perishable: true, photo: "product_curd",
        packs: [{ quantity: 500, unit: "g", price: 4000, stock: 40 }] },
      { title: "Country Eggs (Natu Kodi)", description: "Free-range eggs from villages around Gudivada.", category: "dairy_eggs", perishable: true, photo: "product_eggs",
        packs: [{ quantity: 6, unit: "pc", price: 7200, stock: 30 }, { quantity: 12, unit: "pc", price: 13800, stock: 20 }] },
      { title: "Tomatoes", description: "Local country tomatoes.", category: "fruits_vegetables", perishable: true, photo: "product_tomatoes",
        packs: [{ quantity: 1, unit: "kg", price: 3400, stock: 60 }] },
      { title: "Mixed Vegetables Pack", description: "Brinjal, ladies finger, beans and gourd, about 1 kg in all.", category: "fruits_vegetables", perishable: true, photo: "grocery_veg",
        packs: [{ quantity: 1, unit: "kg", price: 5500, stock: 30 }] },
      { title: "Strong Tea Powder", description: "Assam CTC dust for strong chai.", category: "beverages", perishable: false, photo: "product_tea",
        packs: [{ quantity: 250, unit: "g", price: 12500, stock: 30 }, { quantity: 500, unit: "g", price: 24000, stock: 20 }] },
    ],
  },
];

type Staff = { name: string; title: string; about?: string; hours: { day: number; open: string; close: string }[] };
type Service = { name: string; description?: string; category: string; minutes: number; price: number; staff: number[] };

const PLACES: { key: MoreKey; module: "salon" | "clinic"; photos: string[]; body: object; staff: Staff[]; services: Service[] }[] = [
  {
    key: "glow",
    module: "salon",
    photos: ["salon_interior", "salon_tools", "salon_barber"],
    body: {
      name: "Glow Unisex Salon",
      description: "Cuts, colour, hair spa, facials and bridal makeup by senior stylists. Walk-ins welcome; book to skip the wait.",
      venue: { address: "Plot 8, 100 Feet Road, Madhapur", city: "Hyderabad", pincode: "500081", point: { lat: 17.4504, lng: 78.3808 } },
      amenities: ["air_conditioning", "wifi", "waiting_area", "cards_upi", "parking"],
      hours: [...week("10:00", "21:00", MON_SAT), { day: 0, open: "10:00", close: "20:00" }],
      bufferMinutes: 15,
      audience: "unisex",
    },
    staff: [
      { name: "Ramya Kandula", title: "Senior stylist, hair colour", about: "Twelve years of cuts and colour; L'Oréal-trained.", hours: week("10:00", "19:00") },
      { name: "Imran Shaikh", title: "Barber & men's stylist", hours: week("11:00", "21:00") },
      { name: "Keerthi Bollineni", title: "Beautician: skin, nails & bridal", hours: week("10:00", "19:00", [0, 1, 3, 4, 5, 6]) },
    ],
    services: [
      { name: "Men's haircut", category: "hair", minutes: 30, price: 30000, staff: [1, 0] },
      { name: "Beard trim & styling", category: "grooming", minutes: 15, price: 15000, staff: [1] },
      { name: "Women's haircut & blow-dry", category: "hair", minutes: 60, price: 80000, staff: [0] },
      { name: "Global hair colour", description: "Ammonia-free colour, any length.", category: "hair", minutes: 120, price: 350000, staff: [0] },
      { name: "Keratin hair spa", category: "hair", minutes: 60, price: 150000, staff: [0, 2] },
      { name: "Fruit facial", category: "skin", minutes: 60, price: 120000, staff: [2] },
      { name: "Classic manicure", category: "nails", minutes: 45, price: 60000, staff: [2] },
      { name: "Eyebrow threading", category: "waxing", minutes: 15, price: 6000, staff: [2] },
      { name: "HD bridal makeup", description: "Makeup, hairdo and draping; trial look included.", category: "bridal", minutes: 180, price: 1500000, staff: [2] },
    ],
  },
  {
    key: "serene",
    module: "salon",
    photos: ["spa_massage", "spa_stones", "spa_essentials"],
    body: {
      name: "Serene Ayurvedic Spa",
      description: "Abhyanga, Shirodhara and deep tissue massage by Kerala-trained therapists, with steam and a herbal shower.",
      venue: { address: "Door 29-37-12, Sri Rama Plaza, MG Road, Governorpet", city: "Vijayawada", pincode: "520002", point: { lat: 16.5062, lng: 80.648 } },
      amenities: ["air_conditioning", "waiting_area", "washrooms", "drinking_water", "cards_upi", "parking"],
      hours: week("09:00", "21:00"),
      bufferMinutes: 15,
      refunds: { fullHours: 24, halfHours: 2 },
      audience: "unisex",
    },
    staff: [
      { name: "Lakshmi Devi Nair", title: "Ayurveda therapist", about: "Trained at Kottakkal; ten years of Panchakarma therapies.", hours: week("09:00", "18:00") },
      { name: "Anil Menon", title: "Massage therapist", hours: week("12:00", "21:00") },
    ],
    services: [
      { name: "Abhyanga full-body oil massage", category: "spa", minutes: 60, price: 220000, staff: [0, 1] },
      { name: "Shirodhara", description: "Warm herbal oil poured over the forehead, with a head massage.", category: "spa", minutes: 45, price: 250000, staff: [0] },
      { name: "Deep tissue massage", category: "spa", minutes: 90, price: 320000, staff: [1] },
      { name: "Foot reflexology", category: "spa", minutes: 30, price: 90000, staff: [0, 1] },
      { name: "Herbal body scrub & steam", category: "skin", minutes: 45, price: 180000, staff: [0, 1] },
    ],
  },
  {
    key: "saiclinic",
    module: "clinic",
    photos: ["clinic_reception", "clinic_doctor", "clinic_stethoscope"],
    body: {
      name: "Sai Family Clinic",
      description: "Family doctors mornings and evenings, a child specialist in the evenings, and a pharmacy and lab on site.",
      venue: { address: "Door 5-3-41, NTR Stadium Road, Rajendra Nagar", city: "Gudivada", pincode: "521301", point: { lat: 16.4339, lng: 80.9952 } },
      amenities: ["wheelchair", "waiting_area", "drinking_water", "pharmacy", "lab", "cards_upi"],
      hours: [...week("09:00", "21:00", MON_SAT), { day: 0, open: "10:00", close: "13:00" }],
      registration: "AP/MC/2011/04518",
    },
    staff: [
      { name: "Dr. K. Srinivasa Rao", title: "MBBS, MD (General Medicine)", about: "Physician for 22 years; diabetes and blood pressure care.", hours: [...week("09:00", "14:00", MON_SAT), { day: 0, open: "10:00", close: "13:00" }] },
      { name: "Dr. Ch. Mahesh", title: "MBBS (Family Medicine)", hours: week("16:00", "21:00", MON_SAT) },
      { name: "Dr. P. Swathi", title: "MBBS, DCH (Paediatrics)", about: "Child specialist; vaccinations and newborn care.", hours: week("16:00", "21:00", MON_SAT) },
    ],
    services: [
      { name: "General physician consultation", category: "general", minutes: 15, price: 30000, staff: [0, 1] },
      { name: "Diabetes & BP review", description: "With the sugar and BP readings taken at the clinic.", category: "general", minutes: 30, price: 50000, staff: [0] },
      { name: "Child specialist consultation", category: "children", minutes: 15, price: 40000, staff: [2] },
      { name: "Vaccination visit", category: "children", minutes: 15, price: 20000, staff: [2] },
    ],
  },
  {
    key: "smilecare",
    module: "clinic",
    photos: ["dental_room", "dental_checkup", "clinic_reception"],
    body: {
      name: "Smile Care Dental & Skin Clinic",
      description: "An orthodontist and a dermatologist under one roof: check-ups, cleaning, braces, acne and hair-fall care.",
      venue: { address: "Door 54-16-3, Patamata Medical Plaza, Auto Nagar Road, Patamata", city: "Vijayawada", pincode: "520010", point: { lat: 16.492, lng: 80.66 } },
      amenities: ["air_conditioning", "waiting_area", "washrooms", "cards_upi", "parking"],
      hours: week("10:00", "20:00"),
      registration: "AP/DC/2016/01187",
    },
    staff: [
      { name: "Dr. M. Harsha Vardhan", title: "BDS, MDS (Orthodontics)", hours: week("10:00", "20:00") },
      { name: "Dr. N. Pallavi", title: "MBBS, MD (Dermatology)", hours: week("11:00", "19:00", MON_SAT) },
    ],
    services: [
      { name: "Dental check-up & consultation", category: "dental", minutes: 30, price: 30000, staff: [0] },
      { name: "Scaling & polishing", category: "dental", minutes: 45, price: 120000, staff: [0] },
      { name: "Skin & hair consultation", category: "skin", minutes: 15, price: 50000, staff: [1] },
      { name: "Chemical peel session", category: "skin", minutes: 45, price: 250000, staff: [1] },
    ],
  },
];

// The seeder.

class Seeder {
  private readonly runs: Collection<RunDoc>;
  doc!: RunDoc;
  app!: FastifyInstance;
  readonly verifier = new FakeVerifier();
  readonly texts = new Map<string, string>();
  readonly actors = new Map<string, Actor>();
  images = new Map<string, Buffer>();
  floor = new ObjectId();
  password = "";

  constructor(
    readonly config: Config,
    readonly db: Database,
    readonly say: Say,
  ) {
    this.runs = db.db.collection<RunDoc>("demo_seed");
  }

  async load(): Promise<RunDoc | null> {
    return this.runs.findOne({ _id: RUN_ID });
  }

  async start(resume: boolean): Promise<void> {
    const existing = await this.load();
    if (existing && !resume) {
      throw new SeedError(
        existing.status === "done"
          ? "Refusing: the demo is already seeded. Run --apply --resume to add what newer versions of this script make, --refresh --apply before a demo, or --remove --apply to start over."
          : "Refusing: an earlier run stopped partway. Run again with --apply --resume to finish it, or --remove --apply to undo it.",
      );
    }
    if (existing?.status === "done") {
      existing.status = "running";
      existing.finishedAt = null;
      await this.runs.updateOne({ _id: RUN_ID }, { $set: { status: "running", finishedAt: null } });
      this.say("The demo is already seeded: adding only the steps it doesn't have yet.");
    }
    this.doc = existing ?? {
      _id: RUN_ID,
      status: "running",
      startedAt: new Date(),
      finishedAt: null,
      steps: {},
      demoUsers: {},
      ids: [],
      keys: [],
      sessions: [],
      before: { modules: [], riderState: null },
      claimed: {},
      refreshes: 0,
    };
    if (!existing) await this.runs.insertOne(this.doc);
    this.floor = ObjectId.createFromTime(Math.floor(this.doc.startedAt.getTime() / 1000) - 5);
  }

  async attach(): Promise<void> {
    const doc = await this.load();
    if (!doc) throw new SeedError("Nothing to do: demo_seed has no run.");
    this.doc = doc;
    this.floor = ObjectId.createFromTime(Math.floor(doc.startedAt.getTime() / 1000) - 5);
  }

  /** Runs `fn` once: its result is kept, and a resumed run gets it back without running it again. */
  async step<T>(key: string, label: string, fn: () => Promise<T>): Promise<T> {
    if (key in this.doc.steps) return this.doc.steps[key] as T;
    const value = await fn();
    this.doc.steps[key] = value ?? null;
    await this.runs.updateOne({ _id: RUN_ID }, { $set: { [`steps.${key}`]: value ?? null } });
    this.say(`  ✓ ${label}`);
    return value;
  }

  /** Keeps ids made during the run; anything older is left alone. */
  async track(...ids: (string | ObjectId | null | undefined)[]): Promise<void> {
    const fresh = ids
      .filter((id): id is string | ObjectId => Boolean(id))
      .map((id) => (typeof id === "string" ? id : id.toHexString()))
      .filter((hex) => ObjectId.isValid(hex) && new ObjectId(hex).getTimestamp() >= this.floor.getTimestamp() && !this.doc.ids.includes(hex));
    if (!fresh.length) return;
    this.doc.ids.push(...fresh);
    await this.runs.updateOne({ _id: RUN_ID }, { $addToSet: { ids: { $each: fresh } } });
  }

  async saved(store: StoreKind, key: string): Promise<void> {
    this.doc.keys.push({ store, key });
    await this.runs.updateOne({ _id: RUN_ID }, { $push: { keys: { store, key } } });
  }

  async remember(set: Partial<RunDoc>): Promise<void> {
    Object.assign(this.doc, set);
    await this.runs.updateOne({ _id: RUN_ID }, { $set: set });
  }

  // The app, built in-process with the real buckets and payouts, and stand-ins for SMS, checks, payments and push.

  async build(): Promise<void> {
    const log = adapterLog(this.say);
    const tracked = (kind: StoreKind, store: PhotoStore): PhotoStore => ({
      save: async (key, data) => {
        await this.saved(kind, key);
        return store.save(key, data);
      },
      remove: (key) => store.remove(key),
    });
    const print = createPrintFileStore(this.config, log);
    const printFiles: PrintFileStore = {
      save: async (key, data, type, options) => {
        await this.saved("printFiles", key);
        return print.save(key, data, type, options);
      },
      read: (key) => print.read(key),
      expire: (key) => print.expire(key),
      remove: (key) => print.remove(key),
    };
    const chat = createChatPhotoStore(this.config, log);
    const photos = createPhotoStore(this.config, log);
    const media = createMediaStore(this.config, log);
    await bucketAuth([photos, media, print, chat], this.say);
    const sms: SmsSender = { sendOtp: async (phone, code) => void this.texts.set(phone, code) };
    const push: PushSender = { send: async () => [] };
    const jobToken = randomBytes(24).toString("hex");
    this.app = await buildApp({
      config: { ...this.config, authCacheSeconds: 0 },
      db: this.db,
      logger: false,
      sms,
      photos: tracked("photos", photos),
      media: tracked("media", media),
      printFiles,
      chatPhotos: { save: async (key, data, type) => (await this.saved("chatPhotos", key), chat.save(key, data, type)), read: (key) => chat.read(key), remove: (key) => chat.remove(key) },
      verifier: this.verifier,
      payments: new FakeGateway(),
      push,
      jobAuth: async (token) => token === jobToken,
      rateLimit: false,
    });
    await this.app.ready();
  }

  async close(): Promise<void> {
    // Notifications are written just after some answers; give them a moment.
    await sleep(1500);
    await this.app?.close();
  }

  // Requests.

  private async token(actor: Actor): Promise<string> {
    return signAccessToken(this.config.jwtSecret!, { userId: actor.userId, sessionId: actor.sessionId, client: "web" });
  }

  async call(actor: Actor | null, method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", url: string, body?: unknown, raw?: { data: Buffer; type: string; name?: string }): Promise<Data> {
    const headers: Record<string, string> = { "x-client": "web" };
    if (actor) headers.authorization = `Bearer ${await this.token(actor)}`;
    if (method !== "GET") headers["idempotency-key"] = randomUUID();
    let payload: string | Buffer | undefined;
    if (raw) {
      headers["content-type"] = raw.type;
      if (raw.name) headers["x-file-name"] = raw.name;
      payload = raw.data;
    } else if (body !== undefined) {
      headers["content-type"] = "application/json";
      payload = JSON.stringify(body);
    }
    const res = await this.app.inject({ method, url, headers, payload, remoteAddress: SEEDER_IP });
    const path = url.split("?")[0];
    let json: Data = null;
    try {
      json = res.body ? JSON.parse(res.body) : null;
    } catch {
      json = null;
    }
    if (res.statusCode >= 400) {
      const error = json?.error ?? {};
      const details = Array.isArray(error.details) ? error.details.map((d: Data) => `${d.path}: ${d.message}`).join("; ") : "";
      throw new SeedError(`${method} ${path} answered ${res.statusCode} ${error.code ?? ""}: ${error.message ?? res.statusMessage}${details ? ` (${details})` : ""}`);
    }
    if (method !== "GET" && res.body) {
      const ids = [...res.body.matchAll(/"id":"([0-9a-f]{24})"/g)].map((m) => m[1]!);
      await this.track(...ids);
    }
    return json?.data ?? json;
  }

  get = (actor: Actor | null, url: string) => this.call(actor, "GET", url);
  post = (actor: Actor, url: string, body?: unknown) => this.call(actor, "POST", url, body);
  put = (actor: Actor, url: string, body?: unknown) => this.call(actor, "PUT", url, body);

  image(name: string): Buffer | null {
    return this.images.get(name) ?? null;
  }

  async upload(actor: Actor, method: "POST" | "PUT", url: string, data: Buffer | null): Promise<Data> {
    if (!data) return null;
    return this.call(actor, method, url, undefined, { data, type: "image/jpeg" });
  }

  /** The stand-in gateway's test button on the checkout page: paid at once. */
  async pay(checkoutUrl: string | null): Promise<string> {
    if (!checkoutUrl) return "free";
    const url = new URL(checkoutUrl);
    const res = await this.app.inject({ method: "POST", url: `${url.pathname}/test${url.search}`, remoteAddress: SEEDER_IP });
    if (res.statusCode >= 400) throw new SeedError(`Paying ${url.pathname} answered ${res.statusCode}`);
    return (JSON.parse(res.body) as { status: string }).status;
  }

  // Accounts.

  /** A session for an account that already exists, from the app's own session code; no password involved. */
  async mint(key: string, userId: ObjectId, name: string, phone: string): Promise<Actor> {
    const request = { client: { kind: "web", version: null }, headers: { "user-agent": "ruxstar-demo-seeder" } } as unknown as FastifyRequest;
    const { sessionId } = await startSession(this.db, request, userId, { deviceName: "Demo seeder" });
    this.doc.sessions.push(sessionId.toHexString());
    await this.runs.updateOne({ _id: RUN_ID }, { $push: { sessions: sessionId.toHexString() } });
    const actor = { key, name, phone, userId, sessionId };
    this.actors.set(key, actor);
    return actor;
  }

  actor(key: string): Actor {
    const actor = this.actors.get(key);
    if (!actor) throw new SeedError(`No session for ${key}.`);
    return actor;
  }

  async existing(): Promise<void> {
    for (const [key, spec] of Object.entries(EXISTING) as [ExistingKey, (typeof EXISTING)[ExistingKey]][]) {
      const user = await this.db.users.findOne({ phone: spec.phone });
      if (!user) throw new SeedError(`The ${spec.label} account ${maskPhone(spec.phone)} is not in ${DEMO_DB}.`);
      await this.mint(key, user._id, user.name ?? spec.label, spec.phone);
    }
  }

  async demoAccounts(): Promise<void> {
    for (const person of PEOPLE) {
      const id = await this.step(`signup-${person.key}`, `${person.name} signed up (${person.role})`, async () => {
        const phone = person.phone;
        await this.call(null, "POST", "/v1/account/otp", { phone, purpose: "signup" });
        const code = this.texts.get(`+91${phone}`) ?? this.texts.get(phone);
        if (!code) throw new SeedError(`No OTP recorded for ${maskPhone(phone)}.`);
        const verified = await this.call(null, "POST", "/v1/account/otp/verify", { phone, purpose: "signup", code });
        const user = await this.call(null, "POST", "/v1/account/signup", {
          verificationToken: verified.verificationToken,
          name: person.name,
          password: this.password,
          acceptTerms: true,
          username: person.username,
          gender: person.gender,
        });
        const userId: string = user?.user?.id ?? user?.id ?? (await this.db.users.findOne({ phone: `+91${phone}` }))?._id.toHexString();
        if (!userId) throw new SeedError(`Signup for ${maskPhone(phone)} did not return the new account.`);
        this.doc.demoUsers[person.key] = userId;
        await this.runs.updateOne({ _id: RUN_ID }, { $set: { [`demoUsers.${person.key}`]: userId } });
        this.writeAccounts();
        return userId;
      });
      this.doc.demoUsers[person.key] = id;
      if (!this.actors.has(person.key)) await this.mint(person.key, new ObjectId(id), person.name, `+91${person.phone}`);
      await this.step(`avatar-${person.key}`, `${person.name}: profile photo`, async () => {
        await this.upload(this.actor(person.key), "PUT", "/v1/account/me/photo", this.image(person.avatar));
        return true;
      });
    }
    this.writeAccounts();
  }

  writeAccounts(): void {
    mkdirSync(TEMP, { recursive: true });
    const lines = [
      `Ruxstar demo logins (${DEMO_DB}), made by scripts/seed-demo.ts on ${new Date().toISOString().slice(0, 10)}.`,
      "Every demo account below signs in with its phone number and this one shared password:",
      "",
      `Password: ${this.password}`,
      "",
      "Name | Role | Phone | Username",
      ...PEOPLE.map((p) => `${p.name} | ${p.role} (${p.note}) | +91 ${p.phone.slice(0, 5)} ${p.phone.slice(5)} | @${p.username}`),
      "",
      "Existing accounts used by the demo (sign in as you usually do): vendor +91 77779 12365, customer +91 91824 65856,",
      "delivery partner Venkateswarlu +91 88851 94997. The Ruxstar admin approved the demo vendors' and rider's verification.",
      "",
    ];
    writeFileSync(ACCOUNTS_FILE, lines.join("\n"));
  }

  readPassword(): string | null {
    if (!existsSync(ACCOUNTS_FILE)) return null;
    const line = readFileSync(ACCOUNTS_FILE, "utf8")
      .split(/\r?\n/)
      .find((l) => l.startsWith("Password: "));
    return line ? line.slice("Password: ".length).trim() : null;
  }

  // Verification, through the app and the console.

  async baseKyc(person: Person, index: number): Promise<void> {
    const actor = this.actor(person.key);
    await this.step(`kyc-${person.key}`, `${person.name}: identity verified and approved in the console`, async () => {
      this.verifier.aadhaarName = person.name;
      await this.post(actor, "/v1/kyc/base/aadhaar");
      await this.post(actor, "/v1/kyc/base/aadhaar/check");
      await this.post(actor, "/v1/kyc/base/pan", { pan: `DEMO${String.fromCharCode(65 + index)}${person.phone.slice(-4)}Z` });
      await this.upload(actor, "POST", "/v1/kyc/base/face", await card(person.name, "Selfie", 720, 960, "#0f766e"));
      await this.post(actor, "/v1/kyc/base/submit");
      await this.approve(actor, "base");
      return true;
    });
  }

  async approve(actor: Actor, track: "base" | "delivery"): Promise<void> {
    const kase = await this.db.kycCases.findOne({ userId: actor.userId, track });
    if (!kase) throw new SeedError(`No ${track} verification case for ${actor.name}.`);
    await this.post(this.actor("admin"), `/v1/ruxstar/kyc/${kase._id.toHexString()}/approve`);
    await this.track(kase._id);
  }

  async aadhaarName(actor: Actor): Promise<string> {
    const kase = await this.db.kycCases.findOne({ userId: actor.userId, track: "base" });
    return kase?.steps.aadhaar?.name ?? actor.name;
  }

  /** A Cashfree sandbox test bank account; the account check is the stand-in, matched to the Aadhaar name. */
  async payoutAccount(actor: Actor, as: "vendor" | "rider"): Promise<void> {
    await this.step(`payout-${actor.key}`, `${actor.name}: ${as} payout account added (sandbox test bank)`, async () => {
      const before = await (as === "vendor" ? this.db.payoutMethods : this.db.riderPayoutMethods).findOne({ userId: actor.userId });
      if (before) return "kept";
      this.verifier.accountName = (await this.aadhaarName(actor)).toUpperCase();
      this.verifier.accountMatch = "DIRECT_MATCH";
      await this.put(actor, as === "vendor" ? "/v1/vendor/payout-method" : "/v1/delivery/payout-method", { kind: "bank", accountNumber: "026291800001191", ifsc: "YESB0000262" });
      const after = await (as === "vendor" ? this.db.payoutMethods : this.db.riderPayoutMethods).findOne({ userId: actor.userId });
      await this.track(after?._id);
      return "added";
    });
  }

  async riderKyc(person: Person): Promise<void> {
    const actor = this.actor(person.key);
    await this.step(`delivery-kyc-${person.key}`, `${person.name}: delivery verification approved in the console`, async () => {
      await this.call(actor, "PATCH", "/v1/kyc/delivery", { licenceNumber: "AP16 20210004521", vehicleType: "bike", vehicleNumber: "AP16BK4521" });
      await this.upload(actor, "PUT", "/v1/kyc/delivery/photos/licence", await card("DRIVING LICENCE", `${person.name} · AP16 20210004521`, 1200, 760, "#1d4ed8"));
      await this.upload(actor, "PUT", "/v1/kyc/delivery/photos/vehicle", await card("AP16 BK 4521", "Bike with number plate", 1200, 900, "#b45309"));
      await this.post(actor, "/v1/kyc/delivery/submit");
      await this.approve(actor, "delivery");
      return true;
    });
  }

  // Module switches the demo needs, put back by --remove.

  async moduleSwitch(module: string, field: "deliveryEnabled" | "live" | "signupsOpen", value: boolean): Promise<void> {
    await this.step(`module-${module}-${field}`, `${module}: ${field} switched ${value ? "on" : "off"} in the console`, async () => {
      const doc = await this.db.moduleSettings.findOne({ module: module as never });
      const before = (doc as Record<string, unknown> | null)?.[field] ?? false;
      if (before === value) return "unchanged";
      await this.call(this.actor("admin"), "PATCH", `/v1/ruxstar/modules/${module}`, { [field]: value });
      this.doc.before.modules.push({ module, field, value: before });
      await this.remember({ before: this.doc.before });
      return "changed";
    });
  }

  // Businesses.

  async business(ownerKey: string, key: string, spec: { module: string; type: string; name: string; phone: string; description: string; location: object; photos: readonly string[] }): Promise<string> {
    const owner = this.actor(ownerKey);
    return this.step(`biz-${key}`, `${spec.name}: business created with photos`, async () => {
      const biz = await this.post(owner, "/v1/vendor/businesses", { module: spec.module, type: spec.type, name: spec.name, phone: spec.phone, location: spec.location, description: spec.description });
      let photos = 0;
      for (const name of spec.photos.slice(0, 3)) {
        const data = this.image(name);
        if (!data) continue;
        await this.upload(owner, "POST", `/v1/vendor/businesses/${biz.id}/photos`, data);
        photos++;
      }
      if (!photos) await this.upload(owner, "POST", `/v1/vendor/businesses/${biz.id}/photos`, await card(spec.name, spec.description.slice(0, 60)));
      return biz.id as string;
    });
  }

  async publish(ownerKey: string, key: string, id: string, name: string): Promise<void> {
    await this.step(`publish-${key}`, `${name}: published`, async () => {
      await this.post(this.actor(ownerKey), `/v1/vendor/businesses/${id}/publish`);
      return true;
    });
  }

  async listingPhotos(owner: Actor, url: string, names: string[], method: "POST" | "PUT" = "POST"): Promise<void> {
    for (const name of names) await this.upload(owner, method, url, this.image(name));
  }
}

// What gets made, step by step.

interface Made {
  businesses: Record<string, string>;
  events: Record<string, { id: string; tiers: Record<string, string> }>;
  batches: Record<string, string>;
  courts: Record<string, string[]>;
  rooms: Record<string, { id: string; beds: string[] }[]>;
  products: { id: string; variant: string; title: string }[];
}

async function seedBusinesses(s: Seeder): Promise<Made> {
  const made: Made = { businesses: {}, events: {}, batches: {}, courts: {}, rooms: {}, products: [] };
  const owner = s.actor("owner");
  const ownerBiz = await s.db.businesses.find({ ownerId: owner.userId }).toArray();
  const byName = (name: string) => ownerBiz.find((b) => b.name.toLowerCase().startsWith(name));
  const smash = byName("smash badminton");
  const play = byName("play arena");
  const college = byName("college print");
  if (!smash || !play || !college) throw new SeedError("The vendor account is missing Smash Badminton Courts, Play Arena or College Print.");
  made.businesses.smash = smash._id.toHexString();
  made.businesses.playarena = play._id.toHexString();
  made.businesses.collegeprint = college._id.toHexString();

  s.say("Smash Badminton Courts: a ground with 3 badminton courts");
  const smashLoc = smash.location;
  const smashVenue = {
    address: [smashLoc?.doorNo, smashLoc?.building, smashLoc?.street, smashLoc?.area].filter(Boolean).join(", ") || "Eluru Road, Gudivada",
    city: smashLoc?.city ?? "Gudivada",
    pincode: smashLoc?.pincode ?? "521301",
    point: smashLoc?.point ?? { lat: 16.4328, lng: 81.0011 },
  };
  made.courts.smash = await s.step("ground-smash", "Smash Badminton Arena: 3 courts, hours, prices, photos, published", async () => {
    const ground = await s.post(owner, `/v1/vendor/businesses/${made.businesses.smash}/grounds`, {
      name: "Smash Badminton Arena",
      description: "Three indoor wooden-floor badminton courts with good lighting, racket rental and shuttles at the counter.",
      venue: { ...smashVenue, address: smashVenue.address.length >= 5 ? smashVenue.address : `${smashVenue.address}, Gudivada` },
      amenities: ["parking", "washrooms", "changing_rooms", "drinking_water", "seating", "equipment"],
    });
    await s.listingPhotos(owner, `/v1/vendor/grounds/${ground.id}/photos`, ["badminton_jump", "badminton_player", "badminton_racket"]);
    const hours = [0, 1, 2, 3, 4, 5, 6].map((day) => ({ day, open: "06:00", close: "22:00" }));
    for (const n of [1, 2, 3]) {
      await s.post(owner, `/v1/vendor/grounds/${ground.id}/courts`, {
        name: `Court ${n}`,
        sports: ["badminton"],
        slotMinutes: 60,
        hours,
        prices: { base: 30000, weekend: 35000, peak: [{ days: [1, 2, 3, 4, 5], start: "17:00", end: "21:00", price: 40000 }] },
        addOns: [
          { name: "Racket rental", price: 5000, per: "booking" },
          { name: "Mavis 350 shuttle tube", price: 15000, per: "booking" },
        ],
      });
    }
    const live = await s.post(owner, `/v1/vendor/grounds/${ground.id}/publish`);
    return (live.courtList as Data[]).map((c) => c.id as string);
  });
  made.courts.playarena = (await s.db.turfCourts.find({ businessId: play._id, status: "live" }).toArray()).map((c) => c._id.toHexString());

  s.say("Krishna Events: music night and stand-up comedy");
  const krishna = await s.business("owner", "krishna", OWNER_BUSINESSES.krishna);
  made.businesses.krishna = krishna;
  await s.publish("owner", "krishna", krishna, "Krishna Events");
  const venue = { name: "Krishna Events Hall", address: "Plot 18, MG Road, Labbipet, Vijayawada 520010", city: "Vijayawada", point: { lat: 16.504, lng: 80.646 } };
  const music = daysUntil(6, 7);
  made.events.music = await s.step("event-music", "Telugu Melodies Live: music night with 3 ticket tiers, poster, published", async () => {
    const event = await s.post(owner, `/v1/vendor/businesses/${krishna}/events`, {
      title: "Telugu Melodies Live: Music Night",
      description: "An evening of Telugu film melodies and folk hits with a 12-piece live band. Gates open at 6 pm; food stalls inside.",
      kind: "show",
      venue,
      online: null,
      startsAt: istAt(music, "18:30"),
      endsAt: istAt(music, "22:00"),
      team: null,
      tiers: [
        { name: "General", price: 49900, capacity: 300 },
        { name: "Gold", price: 99900, capacity: 120 },
        { name: "VIP", price: 199900, capacity: 40 },
      ],
      questions: [],
      refunds: "standard",
    });
    await s.upload(owner, "POST", `/v1/vendor/events/${event.id}/photo`, s.image("concert_singer") ?? (await card("Music Night", "Krishna Events")));
    await s.post(owner, `/v1/vendor/events/${event.id}/publish`);
    return { id: event.id as string, tiers: Object.fromEntries((event.tiers as Data[]).map((t) => [t.name, t.id])) };
  });
  const comedy = daysUntil(5, 14);
  made.events.comedy = await s.step("event-comedy", "Stand-up Comedy Night: 2 ticket tiers, poster, published", async () => {
    const event = await s.post(owner, `/v1/vendor/businesses/${krishna}/events`, {
      title: "Stand-up Comedy Night: Vijayawada Edition",
      description: "Four comics, two hours of Telugu and English stand-up. 16+ only.",
      kind: "show",
      venue: { name: "The Rooftop Stage", address: "4th Floor, Trendset Mall, Benz Circle, Vijayawada 520010", city: "Vijayawada", point: { lat: 16.4995, lng: 80.656 } },
      online: null,
      startsAt: istAt(comedy, "19:30"),
      endsAt: istAt(comedy, "21:30"),
      team: null,
      tiers: [
        { name: "Standard", price: 34900, capacity: 150 },
        { name: "Front Row", price: 69900, capacity: 30 },
      ],
      questions: [],
      refunds: "standard",
    });
    await s.upload(owner, "POST", `/v1/vendor/events/${event.id}/photo`, s.image("comedy_laugh") ?? (await card("Comedy Night", "Krishna Events")));
    await s.post(owner, `/v1/vendor/events/${event.id}/publish`);
    return { id: event.id as string, tiers: Object.fromEntries((event.tiers as Data[]).map((t) => [t.name, t.id])) };
  });

  s.say("Bright Minds Academy: maths tuition and spoken English");
  const bright = await s.business("owner", "brightminds", OWNER_BUSINESSES.brightminds);
  made.businesses.brightminds = bright;
  await s.publish("owner", "brightminds", bright, "Bright Minds Academy");
  made.batches.maths = await s.step("course-maths", "Class 10 Maths Tuition: in person, evening batch starting soon, published", async () => {
    const course = await s.post(owner, `/v1/vendor/businesses/${bright}/courses`, {
      title: "Class 10 Maths Tuition (AP Board)",
      description: "Algebra, geometry, trigonometry and statistics for the AP SSC exams. Weekly tests, doubt-clearing and printed notes.",
      category: "tuition",
      mode: "offline",
      venue: { name: "Bright Minds Academy", address: "2nd Floor, Sri Lakshmi Complex, NTR Stadium Road, Gudivada 521301", city: "Gudivada", point: { lat: 16.4352, lng: 80.9897 } },
      demo: null,
    });
    await s.upload(owner, "POST", `/v1/vendor/courses/${course.id}/photo`, s.image("class_maths"));
    const withBatch = await s.post(owner, `/v1/vendor/courses/${course.id}/batches`, {
      name: "Evening batch (Mon, Wed, Fri)",
      fee: 250000,
      capacity: 25,
      minStudents: null,
      slots: [1, 3, 5].map((day) => ({ day, start: "17:30", minutes: 90 })),
      startDate: istDate(daysUntil(1, 2)),
      classes: 36,
      endDate: null,
      onlineLink: null,
      coachIds: [],
    });
    await s.post(owner, `/v1/vendor/courses/${course.id}/publish`);
    return (withBatch.batches as Data[])[0].id as string;
  });
  made.batches.english = await s.step("course-english", "Spoken English for Beginners: online, weekend batch starting soon, published", async () => {
    const course = await s.post(owner, `/v1/vendor/businesses/${bright}/courses`, {
      title: "Spoken English for Beginners (Online)",
      description: "Live online classes on everyday conversation, interviews and presentations. Small groups, lots of speaking practice.",
      category: "languages",
      mode: "online",
      venue: null,
      demo: null,
    });
    await s.upload(owner, "POST", `/v1/vendor/courses/${course.id}/photo`, s.image("class_online"));
    const withBatch = await s.post(owner, `/v1/vendor/courses/${course.id}/batches`, {
      name: "Weekend batch (Sat, Sun)",
      fee: 180000,
      capacity: 30,
      minStudents: null,
      slots: [6, 0].map((day) => ({ day, start: "10:00", minutes: 60 })),
      startDate: istDate(daysUntil(6, 3)),
      classes: 16,
      endDate: null,
      onlineLink: "https://meet.jit.si/BrightMindsSpokenEnglish",
      coachIds: [],
    });
    await s.post(owner, `/v1/vendor/courses/${course.id}/publish`);
    return (withBatch.batches as Data[])[0].id as string;
  });

  s.say("Sri Sai Ladies PG: 3 rooms with beds and food");
  const facilities = new Set(((await s.get(null, "/v1/stays/facilities")) as Data[]).map((f) => f.key ?? f.id));
  const pick = (keys: string[]) => keys.filter((k) => facilities.has(k));
  const srisai = await s.business("owner", "srisai", OWNER_BUSINESSES.srisai);
  made.businesses.srisai = srisai;
  await s.publish("owner", "srisai", srisai, "Sri Sai Ladies PG");
  made.rooms.srisai = await s.step("property-srisai", "Sri Sai Ladies PG: property with 3 rooms, meals and photos, published", async () => {
    const property = await s.post(owner, `/v1/vendor/businesses/${srisai}/properties`, {
      name: "Sri Sai Ladies PG, Ameerpet",
      kind: "pg",
      description: "Clean, secure PG for students and working women. Three home-style veg meals, Wi-Fi, laundry and housekeeping.",
      address: { line: "H.No 7-1-212/A, Balkampet Road", area: "Ameerpet", city: "Hyderabad", pincode: "500016", point: { lat: 17.441, lng: 78.444 } },
      for: "women",
      occupants: ["students", "working"],
      food: { type: "veg", meals: ["breakfast", "lunch", "dinner"] },
      facilities: pick(["wifi", "power_backup", "laundry", "housekeeping", "hot_water", "ro_water", "cctv", "security", "study_table", "wardrobe"]),
      rules: { curfew: "22:00", guests: false, smoking: false, alcohol: false, pets: false, notes: "Visitors may meet residents in the lobby until 8 pm." },
      noticeDays: 30,
      deposit: { amount: 1000000, note: "Refundable; one month's rent" },
      nearby: [
        { kind: "metro", name: "Ameerpet Metro Station", km: 0.6 },
        { kind: "office", name: "Maitrivanam IT training centres", km: 0.5 },
        { kind: "college", name: "Vivekananda Degree College", km: 1.2 },
      ],
    });
    await s.listingPhotos(owner, `/v1/vendor/properties/${property.id}/photos`, ["room_white", "room_hotel", "food_thali"]);
    const rooms = [
      { name: "Room 101 · 2 sharing", kind: "shared", beds: 2, prices: { month: 850000, night: null }, features: ["attached_bath", "furnished", "window"] },
      { name: "Room 102 · 3 sharing", kind: "shared", beds: 3, prices: { month: 700000, night: null }, features: ["furnished", "window"] },
      { name: "Room 201 · Single AC", kind: "private", beds: 1, prices: { month: 1400000, night: null }, features: ["ac", "attached_bath", "furnished", "balcony"] },
    ];
    for (const room of rooms) await s.post(owner, `/v1/vendor/properties/${property.id}/rooms`, room);
    const live = await s.post(owner, `/v1/vendor/properties/${property.id}/publish`);
    return (live.rooms as Data[]).map((r) => ({ id: r.id as string, beds: (r.bedList as Data[]).map((b) => b.id as string) }));
  });

  s.say("Fresh Mart: grocery shop with 8 products and home delivery");
  const fresh = await s.business("owner", "freshmart", OWNER_BUSINESSES.freshmart);
  made.businesses.freshmart = fresh;
  await s.step("shop-setup-freshmart", "Fresh Mart: home delivery and pickup set up", async () => {
    await s.put(owner, `/v1/vendor/businesses/${fresh}/shop`, { delivery: true, pickup: true, radiusKm: 10, deliveryFee: { base: 2000, includedKm: 3, perKm: 500 }, minOrder: 10000, returns: false, notes: "Orders before 11 am are delivered the same day." });
    return true;
  });
  await s.publish("owner", "freshmart", fresh, "Fresh Mart");
  made.products = await s.step("products-freshmart", "Fresh Mart: 8 products with photos and prices", async () => {
    const out: { id: string; variant: string; title: string }[] = [];
    for (const p of PRODUCTS) {
      const product = await s.post(owner, `/v1/vendor/businesses/${fresh}/products`, { title: p.title, description: p.description, options: "options" in p ? p.options : [], variants: p.variants, status: "live" });
      await s.upload(owner, "PUT", `/v1/vendor/products/${product.id}/photo`, s.image(p.photo));
      out.push({ id: product.id, variant: (product.variants as Data[])[0].id, title: p.title });
    }
    return out;
  });

  s.say("Demo vendors: Vijaya Prints, Hyderabad Sports Hub, Ameerpet Boys Hostel");
  const vijaya = s.actor("vijaya");
  const prints = await s.business("vijaya", "vijayaprints", DEMO_BUSINESSES.vijayaprints);
  made.businesses.vijayaprints = prints;
  await s.step("pod-setup-vijayaprints", "Vijaya Prints: print products, prices and delivery area set up", async () => {
    await s.call(vijaya, "PATCH", `/v1/vendor/businesses/${prints}/pod`, {
      products: ["tshirts", "documents", "posters", "business_cards", "stickers"],
      serveAll: false,
      cities: ["Vijayawada", "Gudivada", "Hyderabad", "Guntur"],
      turnaroundDays: 2,
      minOrder: 0,
      notes: "Bulk orders of 50+ tees get 10% off. Call us for wedding invitations.",
      prices: [
        { product: "tshirts", basePrice: 34900 },
        { product: "documents", bw: 200, color: 1000 },
        { product: "posters", basePrice: 15000 },
        { product: "business_cards", basePrice: 150 },
        { product: "stickers", basePrice: 500 },
      ],
      deliveryFee: { base: 4000, includedKm: 5, perKm: 0 },
    });
    return true;
  });
  await s.publish("vijaya", "vijayaprints", prints, "Vijaya Prints");

  const arjun = s.actor("arjun");
  const hub = await s.business("arjun", "sportshub", DEMO_BUSINESSES.sportshub);
  made.businesses.sportshub = hub;
  await s.publish("arjun", "sportshub", hub, "Hyderabad Sports Hub");
  made.courts.sportshub = await s.step("ground-sportshub", "Hyderabad Sports Hub: turf with 2 football courts, published", async () => {
    const ground = await s.post(arjun, `/v1/vendor/businesses/${hub}/grounds`, {
      name: "Sports Hub Kondapur",
      description: "FIFA-grade artificial turf with floodlights, open from 5 am to midnight.",
      venue: { address: "Survey No. 66, Whitefields Road, Kondapur", city: "Hyderabad", pincode: "500084", point: { lat: 17.4615, lng: 78.3657 } },
      amenities: ["parking", "floodlights", "washrooms", "changing_rooms", "drinking_water", "seating", "first_aid"],
    });
    await s.listingPhotos(arjun, `/v1/vendor/grounds/${ground.id}/photos`, ["football_night", "football_boots", "football_ball"]);
    const hours = [0, 1, 2, 3, 4, 5, 6].map((day) => ({ day, open: "05:00", close: "24:00" }));
    for (const name of ["Football Court A (7-a-side)", "Football Court B (5-a-side)"]) {
      await s.post(arjun, `/v1/vendor/grounds/${ground.id}/courts`, {
        name,
        sports: ["football"],
        slotMinutes: 60,
        hours,
        prices: { base: 120000, weekend: 150000, peak: [{ days: [1, 2, 3, 4, 5], start: "18:00", end: "23:00", price: 140000 }] },
        addOns: [{ name: "Bibs and ball", price: 10000, per: "booking" }],
      });
    }
    const live = await s.post(arjun, `/v1/vendor/grounds/${ground.id}/publish`);
    return (live.courtList as Data[]).map((c) => c.id as string);
  });

  const srinivas = s.actor("srinivas");
  const hostel = await s.business("srinivas", "boyshostel", DEMO_BUSINESSES.boyshostel);
  made.businesses.boyshostel = hostel;
  await s.publish("srinivas", "boyshostel", hostel, "Ameerpet Boys Hostel");
  made.rooms.boyshostel = await s.step("property-boyshostel", "Ameerpet Boys Hostel: 3 rooms with beds and food, published", async () => {
    const property = await s.post(srinivas, `/v1/vendor/businesses/${hostel}/properties`, {
      name: "Ameerpet Boys Hostel",
      kind: "hostel",
      description: "Affordable beds for students and working men near the Ameerpet coaching centres, with three meals a day.",
      address: { line: "Plot 45, Mythrivanam Road", area: "Ameerpet", city: "Hyderabad", pincode: "500038", point: { lat: 17.4375, lng: 78.4483 } },
      for: "men",
      occupants: ["students", "working"],
      food: { type: "non_veg", meals: ["breakfast", "lunch", "dinner"] },
      facilities: pick(["wifi", "power_backup", "laundry", "hot_water", "ro_water", "cctv", "parking", "gym", "tv", "study_table"]),
      rules: { curfew: "23:00", guests: false, smoking: false, alcohol: false, pets: false, notes: "ID proof needed at check-in." },
      noticeDays: 15,
      deposit: { amount: 500000, note: "Refundable" },
      nearby: [
        { kind: "metro", name: "Ameerpet Metro Station", km: 0.4 },
        { kind: "office", name: "Maitrivanam IT training centres", km: 0.3 },
      ],
    });
    await s.listingPhotos(srinivas, `/v1/vendor/properties/${property.id}/photos`, ["room_bunk", "room_bunk_wood", "food_curry"]);
    const rooms = [
      { name: "Dorm A · 4 sharing", kind: "shared", beds: 4, prices: { month: 550000, night: 50000 }, features: ["furnished", "window"] },
      { name: "Room B · 3 sharing", kind: "shared", beds: 3, prices: { month: 650000, night: 60000 }, features: ["furnished", "window"] },
      { name: "Room C · 2 sharing AC", kind: "shared", beds: 2, prices: { month: 850000, night: 80000 }, features: ["ac", "attached_bath", "furnished"] },
    ];
    for (const room of rooms) await s.post(srinivas, `/v1/vendor/properties/${property.id}/rooms`, room);
    const live = await s.post(srinivas, `/v1/vendor/properties/${property.id}/publish`);
    return (live.rooms as Data[]).map((r) => ({ id: r.id as string, beds: (r.bedList as Data[]).map((b) => b.id as string) }));
  });
  return made;
}

async function seedSocial(s: Seeder, made: Made): Promise<void> {
  s.say("Posts, follows, likes and comments");
  const postIds = await s.step("posts", `${plural(POSTS.length, "business post")} and ${plural(PERSONAL_POSTS.length, "personal post")} with photos`, async () => {
    const ids: Record<string, string> = {};
    const one = async (by: string, text: string, photo: string, businessId: string | null) => {
      const actor = s.actor(by);
      const media = s.image(photo) ? await s.upload(actor, "POST", "/v1/social/media", s.image(photo)) : null;
      const post = await s.post(actor, "/v1/social/posts", { text, mediaIds: media ? [media.id] : [], kind: businessId ? "business" : "personal", businessId });
      return post.id as string;
    };
    for (const [i, p] of POSTS.entries()) ids[`${p.business}-${i}`] = await one(p.by, p.text, p.photo, made.businesses[p.business]!);
    for (const p of PERSONAL_POSTS) ids[`personal-${p.by}`] = await one(p.by, p.text, p.photo, null);
    return ids;
  });
  const post = (prefix: string, n = 0) => Object.entries(postIds).filter(([k]) => k.startsWith(prefix))[n]?.[1];

  await s.step("follows", "Follows: the customer and demo customers follow the demo businesses' owners", async () => {
    const pairs: [string, string[]][] = [
      ["customer", ["owner", "vijaya", "arjun", "srinivas"]],
      ["lakshmi", ["owner", "srinivas", "arjun"]],
      ["saikiran", ["owner", "vijaya"]],
      ["divya", ["owner", "vijaya"]],
      ["ravi", ["arjun", "srinivas", "owner"]],
      ["harika", ["owner", "vijaya"]],
    ];
    let made = 0;
    for (const [from, tos] of pairs) {
      const follower = s.actor(from);
      for (const to of tos) {
        const followee = s.actor(to);
        const since = new Date(Date.now() - 1000);
        await s.put(follower, `/v1/social/users/${followee.userId.toHexString()}/follow`);
        const follow = await s.db.follows.findOne({ followerId: follower.userId, followeeId: followee.userId, createdAt: { $gte: since } });
        if (follow) {
          made++;
          await s.track(follow._id);
          const notes = await s.db.notifications.find({ userId: followee.userId, actorId: follower.userId, createdAt: { $gte: since } }).toArray();
          await s.track(...notes.map((n) => n._id));
        }
      }
    }
    return made;
  });

  await s.step("reactions", "Likes and comments on the demo posts", async () => {
    const likes: [string, string | undefined][] = [
      ["customer", post("krishna")], ["customer", post("freshmart")], ["customer", post("smash")], ["customer", post("vijayaprints")], ["customer", post("brightminds")],
      ["lakshmi", post("srisai")], ["lakshmi", post("krishna", 1)], ["saikiran", post("smash")], ["saikiran", post("freshmart", 1)],
      ["divya", post("krishna")], ["divya", post("vijayaprints", 1)], ["ravi", post("sportshub")], ["ravi", post("boyshostel")],
      ["harika", post("brightminds")], ["harika", post("collegeprint")], ["vijaya", post("personal-divya")], ["arjun", post("personal-ravi")],
    ];
    for (const [who, id] of likes) if (id) await s.put(s.actor(who), `/v1/social/posts/${id}/like`);
    const comments: [string, string | undefined, string][] = [
      ["customer", post("krishna"), "Booked two Gold tickets already! 🎶"],
      ["customer", post("freshmart"), "Delivery was quick and the vegetables were really fresh 👍"],
      ["lakshmi", post("srisai", 1), "Felt very safe staying here. The food is like home."],
      ["saikiran", post("smash"), "The new courts are superb. See you on Monday evening!"],
      ["ravi", post("sportshub"), "Best turf in Kondapur. Booked for this week."],
      ["harika", post("brightminds"), "Sir explains trigonometry so clearly."],
      ["owner", post("personal-harika"), "All the best for your exams, Harika!"],
    ];
    for (const [who, id, text] of comments) if (id) await s.post(s.actor(who), `/v1/social/posts/${id}/comments`, { text });
    return { likes: likes.length, comments: comments.length };
  });
}

/** A print order with options the shop's setup allows: tees with a design, or document printing with a PDF. */
async function podOrder(s: Seeder, by: string, shopId: string, home: Home, label: string): Promise<{ id: string; orderNo: number }> {
  const actor = s.actor(by);
  const shop = (await s.db.businesses.findOne({ _id: new ObjectId(shopId) })) as BusinessDoc | null;
  const pod = shop?.pod;
  if (!pod) throw new SeedError(`${label}: the print shop has no setup.`);
  const priced = (product: PodProduct) => pod.products.includes(product) && pod.prices.some((p) => p.product === product);
  const choice = (["tshirts", "documents", "posters", "hoodies", "stickers", "business_cards"] as PodProduct[]).find(priced) ?? pod.products[0];
  if (!choice) throw new SeedError(`${label}: the print shop prints nothing yet.`);
  const info = productOf(choice);
  const price = pod.prices.find((p) => p.product === choice)!;
  const minimum = Math.max(price.minQuantity ?? 1, info.minQuantity);
  let body: Record<string, unknown>;
  if (info.pricing === "per_page") {
    const pdf = await notesPdf("Unit 3 Notes: Quadratic Equations", 12);
    const file = await s.call(actor, "POST", "/v1/pod/files", undefined, { data: pdf, type: "application/pdf", name: "unit-3-quadratic-equations.pdf" });
    body = { product: choice, options: { paperSize: "A4", binding: "Spiral bind" }, colour: (price.bw ?? 0) > 0 ? "bw" : "color", quantity: Math.max(2, Math.ceil(minimum / 12)), fileIds: [file.id] };
  } else {
    const design = await card("GUDIVADA STRIKERS", "Cricket Club · 2026", 1500, 1500, "#dc2626");
    const file = await s.call(actor, "POST", "/v1/pod/files", undefined, { data: design, type: "image/jpeg", name: "team-design.jpg" });
    const options: Record<string, string> = {};
    for (const [option, values] of Object.entries(info.options)) {
      const preferred: Record<string, string> = { size: "L", printType: "Screen Print", material: "Cotton", color: "Full Colour", sides: "Front" };
      const value = values?.includes(preferred[option] ?? "") ? preferred[option]! : values?.[0];
      if (value && (option === "size" || option === "sides")) options[option] = value;
    }
    body = { product: choice, options, quantity: Math.max(minimum, 4), fileIds: [file.id] };
  }
  const placed = await s.post(actor, "/v1/pod/orders", {
    shopId,
    ...body,
    address: { name: actor.name, phone: actor.phone.slice(-10), line: home.line, city: home.city, pincode: home.pincode, point: home.point },
    note: "Demo order",
    returnTo: RETURN_TO,
  });
  const status = await s.pay(placed.checkoutUrl);
  if (status !== "placed") throw new SeedError(`${label}: payment left the order ${status}.`);
  return { id: placed.order.id, orderNo: placed.order.orderNo };
}

async function podMove(s: Seeder, vendorKey: string, orderId: string, steps: string[]): Promise<void> {
  for (const status of steps) await s.post(s.actor(vendorKey), `/v1/vendor/orders/${orderId}/status`, { status });
}

async function shopOrder(s: Seeder, by: string, shopId: string, home: Home, lines: { product: number; quantity: number }[], products: Made["products"]): Promise<{ id: string; orderNo: number }> {
  const actor = s.actor(by);
  const placed = await s.post(actor, `/v1/shop/${shopId}/orders`, {
    lines: lines.map((l) => ({ productId: products[l.product]!.id, variantId: products[l.product]!.variant, quantity: l.quantity })),
    method: "delivery",
    address: { name: actor.name, phone: actor.phone.slice(-10), line: home.line, city: home.city, pincode: home.pincode, point: home.point },
    returnTo: RETURN_TO,
  });
  const status = await s.pay(placed.checkoutUrl);
  if (status !== "paid") throw new SeedError(`Fresh Mart order: payment left it ${status}.`);
  return { id: placed.order.id, orderNo: placed.order.orderNo };
}

/** Packed and offered to Ruxstar partners online in Gudivada. */
async function offerToPartners(s: Seeder, orderId: string): Promise<Data> {
  return s.post(s.actor("owner"), `/v1/shop/desk/orders/${orderId}/delivery`, { carrier: "partner" });
}

/** A Ruxstar partner takes the offer, picks up, photographs the parcel and gives the customer's code. */
async function partnerDelivers(s: Seeder, riderKey: string, customerKey: string, orderId: string): Promise<number> {
  const rider = s.actor(riderKey);
  const desk = await s.get(s.actor("owner"), `/v1/shop/desk/orders/${orderId}`);
  const jobId = desk.delivery?.jobId as string | undefined;
  if (!jobId) throw new SeedError("The shop order has no delivery job.");
  await s.post(rider, `/v1/delivery/jobs/${jobId}/accept`);
  await s.post(rider, `/v1/delivery/jobs/${jobId}/pickup`);
  await s.upload(rider, "PUT", `/v1/delivery/jobs/${jobId}/photo`, await card("Delivered", "Parcel at the door", 1200, 900, "#15803d"));
  const mine = await s.get(s.actor(customerKey), `/v1/shop/orders/${orderId}`);
  const code = mine.delivery?.dropCode as string | undefined;
  if (!code) throw new SeedError("The customer's order shows no delivery code.");
  const done = await s.post(rider, `/v1/delivery/jobs/${jobId}/deliver`, { code });
  return done.pay as number;
}

async function turfBook(s: Seeder, by: string, courtId: string, daysAhead: number, at: string): Promise<{ id: string; orderNo: number }> {
  const court = await s.db.turfCourts.findOne({ _id: new ObjectId(courtId) });
  const placed = await s.post(s.actor(by), `/v1/turf/courts/${courtId}/book`, { startAts: [istAt(daysAhead, at)], sport: court?.sports[0], returnTo: RETURN_TO });
  const status = await s.pay(placed.checkoutUrl);
  if (status !== "confirmed") throw new SeedError(`Turf booking: payment left it ${status}.`);
  return { id: placed.booking.id, orderNo: placed.booking.orderNo };
}

async function tickets(s: Seeder, by: string, event: { id: string; tiers: Record<string, string> }, tier: string, guests: string[]): Promise<{ id: string; orderNo: number }> {
  const actor = s.actor(by);
  const placed = await s.post(actor, `/v1/events/${event.id}/tickets`, {
    tickets: guests.map((name, i) => ({ tierId: event.tiers[tier], name, phone: i === 0 ? actor.phone.slice(-10) : `90000001${pad(10 + i)}` })),
    returnTo: RETURN_TO,
  });
  const status = await s.pay(placed.checkoutUrl);
  if (status !== "confirmed" && status !== "free") throw new SeedError(`Tickets: payment left them ${status}.`);
  return { id: placed.order.id, orderNo: placed.order.orderNo };
}

async function enrol(s: Seeder, by: string, batchId: string): Promise<{ id: string; orderNo: number }> {
  const placed = await s.post(s.actor(by), `/v1/coaching/batches/${batchId}/enrol`, { student: { childId: null }, returnTo: RETURN_TO });
  const status = await s.pay(placed.checkoutUrl);
  if (status !== "confirmed" && status !== "free") throw new SeedError(`Enrolment: payment left it ${status}.`);
  return { id: placed.order.id, orderNo: placed.order.orderNo };
}

async function reserve(s: Seeder, by: string, room: { id: string; beds: string[] }, bed: number, moveIn: string, months: number): Promise<{ id: string; orderNo: number }> {
  const placed = await s.post(s.actor(by), `/v1/stays/rooms/${room.id}/reserve`, { bedId: room.beds[bed], moveIn, stay: "month", months, returnTo: RETURN_TO });
  const status = await s.pay(placed.checkoutUrl);
  if (status !== "confirmed") throw new SeedError(`Reservation: payment left it ${status}.`);
  return { id: placed.reservation.id, orderNo: placed.reservation.orderNo };
}

const home = (key: string) => (key === "customer" ? CUSTOMER_HOME : PEOPLE.find((p) => p.key === key)!.home);

interface OrderNote {
  who: string;
  what: string;
  state: string;
  orderNo: number;
}

async function seedOrders(s: Seeder, made: Made): Promise<OrderNote[]> {
  const notes: OrderNote[] = [];
  const note = (who: string, what: string, state: string, order: { orderNo: number }) => notes.push({ who, what, state, orderNo: order.orderNo });
  const b = made.businesses;

  s.say("Orders: print on demand");
  const cpProgress = await s.step("order-customer-collegeprint", "Customer: College Print order, now printing", async () => {
    const o = await podOrder(s, "customer", b.collegeprint!, CUSTOMER_HOME, "College Print");
    await podMove(s, "owner", o.id, ["accepted", "printing"]);
    return o;
  });
  note("customer", "College Print print order", "printing (in progress)", cpProgress);
  const vpDone = await s.step("order-customer-vijayaprints", "Customer: Vijaya Prints order, delivered and reviewed", async () => {
    const o = await podOrder(s, "customer", b.vijayaprints!, CUSTOMER_HOME, "Vijaya Prints");
    await podMove(s, "vijaya", o.id, ["accepted", "printing", "ready", "delivered"]);
    await s.put(s.actor("customer"), `/v1/pod/orders/${o.id}/review`, { rating: 5, text: "Print quality is excellent and it reached Gudivada in two days." });
    return o;
  });
  note("customer", "Vijaya Prints print order", "delivered, reviewed 5★", vpDone);
  const cpDone = await s.step("order-harika-collegeprint", "Harika: College Print order, delivered and reviewed", async () => {
    const o = await podOrder(s, "harika", b.collegeprint!, home("harika"), "College Print");
    await podMove(s, "owner", o.id, ["accepted", "printing", "ready", "delivered"]);
    await s.put(s.actor("harika"), `/v1/pod/orders/${o.id}/review`, { rating: 4, text: "Neatly printed and bound. Will order again before exams." });
    return o;
  });
  note("harika", "College Print print order", "delivered, reviewed 4★", cpDone);
  const vpProgress = await s.step("order-ravi-vijayaprints", "Ravi Teja: Vijaya Prints order, now printing", async () => {
    const o = await podOrder(s, "ravi", b.vijayaprints!, home("ravi"), "Vijaya Prints");
    await podMove(s, "vijaya", o.id, ["accepted", "printing"]);
    return o;
  });
  note("ravi", "Vijaya Prints print order", "printing (in progress)", vpProgress);
  for (const n of await placeNewOrders(s, made, 0)) notes.push(n);

  s.say("Orders: event tickets");
  const music = made.events.music!;
  const comedy = made.events.comedy!;
  const customerName = s.actor("customer").name;
  note("customer", "2 Gold tickets, Telugu Melodies Live", "confirmed (QR tickets)", await s.step("order-customer-music", "Customer: 2 music night tickets", () => tickets(s, "customer", music, "Gold", [customerName, "Sravani K"])));
  note("divya", "1 General ticket, Telugu Melodies Live", "confirmed", await s.step("order-divya-music", "Divya Sri: 1 music night ticket", () => tickets(s, "divya", music, "General", ["Divya Sri Kommineni"])));
  note("lakshmi", "2 Standard tickets, Comedy Night", "confirmed", await s.step("order-lakshmi-comedy", "Lakshmi Prasanna: 2 comedy tickets", () => tickets(s, "lakshmi", comedy, "Standard", ["Lakshmi Prasanna Bandi", "Keerthi B"])));
  note("saikiran", "1 Front Row ticket, Comedy Night", "confirmed", await s.step("order-saikiran-comedy", "Sai Kiran: 1 comedy ticket", () => tickets(s, "saikiran", comedy, "Front Row", ["Sai Kiran Reddy"])));

  s.say("Orders: coaching");
  note("customer", "Class 10 Maths Tuition enrolment", "confirmed", await s.step("order-customer-maths", "Customer: maths tuition enrolment", () => enrol(s, "customer", made.batches.maths!)));
  note("harika", "Class 10 Maths Tuition enrolment", "confirmed", await s.step("order-harika-maths", "Harika: maths tuition enrolment", () => enrol(s, "harika", made.batches.maths!)));
  note("lakshmi", "Spoken English (online) enrolment", "confirmed", await s.step("order-lakshmi-english", "Lakshmi Prasanna: spoken English enrolment", () => enrol(s, "lakshmi", made.batches.english!)));
  note("divya", "Spoken English (online) enrolment", "confirmed", await s.step("order-divya-english", "Divya Sri: spoken English enrolment", () => enrol(s, "divya", made.batches.english!)));

  s.say("Orders: turf bookings");
  const smash = made.courts.smash!;
  note("customer", "Smash Badminton Court 1, tomorrow 7 pm", "confirmed", await s.step("order-customer-smash", "Customer: ground booking tomorrow evening", () => turfBook(s, "customer", smash[0]!, 1, "19:00")));
  note("saikiran", "Smash Badminton Court 2, in 2 days 6 pm", "confirmed", await s.step("order-saikiran-smash", "Sai Kiran: badminton booking", () => turfBook(s, "saikiran", smash[1] ?? smash[0]!, 2, "18:00")));
  if (made.courts.playarena?.[0]) {
    note("harika", "Play Arena Kids court, in 2 days 5 pm", "confirmed", await s.step("order-harika-playarena", "Harika: Play Arena booking", () => turfBook(s, "harika", made.courts.playarena![0]!, 2, "17:00")));
  }
  const hub = made.courts.sportshub!;
  note("ravi", "Sports Hub Court A, in 2 days 8 pm", "confirmed", await s.step("order-ravi-sportshub", "Ravi Teja: football turf booking", () => turfBook(s, "ravi", hub[0]!, 2, "20:00")));
  note("lakshmi", "Sports Hub Court B, in 3 days 7 am", "confirmed", await s.step("order-lakshmi-sportshub", "Lakshmi Prasanna: football turf booking", () => turfBook(s, "lakshmi", hub[1] ?? hub[0]!, 3, "07:00")));

  s.say("Orders: stays");
  const nextMonth = firstOfNextMonth();
  // Stays takes at most one month's rent up front.
  note("lakshmi", `Sri Sai Ladies PG, Room 101 bed from ${nextMonth}, first month paid`, "confirmed", await s.step("order-lakshmi-srisai", "Lakshmi Prasanna: PG reservation for next month", () => reserve(s, "lakshmi", made.rooms.srisai![0]!, 0, nextMonth, 1)));
  note("ravi", `Ameerpet Boys Hostel, Dorm A bed from ${nextMonth}, first month paid`, "confirmed", await s.step("order-ravi-boyshostel", "Ravi Teja: hostel reservation", () => reserve(s, "ravi", made.rooms.boyshostel![0]!, 0, nextMonth, 1)));
  note("saikiran", `Ameerpet Boys Hostel, Room B bed from ${nextMonth}, first month paid`, "confirmed", await s.step("order-saikiran-boyshostel", "Sai Kiran: hostel reservation", () => reserve(s, "saikiran", made.rooms.boyshostel![1]!, 0, nextMonth, 1)));

  s.say("Orders: Fresh Mart, with Ruxstar partner deliveries");
  const naveen = s.actor("naveen");
  await s.step("rider-naveen-gudivada", "Naveen online in Gudivada for the two shop deliveries", async () => {
    await s.post(naveen, "/v1/delivery/online", { online: true, city: "Gudivada" });
    return true;
  });
  const delivered = async (key: string, by: string, lines: { product: number; quantity: number }[], review: { product: number; rating: number; text: string }) =>
    s.step(key, `${by === "customer" ? "Customer" : "Sai Kiran"}: Fresh Mart order delivered by a Ruxstar partner and reviewed`, async () => {
      const o = await shopOrder(s, by, b.freshmart!, home(by), lines, made.products);
      for (const status of ["accepted", "packed"]) await s.post(s.actor("owner"), `/v1/shop/desk/orders/${o.id}/move`, { status });
      await offerToPartners(s, o.id);
      const pay = await partnerDelivers(s, "naveen", by, o.id);
      await s.put(s.actor(by), `/v1/shop/orders/${o.id}/products/${made.products[review.product]!.id}/review`, { rating: review.rating, text: review.text });
      return { ...o, pay };
    });
  const first = await delivered("order-customer-freshmart-delivered", "customer", [{ product: 0, quantity: 1 }, { product: 1, quantity: 1 }, { product: 2, quantity: 2 }], { product: 0, rating: 5, text: "Good quality rice, delivered in 30 minutes." });
  note("customer", "Fresh Mart: rice, oil, milk", `delivered by Naveen (partner pay ${rupees(first.pay)}), reviewed 5★`, first);
  const second = await delivered("order-saikiran-freshmart-delivered", "saikiran", [{ product: 1, quantity: 1 }, { product: 4, quantity: 1 }, { product: 5, quantity: 1 }], { product: 1, rating: 4, text: "Oil smells fresh. Packing could be better." });
  note("saikiran", "Fresh Mart: oil, bananas, eggs", `delivered by Naveen (partner pay ${rupees(second.pay)}), reviewed 4★`, second);
  await s.step("rider-naveen-vijayawada", "Naveen back online in Vijayawada", async () => {
    await s.post(naveen, "/v1/delivery/online", { online: true, city: "Vijayawada" });
    return true;
  });

  const ready = await s.step("order-customer-freshmart-ready", "Customer: Fresh Mart order packed and waiting for a partner", async () => {
    const o = await shopOrder(s, "customer", b.freshmart!, CUSTOMER_HOME, [{ product: 3, quantity: 2 }, { product: 6, quantity: 1 }, { product: 5, quantity: 1 }], made.products);
    for (const status of ["accepted", "packed"]) await s.post(s.actor("owner"), `/v1/shop/desk/orders/${o.id}/move`, { status });
    return o;
  });
  await riderOnline(s);
  const offer = await s.step("offer-freshmart-ready", "Fresh Mart: the packed order offered to partners in Gudivada", async () => {
    const answer = await offerToPartners(s, ready.id);
    return { offerUntil: answer?.delivery?.offerUntil ?? null, pay: answer?.delivery?.pay ?? null };
  });
  note("customer", "Fresh Mart: tomatoes, onions, eggs", `packed, offered to partners (pay ${offer.pay ? rupees(offer.pay) : "?"})`, ready);
  return notes;
}

/** Venkateswarlu online in Gudivada, the city key Fresh Mart's offers use. His state before the first run is kept. */
async function riderOnline(s: Seeder): Promise<void> {
  const rider = s.actor("rider");
  if (!s.doc.before.riderState) {
    const state = await s.db.riderStates.findOne({ _id: rider.userId });
    await s.remember({ before: { ...s.doc.before, riderState: state ? { online: state.online, city: state.city, point: state.point } : { online: false, city: null, point: null } } });
  }
  await s.post(rider, "/v1/delivery/online", { online: true, city: "Gudivada" });
}

/** One order waiting for acceptance at College Print, Vijaya Prints and Fresh Mart. Round 0 is the first run; --refresh makes the next ones. */
async function placeNewOrders(s: Seeder, made: Made, round: number): Promise<OrderNote[]> {
  const b = made.businesses;
  const tag = round ? `-r${round}` : "";
  const out: OrderNote[] = [];
  const cp = await s.step(`new-collegeprint${tag}`, "Sai Kiran: new College Print order waiting for acceptance", async () => ({ ...(await podOrder(s, "saikiran", b.collegeprint!, home("saikiran"), "College Print")), kind: "pod", vendor: "owner" }));
  out.push({ who: "saikiran", what: "College Print print order", state: "NEW (waiting for acceptance)", orderNo: cp.orderNo });
  const vp = await s.step(`new-vijayaprints${tag}`, "Divya Sri: new Vijaya Prints order waiting for acceptance", async () => ({ ...(await podOrder(s, "divya", b.vijayaprints!, home("divya"), "Vijaya Prints")), kind: "pod", vendor: "vijaya" }));
  out.push({ who: "divya", what: "Vijaya Prints print order", state: "NEW (waiting for acceptance)", orderNo: vp.orderNo });
  const fm = await s.step(`new-freshmart${tag}`, "Harika: new Fresh Mart order waiting for acceptance", async () => ({ ...(await shopOrder(s, "harika", b.freshmart!, home("harika"), [{ product: 7, quantity: 2 }, { product: 4, quantity: 1 }, { product: 2, quantity: 1 }], made.products)), kind: "shop", vendor: "owner" }));
  out.push({ who: "harika", what: "Fresh Mart: masala, bananas, milk", state: "NEW (waiting for acceptance)", orderNo: fm.orderNo });
  return out;
}

// Function halls, gyms, groceries, salons and spas, clinics and the Guntur ground.

interface MoreMade {
  businesses: Record<string, string>;
  venues: Record<string, { id: string; halls: Record<string, string>; packages: Record<string, string>; addOns: Record<string, string> }>;
  gyms: Record<string, string>;
  stores: Record<string, { title: string; id: string; variants: string[] }[]>;
  places: Record<string, { id: string; staff: string[]; services: string[] }>;
  courts: Record<string, string[]>;
}

const byName = (list: Data[]) => Object.fromEntries(list.map((x) => [x.name as string, x.id as string]));

async function seedMoreBusinesses(s: Seeder): Promise<MoreMade> {
  const more: MoreMade = { businesses: {}, venues: {}, gyms: {}, stores: {}, places: {}, courts: {} };
  const owner = (key: MoreKey) => s.actor(MORE_BUSINESSES[key].owner);
  const create = async (key: MoreKey, publish = true) => {
    const spec = MORE_BUSINESSES[key];
    more.businesses[key] = await s.business(spec.owner, key, spec);
    if (publish) await s.publish(spec.owner, key, more.businesses[key]!, spec.name);
    return more.businesses[key]!;
  };

  s.say("Function halls: Sri Venkateswara Banquets (Hyderabad), Kanaka Durga Kalyana Mandapam (Vijayawada)");
  for (const v of VENUES) {
    const biz = await create(v.business);
    const vendor = owner(v.business);
    more.venues[v.key] = await s.step(`venue-${v.key}`, `${MORE_BUSINESSES[v.business].name}: ${plural(v.halls.length, "hall")}, packages, add-ons and photos, published`, async () => {
      const venue = await s.post(vendor, `/v1/vendor/halls/businesses/${biz}/venues`, v.body);
      await s.listingPhotos(vendor, `/v1/vendor/halls/venues/${venue.id}/photos`, v.photos);
      for (const hall of v.halls) {
        const after = await s.post(vendor, `/v1/vendor/halls/venues/${venue.id}/halls`, hall.body);
        const id = byName(after.hallList)[(hall.body as { name: string }).name]!;
        await s.upload(vendor, "POST", `/v1/vendor/halls/halls/${id}/photos`, s.image(hall.photo));
      }
      for (const p of v.packages) await s.post(vendor, `/v1/vendor/halls/venues/${venue.id}/packages`, p);
      for (const a of v.addOns) await s.post(vendor, `/v1/vendor/halls/venues/${venue.id}/add-ons`, a);
      const live = await s.post(vendor, `/v1/vendor/halls/venues/${venue.id}/publish`);
      return { id: venue.id as string, halls: byName(live.hallList), packages: byName(live.packages), addOns: byName(live.addOns) };
    });
  }

  s.say("Gyms: Iron Paradise Fitness (Hyderabad), Shakti Women's Yoga & Fitness (Vijayawada)");
  for (const g of GYMS) {
    const biz = await create(g.business);
    const vendor = owner(g.business);
    more.gyms[g.key] = await s.step(`gym-${g.key}`, `${MORE_BUSINESSES[g.business].name}: hours, trainers, 6 plans and photos, published`, async () => {
      const gym = await s.post(vendor, `/v1/vendor/gym/businesses/${biz}/gyms`, g.body);
      await s.listingPhotos(vendor, `/v1/vendor/gym/gyms/${gym.id}/photos`, g.photos);
      await s.post(vendor, `/v1/vendor/gym/gyms/${gym.id}/publish`);
      return gym.id as string;
    });
  }

  s.say("Groceries: Annapurna Supermarket (Hyderabad), Sri Balaji Kirana (Gudivada)");
  for (const store of STORES) {
    const spec = MORE_BUSINESSES[store.key];
    const biz = await create(store.key, false);
    const vendor = owner(store.key);
    await s.step(`grocery-setup-${store.key}`, `${spec.name}: delivery slots, hours, fees and returns set up`, async () => {
      await s.put(vendor, `/v1/vendor/grocery/businesses/${biz}/grocery`, store.setup);
      return true;
    });
    await s.publish(spec.owner, store.key, biz, spec.name);
    more.stores[store.key] = await s.step(`grocery-products-${store.key}`, `${spec.name}: ${store.products.length} products with packs, stock and photos`, async () => {
      const out: MoreMade["stores"][string] = [];
      for (const p of store.products) {
        const { photo, ...body } = p;
        const product = await s.post(vendor, `/v1/vendor/grocery/businesses/${biz}/products`, body);
        if (photo) await s.upload(vendor, "PUT", `/v1/vendor/grocery/products/${product.id}/photo`, s.image(photo));
        out.push({ title: p.title, id: product.id, variants: (product.variants as Data[]).map((v) => v.id as string) });
      }
      return out;
    });
  }

  s.say("Salons, spas and clinics: Glow Unisex Salon, Serene Ayurvedic Spa, Sai Family Clinic, Smile Care Dental & Skin Clinic");
  for (const place of PLACES) {
    const spec = MORE_BUSINESSES[place.key];
    const biz = await create(place.key);
    const vendor = owner(place.key);
    more.places[place.key] = await s.step(`place-${place.key}`, `${spec.name}: ${plural(place.staff.length, place.module === "clinic" ? "doctor" : "stylist")}, ${plural(place.services.length, "service")}, photos, published`, async () => {
      const base = `/v1/vendor/${place.module}`;
      const made = await s.post(vendor, `${base}/businesses/${biz}/places`, place.body);
      await s.listingPhotos(vendor, `${base}/places/${made.id}/photos`, place.photos);
      let staffIds: Record<string, string> = {};
      for (const person of place.staff) staffIds = byName((await s.post(vendor, `${base}/places/${made.id}/staff`, person)).staffList);
      for (const { staff, ...service } of place.services) {
        await s.post(vendor, `${base}/places/${made.id}/services`, { ...service, staffIds: staff.map((i) => staffIds[place.staff[i]!.name]!) });
      }
      const live = await s.post(vendor, `${base}/places/${made.id}/publish`);
      const staffNames = byName(live.staffList);
      const serviceNames = byName(live.serviceList);
      return { id: made.id as string, staff: place.staff.map((p) => staffNames[p.name]!), services: place.services.map((sv) => serviceNames[sv.name]!) };
    });
  }

  s.say("Turf: Guntur Sports Arena, 2 box cricket and 2 badminton courts");
  const arena = await create("gunturarena");
  const kiran = owner("gunturarena");
  more.courts.gunturarena = await s.step("ground-gunturarena", "Guntur Sports Arena: 2 box cricket and 2 badminton courts with peak prices and add-ons, published", async () => {
    const ground = await s.post(kiran, `/v1/vendor/businesses/${arena}/grounds`, {
      name: "Guntur Sports Arena, Brodipet",
      description: "Two floodlit box cricket nets with turf pitches and two indoor wooden badminton courts. Bowling machine on request.",
      venue: { address: "H.No 4-7-18, Brodipet Main Road, Brodipet", city: "Guntur", pincode: "522002", point: { lat: 16.3008, lng: 80.4428 } },
      amenities: ["parking", "floodlights", "washrooms", "changing_rooms", "drinking_water", "seating", "first_aid", "equipment"],
    });
    await s.listingPhotos(kiran, `/v1/vendor/grounds/${ground.id}/photos`, ["cricket_stadium", "cricket_batsman", "badminton_jump"]);
    const weekdays = [1, 2, 3, 4, 5];
    for (const n of [1, 2]) {
      await s.post(kiran, `/v1/vendor/grounds/${ground.id}/courts`, {
        name: `Box Cricket Court ${n}`,
        sports: ["box_cricket"],
        slotMinutes: 60,
        hours: week("06:00", "24:00"),
        prices: { base: 100000, weekend: 120000, peak: [{ days: weekdays, start: "18:00", end: "23:00", price: 140000 }] },
        addOns: [
          { name: "Tennis balls & stumps", price: 10000, per: "booking" },
          { name: "Bowling machine", price: 30000, per: "slot" },
        ],
      });
    }
    for (const n of ["A", "B"]) {
      await s.post(kiran, `/v1/vendor/grounds/${ground.id}/courts`, {
        name: `Badminton Court ${n}`,
        sports: ["badminton"],
        slotMinutes: 60,
        hours: week("05:00", "23:00"),
        prices: { base: 35000, weekend: 40000, peak: [{ days: weekdays, start: "17:00", end: "21:00", price: 45000 }] },
        addOns: [
          { name: "Racket rental", price: 5000, per: "booking" },
          { name: "Yonex Mavis 350 shuttle tube", price: 15000, per: "booking" },
        ],
      });
    }
    const live = await s.post(kiran, `/v1/vendor/grounds/${ground.id}/publish`);
    return (live.courtList as Data[]).map((c) => c.id as string);
  });
  return more;
}

type Placed = { id: string; orderNo: number };

async function hallBook(s: Seeder, by: string, hallId: string, body: { date: string; session: string; packageId?: string; guests?: number; addOnIds?: string[]; note?: string }): Promise<Placed> {
  const placed = await s.post(s.actor(by), `/v1/halls/halls/${hallId}/book`, { ...body, returnTo: RETURN_TO });
  const status = await s.pay(placed.checkoutUrl);
  if (status !== "confirmed") throw new SeedError(`Hall booking: payment left it ${status}.`);
  return { id: placed.booking.id, orderNo: placed.booking.orderNo };
}

async function gymJoin(s: Seeder, by: string, gymId: string, plan: string, startDate: string): Promise<Placed> {
  const placed = await s.post(s.actor(by), `/v1/gym/${gymId}/join`, { plan, startDate, returnTo: RETURN_TO });
  const status = await s.pay(placed.checkoutUrl);
  if (status !== "confirmed" && status !== "free") throw new SeedError(`Gym membership: payment left it ${status}.`);
  return { id: placed.membership.id, orderNo: placed.membership.orderNo };
}

/** Free start times for the services from `daysAhead`, a day at a time; empty when nothing is free in the days looked at. */
async function freeTimes(s: Seeder, module: "salon" | "clinic", placeId: string, serviceIds: string[], daysAhead: number, staffId?: string, days = 1): Promise<{ startAt: string; staffIds: string[] }[]> {
  const out: { startAt: string; staffIds: string[] }[] = [];
  for (let d = daysAhead; d < daysAhead + days; d++) {
    const answer = await s.get(null, `/v1/${module}/${placeId}/times?date=${istDate(d)}&services=${serviceIds.join(",")}${staffId ? `&staffId=${staffId}` : ""}`);
    out.push(...(answer.times as Data[]).filter((t) => t.free).map((t) => ({ startAt: t.startAt as string, staffIds: t.staffIds as string[] })));
  }
  return out;
}

async function apptBook(
  s: Seeder,
  by: string,
  module: "salon" | "clinic",
  placeId: string,
  serviceIds: string[],
  startAt: string,
  extra: { staffId?: string; note?: string; patient?: object },
): Promise<Placed & { startAt: string }> {
  const placed = await s.post(s.actor(by), `/v1/${module}/${placeId}/book`, { serviceIds, startAt, ...extra, returnTo: RETURN_TO });
  const status = await s.pay(placed.checkoutUrl);
  if (status !== "confirmed") throw new SeedError(`Appointment: payment left it ${status}.`);
  return { id: placed.booking.id, orderNo: placed.booking.orderNo, startAt: placed.booking.startAt ?? startAt };
}

/** The first free time at or after `hhmm` that day, or the first free one after it within a week. */
async function timeAround(s: Seeder, module: "salon" | "clinic", placeId: string, serviceIds: string[], daysAhead: number, hhmm: string, staffId?: string): Promise<string> {
  const want = new Date(istAt(daysAhead, hhmm)).getTime();
  const times = await freeTimes(s, module, placeId, serviceIds, daysAhead, staffId, 7);
  const pick = times.find((t) => new Date(t.startAt).getTime() >= want) ?? times[0];
  if (!pick) throw new SeedError(`No free time at ${module} place ${placeId} in the week from ${istDate(daysAhead)}.`);
  return pick.startAt;
}

async function turfBookMany(s: Seeder, by: string, courtId: string, daysAhead: number, at: string[], extra: { addOns?: { name: string; quantity: number }[]; weeks?: number } = {}): Promise<Placed> {
  const court = await s.db.turfCourts.findOne({ _id: new ObjectId(courtId) });
  const addOns = (extra.addOns ?? []).map((a) => {
    const found = court?.addOns.find((x) => x.name === a.name);
    if (!found) throw new SeedError(`The court has no add-on ${a.name}.`);
    return { id: found.id, quantity: a.quantity };
  });
  const placed = await s.post(s.actor(by), `/v1/turf/courts/${courtId}/book`, {
    startAts: at.map((t) => istAt(daysAhead, t)),
    sport: court?.sports[0],
    ...(addOns.length ? { addOns } : {}),
    ...(extra.weeks ? { weeks: extra.weeks } : {}),
    returnTo: RETURN_TO,
  });
  const status = await s.pay(placed.checkoutUrl);
  if (status !== "confirmed") throw new SeedError(`Turf booking: payment left it ${status}.`);
  return { id: placed.booking.id, orderNo: placed.booking.orderNo };
}

/** A grocery order delivered in the store's first slot with room, or as soon as possible when the store offers it now. */
async function groceryOrder(s: Seeder, by: string, storeId: string, products: MoreMade["stores"][string], lines: [title: string, pack: number, quantity: number][], asap = false): Promise<Placed & { lines: Data[] }> {
  const actor = s.actor(by);
  const h = home(by);
  const options = await s.get(actor, `/v1/grocery/${storeId}/slots`);
  const open = (options.slots as Data[]).find((o) => o.left > 0);
  const slot = asap && options.asap?.now ? { kind: "asap" } : open ? { kind: "slot", slotId: open.slotId, date: open.date } : options.asap?.now ? { kind: "asap" } : null;
  if (!slot) throw new SeedError("The grocery store has no delivery slot with room.");
  const placed = await s.post(actor, `/v1/grocery/${storeId}/orders`, {
    lines: lines.map(([title, pack, quantity]) => {
      const p = products.find((x) => x.title === title);
      if (!p) throw new SeedError(`No grocery product ${title}.`);
      return { productId: p.id, variantId: p.variants[pack]!, quantity };
    }),
    method: "delivery",
    address: { name: actor.name, phone: actor.phone.slice(-10), line: h.line, city: h.city, pincode: h.pincode, point: h.point },
    slot,
    returnTo: RETURN_TO,
  });
  const status = await s.pay(placed.checkoutUrl);
  if (status !== "paid") throw new SeedError(`Grocery order: payment left it ${status}.`);
  return { id: placed.order.id, orderNo: placed.order.orderNo, lines: placed.order.lines };
}

/** The order line for a product, by its title. */
const lineOf = (lines: Data[], products: MoreMade["stores"][string], title: string): string => {
  const id = products.find((p) => p.title === title)?.id;
  const line = lines.find((l) => l.productId === id || l.product?.id === id || l.title === title);
  if (!line) throw new SeedError(`The order has no line for ${title}.`);
  return line.id as string;
};

async function seedMoreOrders(s: Seeder, more: MoreMade): Promise<{ notes: OrderNote[]; arrivals: { key: string; label: string; module: "salon" | "clinic"; vendor: string; booking: Placed & { startAt: string } }[] }> {
  const notes: OrderNote[] = [];
  const note = (who: string, what: string, state: string, order: { orderNo: number }) => notes.push({ who, what, state, orderNo: order.orderNo });
  const arrivals: Awaited<ReturnType<typeof seedMoreOrders>>["arrivals"] = [];
  const b = more.businesses;

  s.say("Orders: function halls");
  const banquets = more.venues.banquets!;
  const mandapam = more.venues.mandapam!;
  const rk = s.actor("ramakrishna");
  const ravi = await s.step("order-ravi-banquets", "Ravi Teja: Grand Ballroom reception with veg catering, advance paid", () =>
    hallBook(s, "ravi", banquets.halls["Grand Ballroom"]!, {
      date: istDate(60),
      session: "evening",
      packageId: banquets.packages["Andhra Veg Wedding Meals"]!,
      guests: 300,
      addOnIds: [banquets.addOns["Stage & floral decoration"]!],
      note: "Wedding reception for Ravi & Sravya. Mehendi stage on the left, please.",
    }),
  );
  note("ravi", `Grand Ballroom, evening ${istDate(60)}, 300 veg plates + decoration`, "confirmed, advance paid, balance due", ravi);
  const lakshmi = await s.step("order-lakshmi-banquets", "Lakshmi Prasanna: Lotus Hall birthday, advance and balance paid", async () => {
    const o = await hallBook(s, "lakshmi", banquets.halls["Lotus Hall"]!, {
      date: istDate(21),
      session: "morning",
      packageId: banquets.packages["Hall only"]!,
      addOnIds: [banquets.addOns["DJ & sound system"]!],
      note: "Daughter's first birthday, about 120 guests.",
    });
    const balance = await s.post(s.actor("lakshmi"), `/v1/halls/orders/${o.id}/pay-balance`, { returnTo: RETURN_TO });
    const status = await s.pay(balance.checkoutUrl);
    if (status !== "confirmed") throw new SeedError(`Hall balance: payment left it ${status}.`);
    return o;
  });
  note("lakshmi", `Lotus Hall, morning ${istDate(21)}, hall only + DJ`, "confirmed, fully paid", lakshmi);
  const cancelled = await s.step("order-customer-mandapam-cancelled", "Customer: mandapam booking cancelled, half refunded", async () => {
    const o = await hallBook(s, "customer", mandapam.halls["Main Mandapam"]!, { date: istDate(20), session: "evening", packageId: mandapam.packages["Mandapam only"]!, note: "Engagement function." });
    const after = await s.post(s.actor("customer"), `/v1/halls/orders/${o.id}/cancel`, { reason: "The family moved the engagement to next year." });
    return { ...o, refund: (after.refund?.amount as number | undefined) ?? null, percent: (after.refund?.percent as number | undefined) ?? null };
  });
  note("customer", `Main Mandapam, evening ${istDate(20)}, hall only`, `cancelled, ${cancelled.percent ?? "?"}% of the advance refunded${cancelled.refund ? ` (${rupees(cancelled.refund)})` : ""}`, cancelled);
  const divya = await s.step("order-divya-mandapam", "Divya Sri: full-day wedding at the mandapam with banana-leaf meals, advance paid", () =>
    hallBook(s, "divya", mandapam.halls["Main Mandapam"]!, {
      date: istDate(75),
      session: "full_day",
      packageId: mandapam.packages["Banana-leaf Andhra Bhojanam"]!,
      guests: 250,
      addOnIds: [mandapam.addOns["Nadaswaram & mangala vaadyam"]!],
      note: "Muhurtham at 10:42 am. Lunch for 250 after.",
    }),
  );
  note("divya", `Main Mandapam, full day ${istDate(75)}, 250 banana-leaf meals + nadaswaram`, "confirmed, advance paid, balance due", divya);
  await s.step("visit-saikiran-banquets", "Sai Kiran: site visit requested at Sri Venkateswara Banquets", async () => {
    await s.post(s.actor("saikiran"), `/v1/halls/${banquets.id}/visits`, { date: istDate(3), from: "16:00", to: "17:00", message: "Looking for a hall for my sister's wedding in March, about 500 guests." });
    return true;
  });
  await s.step("visit-divya-mandapam", "Divya Sri: site visit at the mandapam, accepted by the venue", async () => {
    const visit = await s.post(s.actor("divya"), `/v1/halls/${mandapam.id}/visits`, { date: istDate(2), from: "11:00", to: "11:30", message: "Want to see the dining hall and the guest rooms before the wedding." });
    await s.post(rk, `/v1/halls/desk/visits/${visit.id}/accept`, { note: "Ask for Ramakrishna garu at the office." });
    return true;
  });
  await s.step("blocks-halls", "Blocked dates: Grand Ballroom booked offline, mandapam morning under maintenance", async () => {
    await s.post(rk, "/v1/halls/desk/block", { hallId: banquets.halls["Grand Ballroom"]!, date: istDate(14), session: "full_day", note: "Booked offline: Reddy family wedding" });
    await s.post(rk, "/v1/halls/desk/block", { hallId: mandapam.halls["Main Mandapam"]!, date: istDate(30), session: "morning", note: "Maintenance: painting the mandapam" });
    return true;
  });

  s.say("Orders: gym memberships");
  const iron = more.gyms.ironparadise!;
  const shakti = more.gyms.shakti!;
  const sravanthi = s.actor("sravanthi");
  const raviGym = await s.step("order-ravi-ironparadise", "Ravi Teja: 3-month membership from today, checked in with his pass", async () => {
    const o = await gymJoin(s, "ravi", iron, "month_3", istDate(0));
    const pass = await s.get(s.actor("ravi"), `/v1/gym/orders/${o.id}/pass`);
    const scan = await s.post(sravanthi, `/v1/gym/desk/gyms/${iron}/checkins`, { code: pass.code });
    return { ...o, checkin: (scan.result as string | undefined) ?? null };
  });
  note("ravi", "Iron Paradise, 3 months from today", `active, checked in today (${raviGym.checkin ?? "?"})`, raviGym);
  note("lakshmi", `Iron Paradise, 1 month from ${istDate(5)}`, "upcoming", await s.step("order-lakshmi-ironparadise", "Lakshmi Prasanna: 1-month membership starting in 5 days", () => gymJoin(s, "lakshmi", iron, "month_1", istDate(5))));
  const gymCancel = await s.step("order-customer-ironparadise-cancelled", "Customer: 1-month membership cancelled before it started, refunded", async () => {
    const o = await gymJoin(s, "customer", iron, "month_1", istDate(7));
    const after = await s.post(s.actor("customer"), `/v1/gym/orders/${o.id}/cancel`, { reason: "Moving to Vijayawada for work." });
    return { ...o, refund: (after.refund?.amount as number | undefined) ?? null };
  });
  note("customer", `Iron Paradise, 1 month from ${istDate(7)}`, `cancelled before the start, refunded${gymCancel.refund ? ` ${rupees(gymCancel.refund)}` : ""}`, gymCancel);
  const dayPass = await s.step("order-saikiran-ironparadise", "Sai Kiran: day pass today, checked in at the desk", async () => {
    const o = await gymJoin(s, "saikiran", iron, "day_pass", istDate(0));
    await s.post(sravanthi, `/v1/gym/desk/orders/${o.id}/checkin`);
    return o;
  });
  note("saikiran", "Iron Paradise day pass, today", "used, checked in at the desk", dayPass);
  const frozen = await s.step("order-divya-shakti", "Divya Sri: 3-month membership from today, frozen for a week from tomorrow", async () => {
    const o = await gymJoin(s, "divya", shakti, "month_3", istDate(0));
    await s.post(s.actor("divya"), `/v1/gym/orders/${o.id}/freeze`, { from: istDate(1), days: 7 });
    return o;
  });
  note("divya", "Shakti, 3 months from today", `active, frozen ${istDate(1)} for 7 days`, frozen);
  const trial = await s.step("order-harika-shakti", "Harika: 2-day trial from today, checked in at the desk", async () => {
    const o = await gymJoin(s, "harika", shakti, "trial", istDate(0));
    await s.post(sravanthi, `/v1/gym/desk/orders/${o.id}/checkin`);
    return o;
  });
  note("harika", "Shakti 2-day trial, today", "trial used, checked in", trial);

  s.say("Orders: groceries");
  const ap = more.stores.annapurna!;
  const bl = more.stores.balaji!;
  const suresh = s.actor("suresh");
  const move = async (id: string, steps: string[]) => {
    for (const status of steps) await s.post(suresh, `/v1/grocery/desk/orders/${id}/move`, { status });
  };
  const apDone = await s.step("order-lakshmi-annapurna-delivered", "Lakshmi Prasanna: Annapurna order delivered by the store and reviewed", async () => {
    const o = await groceryOrder(s, "lakshmi", b.annapurna!, ap, [["Sona Masoori Rice (Aged)", 1, 1], ["Toned Milk", 1, 2], ["Tomatoes", 1, 1], ["Filter Coffee Powder (80:20)", 0, 1]], true);
    await move(o.id, ["accepted", "packed", "out_for_delivery", "delivered"]);
    await s.put(s.actor("lakshmi"), `/v1/grocery/orders/${o.id}/products/${ap[0]!.id}/review`, { rating: 5, text: "Aged rice as promised, cooks beautifully. Milk came cold." });
    return { id: o.id, orderNo: o.orderNo };
  });
  note("lakshmi", "Annapurna: rice 5 kg, milk, tomatoes, filter coffee", "delivered, reviewed 5★", apDone);
  note("ravi", "Annapurna: atta, oil, eggs, onions, bananas", "out for delivery", await s.step("order-ravi-annapurna", "Ravi Teja: Annapurna order out for delivery", async () => {
    const o = await groceryOrder(s, "ravi", b.annapurna!, ap, [["Chakki Fresh Whole Wheat Atta", 1, 1], ["Refined Sunflower Oil", 0, 2], ["Farm Fresh Eggs", 1, 1], ["Red Onions", 0, 1], ["Robusta Bananas", 1, 1]]);
    await move(o.id, ["accepted", "packed", "out_for_delivery"]);
    return { id: o.id, orderNo: o.orderNo };
  }));
  note("lakshmi", "Annapurna: curd, bread, banana chips, soap", "NEW (paid, waiting for the store)", await s.step("order-lakshmi-annapurna-new", "Lakshmi Prasanna: new Annapurna order waiting for the store", async () => {
    const o = await groceryOrder(s, "lakshmi", b.annapurna!, ap, [["Fresh Curd", 0, 2], ["Whole Wheat Bread", 0, 1], ["Kerala Banana Chips", 0, 1], ["Neem & Turmeric Bath Soap", 0, 1]]);
    return { id: o.id, orderNo: o.orderNo };
  }));
  const short = await s.step("order-customer-balaji-unavailable", "Customer: Balaji order packed with the chilli powder out of stock and refunded", async () => {
    const o = await groceryOrder(s, "customer", b.balaji!, bl, [["BPT Sona Masoori Rice (New Crop)", 0, 1], ["Moong Dal", 1, 1], ["Guntur Red Chilli Powder", 1, 1], ["Toned Milk", 0, 2]]);
    await move(o.id, ["accepted"]);
    await s.post(suresh, `/v1/grocery/desk/orders/${o.id}/unavailable`, { lineIds: [lineOf(o.lines, bl, "Guntur Red Chilli Powder")], note: "The 500 g chilli powder ran out this morning; refunded." });
    await move(o.id, ["packed"]);
    return { id: o.id, orderNo: o.orderNo };
  });
  note("customer", "Balaji: rice, moong dal, chilli powder, milk", "packed; chilli powder unavailable and refunded", short);
  const gone = await s.step("order-harika-balaji-cancelled", "Harika: Balaji order cancelled by her before packing", async () => {
    const o = await groceryOrder(s, "harika", b.balaji!, bl, [["Wheat Atta", 0, 1], ["Country Eggs (Natu Kodi)", 0, 1]]);
    await s.post(s.actor("harika"), `/v1/grocery/orders/${o.id}/cancel`, { reason: "Ordered from the wrong account." });
    return { id: o.id, orderNo: o.orderNo };
  });
  note("harika", "Balaji: wheat atta, country eggs", "cancelled by the customer, refunded", gone);
  const returned = await s.step("order-saikiran-balaji-returned", "Sai Kiran: Balaji order delivered, a leaking oil can returned and refunded", async () => {
    const o = await groceryOrder(s, "saikiran", b.balaji!, bl, [["Cold-Pressed Groundnut Oil", 0, 2], ["Chana Dal", 0, 1], ["Strong Tea Powder", 0, 1], ["Tomatoes", 0, 1]]);
    await move(o.id, ["accepted", "packed", "out_for_delivery", "delivered"]);
    await s.post(s.actor("saikiran"), `/v1/grocery/orders/${o.id}/return`, {
      reason: "damaged",
      note: "One of the oil cans was leaking from the cap.",
      lines: [{ lineId: lineOf(o.lines, bl, "Cold-Pressed Groundnut Oil"), quantity: 1 }],
    });
    await s.post(suresh, `/v1/grocery/desk/orders/${o.id}/return/decide`, { decision: "approve", note: "Sorry about that. Our boy will collect it this evening." });
    await s.post(suresh, `/v1/grocery/desk/orders/${o.id}/return/received`, { note: "Leaking can collected." });
    return { id: o.id, orderNo: o.orderNo };
  });
  note("saikiran", "Balaji: groundnut oil ×2, chana dal, tea, tomatoes", "delivered; 1 oil can returned (damaged), refunded", returned);

  s.say("Orders: salon, spa and clinic appointments");
  const glow = more.places.glow!;
  const serene = more.places.serene!;
  const sai = more.places.saiclinic!;
  const smile = more.places.smilecare!;
  const anitha = s.actor("anitha");
  // Services and staff by their place in PLACES.
  const [ramya, imran, keerthi] = glow.staff;
  const glowSpa = await s.step("order-lakshmi-glow", "Lakshmi Prasanna: keratin hair spa and threading at Glow tomorrow", async () => {
    const services = [glow.services[4]!, glow.services[7]!];
    const at = await timeAround(s, "salon", glow.id, services, 1, "11:00", keerthi);
    return apptBook(s, "lakshmi", "salon", glow.id, services, at, { staffId: keerthi, note: "Shoulder-length hair, please keep the length." });
  });
  note("lakshmi", `Glow: keratin spa + threading with Keerthi, ${glowSpa.startAt}`, "upcoming", glowSpa);
  const glowCut = await s.step("order-ravi-glow", "Ravi Teja: haircut and beard trim at Glow in 2 days", async () => {
    const services = [glow.services[0]!, glow.services[1]!];
    const at = await timeAround(s, "salon", glow.id, services, 2, "18:00", imran);
    return apptBook(s, "ravi", "salon", glow.id, services, at, { staffId: imran });
  });
  note("ravi", `Glow: haircut + beard trim with Imran, ${glowCut.startAt}`, "upcoming", glowCut);
  await s.step("block-glow", "Glow: Ramya's time blocked for a bridal trial in 2 days", async () => {
    await s.post(anitha, "/v1/salon/desk/time/block", { staffId: ramya, startAt: istAt(2, "14:00"), endAt: istAt(2, "16:00"), note: "Bridal trial at the client's home" });
    return true;
  });
  const shiro = await s.step("order-harika-serene", "Harika: Shirodhara at Serene in 3 days", async () => {
    const services = [serene.services[1]!];
    const at = await timeAround(s, "salon", serene.id, services, 3, "12:00");
    return apptBook(s, "harika", "salon", serene.id, services, at, {});
  });
  note("harika", `Serene: Shirodhara, ${shiro.startAt}`, "upcoming", shiro);
  const today = async (key: string, label: string, by: string, module: "salon" | "clinic", place: { id: string }, services: string[], vendor: string, extra: { patient?: object } = {}) => {
    const booking = await s.step(key, label, async () => {
      const soon = await freeTimes(s, module, place.id, services, 0);
      const later = soon.length ? soon : await freeTimes(s, module, place.id, services, 1, undefined, 6);
      if (!later[0]) throw new SeedError(`${label}: nothing free this week.`);
      return apptBook(s, by, module, place.id, services, later[0].startAt, extra);
    });
    arrivals.push({ key, label, module, vendor, booking });
    return booking;
  };
  await today("order-divya-serene", "Divya Sri: foot reflexology at Serene, the soonest free time", "divya", "salon", serene, [serene.services[3]!], "anitha");
  const spaCancel = await s.step("order-saikiran-serene-cancelled", "Sai Kiran: Abhyanga at Serene cancelled the same day, half refunded", async () => {
    const services = [serene.services[0]!];
    const times = await freeTimes(s, "salon", serene.id, services, 0, undefined, 2);
    const from = Date.now() + 3 * 3600_000;
    const to = Date.now() + 22 * 3600_000;
    const pick = times.find((t) => new Date(t.startAt).getTime() >= from && new Date(t.startAt).getTime() <= to) ?? times[0];
    if (!pick) throw new SeedError("Serene: nothing free in the next two days.");
    const o = await apptBook(s, "saikiran", "salon", serene.id, services, pick.startAt, {});
    const after = await s.post(s.actor("saikiran"), `/v1/salon/orders/${o.id}/cancel`, { reason: "Stuck at work, can't make it." });
    return { ...o, percent: (after.refund?.percent as number | undefined) ?? null };
  });
  note("saikiran", `Serene: Abhyanga, ${spaCancel.startAt}`, `cancelled, ${spaCancel.percent ?? "?"}% refunded`, spaCancel);

  const notSunday = (n: number) => (istParts(n).day === 0 ? n + 1 : n);
  const general = await s.step("order-harika-saiclinic", "Harika: general physician at Sai Family Clinic", async () => {
    const services = [sai.services[0]!];
    const at = await timeAround(s, "clinic", sai.id, services, notSunday(1), "10:00");
    return apptBook(s, "harika", "clinic", sai.id, services, at, { patient: { name: "Harika Nallamothu", age: 16, gender: "female", forSelf: true, reason: "Fever and body pains for two days." } });
  });
  note("harika", `Sai Family Clinic: general physician, ${general.startAt}`, "upcoming", general);
  const child = await s.step("order-customer-saiclinic", "Customer: child specialist at Sai Family Clinic for his son", async () => {
    const services = [sai.services[2]!];
    const at = await timeAround(s, "clinic", sai.id, services, notSunday(1), "17:30");
    return apptBook(s, "customer", "clinic", sai.id, services, at, { patient: { name: "Aarav", age: 6, gender: "male", forSelf: false, reason: "Cough and cold, and his booster dose is due." } });
  });
  note("customer", `Sai Family Clinic: child specialist for Aarav (6), ${child.startAt}`, "upcoming", child);
  await today("order-saikiran-saiclinic", "Sai Kiran: general physician at Sai Family Clinic, the soonest free time", "saikiran", "clinic", sai, [sai.services[0]!], "ramana", {
    patient: { name: "Sai Kiran Reddy", age: 27, gender: "male", forSelf: true, reason: "Follow-up for a sprained ankle." },
  });
  const dental = await s.step("order-divya-smilecare", "Divya Sri: dental check-up at Smile Care in 3 days", async () => {
    const services = [smile.services[0]!];
    const at = await timeAround(s, "clinic", smile.id, services, 3, "11:00");
    return apptBook(s, "divya", "clinic", smile.id, services, at, { patient: { name: "Divya Sri Kommineni", age: 24, gender: "female", forSelf: true, reason: "Sensitivity in a lower molar." } });
  });
  note("divya", `Smile Care: dental check-up, ${dental.startAt}`, "upcoming", dental);
  const skinCancel = await s.step("order-customer-smilecare-cancelled", "Customer: skin consultation at Smile Care cancelled, fully refunded", async () => {
    const services = [smile.services[2]!];
    const at = await timeAround(s, "clinic", smile.id, services, notSunday(2), "12:00");
    const o = await apptBook(s, "customer", "clinic", smile.id, services, at, { patient: { name: s.actor("customer").name, age: 34, gender: "male", forSelf: true, reason: "Hair fall." } });
    const after = await s.post(s.actor("customer"), `/v1/clinic/orders/${o.id}/cancel`, { reason: "Got an appointment closer to home." });
    return { ...o, percent: (after.refund?.percent as number | undefined) ?? null };
  });
  note("customer", `Smile Care: skin consultation, ${skinCancel.startAt}`, `cancelled, ${skinCancel.percent ?? "?"}% refunded`, skinCancel);

  s.say("Orders: Guntur Sports Arena");
  const [cricket1, cricket2, badmintonA, badmintonB] = more.courts.gunturarena!;
  const sunday = daysUntil(0, 1);
  note("saikiran", `Box Cricket Court 1, Sundays 7–9 am for 4 weeks from ${istDate(sunday)}`, "confirmed (repeat weekly)", await s.step("order-saikiran-gunturarena", "Sai Kiran: box cricket every Sunday morning for 4 weeks", () =>
    turfBookMany(s, "saikiran", cricket1!, sunday, ["07:00", "08:00"], { weeks: 4, addOns: [{ name: "Tennis balls & stumps", quantity: 1 }] }),
  ));
  note("harika", "Badminton Court A, tomorrow 6 pm, 2 rackets", "confirmed", await s.step("order-harika-gunturarena", "Harika: badminton tomorrow evening with rackets", () =>
    turfBookMany(s, "harika", badmintonA!, 1, ["18:00"], { addOns: [{ name: "Racket rental", quantity: 2 }] }),
  ));
  note("divya", "Badminton Court B, in 2 days 7 am", "confirmed", await s.step("order-divya-gunturarena", "Divya Sri: early morning badminton", () => turfBookMany(s, "divya", badmintonB!, 2, ["07:00"])));
  const turfCancel = await s.step("order-customer-gunturarena-cancelled", "Customer: box cricket booking cancelled, refunded", async () => {
    const o = await turfBookMany(s, "customer", cricket2!, 3, ["20:00"]);
    await s.post(s.actor("customer"), `/v1/turf/orders/${o.id}/cancel`, { reason: "Match called off." });
    return o;
  });
  note("customer", "Box Cricket Court 2, in 3 days 8 pm", "cancelled, refunded", turfCancel);
  return { notes, arrivals };
}

/** Marks the same-day appointments arrived, from 30 minutes before each starts; waits up to 16 minutes for that. */
async function markArrivals(s: Seeder, arrivals: Awaited<ReturnType<typeof seedMoreOrders>>["arrivals"]): Promise<OrderNote[]> {
  const notes: OrderNote[] = [];
  const who: Record<string, string> = { "order-divya-serene": "divya", "order-saikiran-saiclinic": "saikiran" };
  const what: Record<string, string> = { "order-divya-serene": "Serene: foot reflexology", "order-saikiran-saiclinic": "Sai Family Clinic: general physician" };
  for (const a of arrivals) {
    const state = await s.step(`arrival-${a.key}`, `${a.label}: arrival marked if it's time`, async () => {
      const from = new Date(a.booking.startAt).getTime() - 30 * 60_000;
      const wait = from - Date.now();
      if (wait > 16 * 60_000) return `upcoming (${a.booking.startAt}); not marked arrived, too far ahead`;
      if (wait > 0) {
        s.say(`  waiting ${Math.ceil(wait / 60_000)} min until arrivals open for #${a.booking.orderNo}`);
        await sleep(wait + 5_000);
      }
      await s.post(s.actor(a.vendor), `/v1/${a.module}/desk/orders/${a.booking.id}/arrival`, { status: "arrived" });
      return `arrived (completed), ${a.booking.startAt}`;
    });
    notes.push({ who: who[a.key] ?? "?", what: what[a.key] ?? a.label, state, orderNo: a.booking.orderNo });
  }
  return notes;
}

// Working out what the run made, for the counts and --remove.

const SKIP = new Set(["demo_seed"]);

/**
 * Every document made since the run started that refers to something the run made, found again and again until nothing new
 * turns up. Documents older than the run are never claimed, and existing accounts only through what the run made for them.
 */
async function claim(s: Seeder): Promise<Record<string, string[]>> {
  const since = s.doc.startedAt;
  const known = new Set<string>([...s.doc.ids, ...Object.values(s.doc.demoUsers), ...s.doc.sessions]);
  const demoUsers = new Set(Object.values(s.doc.demoUsers));
  const demoPhones = new Set(PEOPLE.map((p) => `+91${p.phone}`));
  const names = (await s.db.db.listCollections({}, { nameOnly: true }).toArray()).map((c) => c.name).filter((n) => !SKIP.has(n) && !n.startsWith("system."));
  const pool: { coll: string; id: string; self: string | null; refs: string[]; claimed: boolean }[] = [];
  for (const coll of names) {
    const docs = await s.db.db
      .collection(coll)
      .find({ $or: [{ _id: { $gte: s.floor } }, { _id: { $not: { $type: "objectId" } }, createdAt: { $gte: since } }] } as Document)
      .toArray();
    for (const doc of docs) {
      const self = doc._id instanceof ObjectId ? doc._id.toHexString() : null;
      const text = JSON.stringify(doc);
      const refs = [...new Set(text.match(HEX) ?? [])].filter((h) => h !== self);
      let claimed = false;
      if (coll === "users") claimed = !!self && demoUsers.has(self);
      else if (coll === "audit_logs") claimed = doc.ip === SEEDER_IP;
      else if (coll === "otps") claimed = demoPhones.has(String(doc.target));
      pool.push({ coll, id: self ?? String(doc._id), self, refs, claimed: claimed || (!!self && known.has(self)) });
    }
  }
  for (const p of pool) if (p.claimed && p.self) known.add(p.self);
  for (let changed = true; changed; ) {
    changed = false;
    for (const p of pool) {
      if (p.claimed || p.coll === "users") continue;
      if (p.refs.some((r) => known.has(r))) {
        p.claimed = true;
        changed = true;
        if (p.self) known.add(p.self);
      }
    }
  }
  const out: Record<string, string[]> = {};
  for (const p of pool) if (p.claimed) (out[p.coll] ??= []).push(p.id);
  return out;
}

function printCounts(say: Say, claimed: Record<string, string[]>): void {
  const rows = Object.entries(claimed)
    .map(([coll, ids]) => [coll, ids.length] as const)
    .sort((a, b) => a[0].localeCompare(b[0]));
  say(`Made by the demo, by collection (${rows.reduce((n, [, c]) => n + c, 0)} documents):`);
  for (const [coll, n] of rows) say(`  ${coll.padEnd(24)} ${n}`);
}

/** Public reads, as a visitor would see Discover. */
async function verify(s: Seeder): Promise<void> {
  s.say("Checking Discover through the public API:");
  const checks: [string, string, string[]][] = [
    ["Events, Vijayawada", "/v1/events/?city=Vijayawada&limit=50", ["Telugu Melodies Live", "Stand-up Comedy Night"]],
    ["Coaching, Gudivada", "/v1/coaching/?city=Gudivada&limit=50", ["Class 10 Maths Tuition"]],
    ["Coaching, online", "/v1/coaching/?online=true&limit=50", ["Spoken English for Beginners"]],
    ["Turf, Gudivada", "/v1/turf/?city=Gudivada&limit=50", ["Smash Badminton Arena"]],
    ["Turf, Hyderabad", "/v1/turf/?city=Hyderabad&limit=50", ["Sports Hub Kondapur"]],
    ["Stays, Hyderabad", "/v1/stays/?city=Hyderabad&limit=50", ["Sri Sai Ladies PG", "Ameerpet Boys Hostel"]],
    ["Shops, Gudivada", "/v1/shop/?city=Gudivada&limit=50", ["Fresh Mart"]],
    ["Print shops, Vijayawada (signed in)", "/v1/pod/shops?city=Vijayawada&limit=50", ["Vijaya Prints"]],
    ["Function halls, Hyderabad", "/v1/halls/?city=Hyderabad&limit=50", ["Sri Venkateswara Banquets"]],
    ["Function halls, Vijayawada", "/v1/halls/?city=Vijayawada&limit=50", ["Kanaka Durga Kalyana Mandapam"]],
    ["Gyms, Hyderabad", "/v1/gym/?city=Hyderabad&limit=50", ["Iron Paradise Fitness"]],
    ["Gyms, Vijayawada", "/v1/gym/?city=Vijayawada&limit=50", ["Shakti Women's Yoga & Fitness"]],
    ["Groceries, Hyderabad", "/v1/grocery/?city=Hyderabad&limit=50", ["Annapurna Supermarket"]],
    ["Groceries, Gudivada", "/v1/grocery/?city=Gudivada&limit=50", ["Sri Balaji Kirana"]],
    ["Salons, Hyderabad", "/v1/salon/?city=Hyderabad&limit=50", ["Glow Unisex Salon"]],
    ["Spas, Vijayawada", "/v1/salon/?city=Vijayawada&limit=50", ["Serene Ayurvedic Spa"]],
    ["Clinics, Gudivada", "/v1/clinic/?city=Gudivada&limit=50", ["Sai Family Clinic"]],
    ["Clinics, Vijayawada", "/v1/clinic/?city=Vijayawada&limit=50", ["Smile Care Dental & Skin Clinic"]],
    ["Turf, Guntur", "/v1/turf/?city=Guntur&limit=50", ["Guntur Sports Arena"]],
  ];
  const divya = PEOPLE.find((p) => p.key === "divya")!;
  const viewer = await s.mint("verify", new ObjectId(s.doc.demoUsers.divya), divya.name, `+91${divya.phone}`);
  for (const [label, url, want] of checks) {
    try {
      const text = JSON.stringify(await s.get(label.includes("signed in") ? viewer : null, url));
      const missing = want.filter((w) => !text.includes(w));
      s.say(`  ${missing.length ? "✗" : "✓"} ${label}: ${missing.length ? `missing ${missing.join(", ")}` : `shows ${want.join(", ")}`}`);
    } catch (err) {
      s.say(`  ✗ ${label}: ${(err as Error).message}`);
    }
  }
}

// Modes.

async function preflight(s: Seeder): Promise<string[]> {
  const notes: string[] = [];
  for (const [key, spec] of Object.entries(EXISTING)) {
    const user = await s.db.users.findOne({ phone: spec.phone });
    if (!user) throw new SeedError(`The ${spec.label} account ${maskPhone(spec.phone)} is not in ${DEMO_DB}.`);
    const roles = Object.entries(user.roles ?? {}).filter(([, on]) => on).map(([r]) => r).join(", ") || "none";
    notes.push(`${spec.label} ${maskPhone(spec.phone)}: found (${user.name ?? "no name"}; roles ${roles})`);
    if (key === "admin" && (!user.roles?.admin || user.username !== EXISTING.admin.username)) throw new SeedError("The admin account is not @ruxstar.admin with the admin role.");
    if (key === "owner" && !user.roles?.vendor) throw new SeedError("The vendor account has no vendor role.");
    if (key === "rider" && (!user.roles?.delivery || user.kyc?.delivery !== "approved")) throw new SeedError("Venkateswarlu's delivery verification is not approved.");
    if (key === "rider") {
      const busy = await s.db.deliveryJobs.findOne({ riderId: user._id, busy: true });
      if (busy) notes.push(`  Venkateswarlu has delivery #${busy.orderNo} in hand, so he can't take new jobs until it is finished; the demo rider makes the completed deliveries`);
    }
  }
  const taken = await s.db.users.find({ phone: { $in: PEOPLE.map((p) => `+91${p.phone}`) } }).toArray();
  const ours = new Set(Object.values(s.doc?.demoUsers ?? {}));
  const strangers = taken.filter((u) => !ours.has(u._id.toHexString()));
  if (strangers.length) throw new SeedError(`Refusing: ${plural(strangers.length, "demo number")} already belong to accounts: ${strangers.map((u) => maskPhone(u.phone)).join(", ")}.`);
  const modules = await s.db.moduleSettings.find({}).toArray();
  for (const m of ["pod", "events", "coaching", "stays", "turf", "shop", "delivery", "salon", "clinic"]) {
    const doc = modules.find((d) => d.module === m) as Record<string, unknown> | undefined;
    if (!doc) throw new SeedError(`Module ${m} has no settings.`);
    if (!doc.live) throw new SeedError(`Module ${m} is not live.`);
    if (m !== "delivery" && !doc.signupsOpen) throw new SeedError(`Module ${m} is not taking new businesses (signups closed).`);
    if (doc.gstinRequired) throw new SeedError(`Module ${m} needs a GSTIN to publish; the demo businesses have none.`);
  }
  const shop = modules.find((d) => d.module === "shop");
  notes.push(`shop module: partner delivery ${shop?.deliveryEnabled ? "already on" : "off; the run switches it on in the console (--remove switches it back)"}`);
  for (const m of SWITCHED_ON) {
    const doc = modules.find((d) => d.module === m) as Record<string, unknown> | undefined;
    if (doc?.gstinRequired) throw new SeedError(`Module ${m} needs a GSTIN to publish; the demo businesses have none.`);
    const off = (["live", "signupsOpen"] as const).filter((f) => !doc?.[f]);
    notes.push(`${m} module: ${off.length ? `${off.join(" and ")} off; the run switches ${off.length > 1 ? "them" : "it"} on (--remove switches back)` : "live and taking signups"}`);
  }
  return notes;
}

function printPlan(say: Say): void {
  say("Plan:");
  say("  Vendor +91••••2365: Smash Badminton gets a ground with 3 courts; new Krishna Events (music night, comedy show), Bright Minds Academy");
  say("    (maths tuition in person, spoken English online), Sri Sai Ladies PG (3 rooms), Fresh Mart (8 products, home delivery);");
  say("    2 posts per business; sandbox payout account; orders on every business, some NEW, some completed.");
  say("  Customer +91••••5856: follows, likes, comments; print order printing; Vijaya Prints order delivered and reviewed;");
  say("    2 music tickets; maths enrolment; badminton tomorrow 7 pm; Fresh Mart order delivered and reviewed; one packed and offered.");
  say("  Rider +91••••4997: sandbox payout account; online in Gudivada with the Fresh Mart offer waiting.");
  say("  New logins +91 90000 00101 to 00115: 3 verified vendors (Vijaya Prints, Hyderabad Sports Hub, Ameerpet Boys Hostel),");
  say("    5 customers, 1 rider in Vijayawada (delivery verified), each with a profile photo; payout accounts for vendors and riders.");
  say("  6 more verified vendors (00110 to 00115), each with sandbox payouts:");
  say("    Function halls: Sri Venkateswara Banquets (Hyderabad, 2 halls), Kanaka Durga Kalyana Mandapam (Vijayawada); sessions, catering, add-ons.");
  say("    Gyms: Iron Paradise Fitness (Hyderabad), Shakti Women's Yoga & Fitness (Vijayawada, women only); 1 to 12-month plans, day pass, trial.");
  say("    Groceries: Annapurna Supermarket (Hyderabad), Sri Balaji Kirana (Gudivada); 14 and 13 products with packs, slots and stock.");
  say("    Salon & spa: Glow Unisex Salon (Hyderabad), Serene Ayurvedic Spa (Vijayawada); clinics: Sai Family Clinic (Gudivada), Smile Care (Vijayawada).");
  say("    Turf: Guntur Sports Arena with 2 box cricket and 2 badminton courts.");
  say("    Bookings, memberships, orders and appointments by the customer and demo customers in upcoming, paid, cancelled and returned states.");
  say("  Skipped: the customer's PG reservation (stays needs his identity verification, which is unfinished); demo customers reserve instead.");
}

async function apply(s: Seeder, resume: boolean): Promise<void> {
  await s.start(resume);
  const password = s.readPassword();
  if (Object.keys(s.doc.demoUsers).length && !password) throw new SeedError("The demo accounts exist but .temp/demo-accounts.txt with their password is gone. Run --remove --apply and start again.");
  s.password = password ?? `Rux${randomInt(100, 999)}${randomBytes(6).toString("base64url").replace(/[-_]/g, "x")}demo`;
  s.writeAccounts();
  s.images = await loadImages(s.say);
  await s.build();
  try {
    await s.existing();
    await s.moduleSwitch("shop", "deliveryEnabled", true);
    for (const module of SWITCHED_ON) {
      await s.moduleSwitch(module, "live", true);
      await s.moduleSwitch(module, "signupsOpen", true);
    }
    s.say("Demo accounts");
    await s.demoAccounts();
    s.say("Verification");
    for (const [i, person] of PEOPLE.entries()) if (person.kyc) await s.baseKyc(person, i);
    await s.riderKyc(PEOPLE.find((p) => p.role === "rider")!);
    s.say("Payout accounts");
    for (const key of ["owner", ...PEOPLE.filter((p) => p.role === "vendor").map((p) => p.key)]) await s.payoutAccount(s.actor(key), "vendor");
    for (const key of ["rider", "naveen"]) await s.payoutAccount(s.actor(key), "rider");
    const made = await seedBusinesses(s);
    await seedSocial(s, made);
    const orders = await seedOrders(s, made);
    await s.step("made", "Recorded what was made", async () => made);
    const more = await seedMoreBusinesses(s);
    const moreOrders = await seedMoreOrders(s, more);
    orders.push(...moreOrders.notes, ...(await markArrivals(s, moreOrders.arrivals)));
    await s.step("made-more", "Recorded the halls, gyms, groceries, salons, clinics and Guntur ground", async () => more);
    await finish(s);
    printOrders(s.say, orders);
    await verify(s);
  } finally {
    await revokeSessions(s);
    await s.close();
  }
}

async function finish(s: Seeder): Promise<void> {
  await revokeSessions(s);
  const claimed = await claim(s);
  await s.remember({ claimed, status: "done", finishedAt: new Date() });
  printCounts(s.say, claimed);
}

/** Ends the seeder's own sessions and the ones signup opened for the demo accounts, so their logins start fresh. */
async function revokeSessions(s: Seeder): Promise<void> {
  const now = new Date();
  const ids = s.doc.sessions.map((id) => new ObjectId(id));
  const demo = Object.values(s.doc.demoUsers).map((id) => new ObjectId(id));
  await s.db.sessions.updateMany({ $or: [{ _id: { $in: ids } }, { userId: { $in: demo } }], revokedAt: null }, { $set: { revokedAt: now, updatedAt: now } });
}

function printOrders(say: Say, notes: OrderNote[]): void {
  const names: Record<string, string> = { customer: "Customer (+91••••5856)", ...Object.fromEntries(PEOPLE.map((p) => [p.key, p.name])) };
  say("Orders:");
  for (const n of notes) say(`  #${n.orderNo}  ${names[n.who] ?? n.who}: ${n.what}: ${n.state}`);
}

/** Before a demo: the orders waiting for acceptance replaced with fresh ones (6 hours to accept), and the delivery offer re-sent. */
async function refresh(s: Seeder): Promise<void> {
  await s.attach();
  if (s.doc.status !== "done") throw new SeedError("The demo run is not finished; run --apply --resume first.");
  const made = s.doc.steps.made as Made | undefined;
  if (!made) throw new SeedError("The run has no record of what it made.");
  s.password = s.readPassword() ?? "";
  await s.build();
  try {
    await s.existing();
    for (const person of PEOPLE) await s.mint(person.key, new ObjectId(s.doc.demoUsers[person.key]!), person.name, `+91${person.phone}`);
    const round = s.doc.refreshes + 1;
    const tag = s.doc.refreshes ? `-r${s.doc.refreshes}` : "";
    for (const key of ["collegeprint", "vijayaprints", "freshmart"]) {
      const last = s.doc.steps[`new-${key}${tag}`] as { id: string; kind: string; vendor: string } | undefined;
      if (!last) continue;
      const vendor = s.actor(last.vendor);
      if (last.kind === "pod") {
        const order = await s.get(vendor, `/v1/vendor/orders/${last.id}`);
        if (order.status === "placed") await s.post(vendor, `/v1/vendor/orders/${last.id}/status`, { status: "rejected", reason: "Replaced with a fresh demo order." });
      } else {
        const order = await s.get(vendor, `/v1/shop/desk/orders/${last.id}`);
        if (order.status === "paid") await s.post(vendor, `/v1/shop/desk/orders/${last.id}/cancel`, { reason: "Replaced with a fresh demo order." });
      }
    }
    const fresh = await placeNewOrders(s, made, round);
    await s.remember({ refreshes: round });
    const ready = s.doc.steps["order-customer-freshmart-ready"] as { id: string; orderNo: number };
    await riderOnline(s);
    const desk = await s.get(s.actor("owner"), `/v1/shop/desk/orders/${ready.id}`);
    const status = desk.delivery?.status as string | undefined;
    const until = desk.delivery?.offerUntil ? new Date(desk.delivery.offerUntil) : null;
    let offer = `Fresh Mart order #${ready.orderNo}: `;
    if (desk.status !== "packed") offer += `left as it is (${desk.status})`;
    else if (status === "offered" && until && until.getTime() > Date.now() + 5 * 60_000) offer += `still offered until ${until.toISOString()}`;
    else {
      if (status === "offered") await s.call(s.actor("owner"), "DELETE", `/v1/shop/desk/orders/${ready.id}/delivery`);
      const answer = await offerToPartners(s, ready.id);
      offer += `offered again to partners in Gudivada until ${answer?.delivery?.offerUntil ?? "?"}`;
    }
    await revokeSessions(s);
    const claimed = await claim(s);
    await s.remember({ claimed });
    printOrders(s.say, fresh);
    s.say(offer);
    s.say("Venkateswarlu is online in Gudivada. If he still has his College Print delivery in hand, he must finish it before accepting.");
    await verify(s);
  } finally {
    await revokeSessions(s);
    await s.close();
  }
}

const MEDIA_PREFIXES = [
  "post-media/",
  "business-media/",
  "turf-media/",
  "stays-media/",
  "shop-media/",
  "events-media/",
  "coaching-media/",
  "halls-media/",
  "gym-media/",
  "salon-media/",
  "clinic-media/",
];

/** Deletes what the run made and puts back what it changed. Without --apply, only lists it. */
async function remove(s: Seeder, write: boolean): Promise<void> {
  await s.attach();
  const claimed = await claim(s);
  printCounts(s.say, claimed);
  const docs = new Map<string, Document[]>();
  for (const [coll, ids] of Object.entries(claimed)) {
    const keys = ids.map((id) => (ObjectId.isValid(id) && id.length === 24 ? new ObjectId(id) : id));
    docs.set(coll, await s.db.db.collection(coll).find({ _id: { $in: keys } } as Document).toArray());
  }
  const keys = new Map<string, StoreKind | null>(s.doc.keys.map((k) => [k.key, k.store]));
  const walk = (value: unknown): void => {
    if (Array.isArray(value)) value.forEach(walk);
    else if (value && typeof value === "object" && !(value instanceof ObjectId) && !(value instanceof Date)) {
      for (const [k, v] of Object.entries(value)) {
        if (k === "key" && typeof v === "string" && v.includes("/") && !keys.has(v)) keys.set(v, null);
        else walk(v);
      }
    }
  };
  for (const list of docs.values()) list.forEach(walk);
  s.say(`Bucket objects: ${keys.size}`);
  s.say(`Put back: ${s.doc.before.modules.map((m) => `${m.module}.${m.field} = ${String(m.value)}`).join(", ") || "no module settings"}${s.doc.before.riderState ? "; Venkateswarlu's online state" : ""}`);
  if (!write) return s.say("Dry run: nothing deleted. Add --apply to delete it.");

  s.password = "";
  await s.build();
  try {
    const admin = await s.db.users.findOne({ phone: EXISTING.admin.phone });
    if (!admin) throw new SeedError("The admin account is gone.");
    const adminActor = await s.mint("admin", admin._id, admin.name ?? "Ruxstar admin", EXISTING.admin.phone);
    for (const m of s.doc.before.modules) await s.call(adminActor, "PATCH", `/v1/ruxstar/modules/${m.module}`, { [m.field]: m.value });

    // Counts kept on people who stay: posts, likes, comments and follows on the existing accounts.
    const gone = (coll: string) => docs.get(coll) ?? [];
    const goneIds = (coll: string) => new Set(gone(coll).map((d) => String(d._id)));
    const demo = new Set(Object.values(s.doc.demoUsers));
    const postsGone = goneIds("posts");
    const inc = new Map<string, Record<string, number>>();
    const bump = (userId: unknown, field: string, by: number) => {
      const id = String(userId);
      if (demo.has(id)) return;
      const row = inc.get(id) ?? {};
      row[field] = (row[field] ?? 0) + by;
      inc.set(id, row);
    };
    for (const post of gone("posts")) {
      bump(post.authorId, "social.posts", -1);
      bump(post.authorId, "social.engagements", -((post.counts?.likes ?? 0) + (post.counts?.comments ?? 0)));
    }
    const survivingPost = async (postId: unknown) => (postsGone.has(String(postId)) ? null : s.db.posts.findOne({ _id: postId as ObjectId }));
    for (const r of gone("post_reactions")) {
      if (r.kind !== "like") continue;
      const post = await survivingPost(r.postId);
      if (post) {
        await s.db.posts.updateOne({ _id: post._id }, { $inc: { "counts.likes": -1 } });
        bump(post.authorId, "social.engagements", -1);
      }
    }
    for (const c of gone("post_comments")) {
      const post = await survivingPost(c.postId);
      if (post && c.status === "live") {
        await s.db.posts.updateOne({ _id: post._id }, { $inc: { "counts.comments": -1 } });
        bump(post.authorId, "social.engagements", -1);
      }
    }
    for (const f of gone("follows")) {
      bump(f.followerId, "social.following", -1);
      bump(f.followeeId, "social.followers", -1);
    }

    for (const [coll, list] of docs) {
      if (!list.length) continue;
      const res = await s.db.db.collection(coll).deleteMany({ _id: { $in: list.map((d) => d._id) } } as Document);
      s.say(`  deleted ${String(res.deletedCount).padStart(4)} from ${coll}`);
    }
    for (const [id, set] of inc) await s.db.users.updateOne({ _id: new ObjectId(id) }, { $inc: set });
    const shops = new Set(gone("pod_reviews").map((r) => String(r.shopId)));
    const businessesGone = goneIds("businesses");
    for (const shopId of shops) if (!businessesGone.has(shopId)) await refreshRating(s.db, new ObjectId(shopId));

    const before = s.doc.before.riderState;
    const rider = await s.db.users.findOne({ phone: EXISTING.rider.phone });
    if (before && rider) await s.db.riderStates.updateOne({ _id: rider._id }, { $set: { online: before.online, city: before.city, point: before.point, updatedAt: new Date() } });

    let removed = 0;
    for (const [key, store] of keys) {
      const stores: StoreKind[] = store ? [store] : key.startsWith("avatars/") || key.startsWith("profile") ? ["photos"] : MEDIA_PREFIXES.some((p) => key.startsWith(p)) ? ["media"] : ["printFiles"];
      for (const kind of stores) await s.app[kind].remove(key);
      removed++;
    }
    s.say(`  removed ${removed} bucket objects`);
    await s.db.db.collection("demo_seed").deleteMany({});
    s.say("Demo removed. .temp/demo-accounts.txt and .temp/demo-images are left on disk.");
  } finally {
    await s.close();
  }
}

/** Everything that must never be printed. */
function secretsOf(env: NodeJS.ProcessEnv, extra: string[]): string[] {
  const uri = env.MONGODB_URI?.trim();
  const secrets = [uri, env.PAYOUT_ENCRYPTION_KEY, env.JWT_SECRET, ...extra];
  try {
    if (uri) secrets.push(decodeURIComponent(new URL(uri).password), new URL(uri).password);
  } catch {
    // Seed lists with several hosts are not URLs; the whole URI is still hidden.
  }
  return secrets.filter((s): s is string => Boolean(s && s.length >= 4));
}

async function main(env: NodeJS.ProcessEnv): Promise<void> {
  const { values } = parseArgs({
    options: {
      apply: { type: "boolean", default: false },
      resume: { type: "boolean", default: false },
      refresh: { type: "boolean", default: false },
      remove: { type: "boolean", default: false },
    },
    strict: true,
  });
  const config = loadConfig(env);
  if (config.mongo?.db !== DEMO_DB) throw new SeedError(`Refusing: this seeds ${DEMO_DB} only, and MONGODB_DB is ${config.mongo?.db ?? "not set"}.`);
  if (!config.jwtSecret) throw new SeedError("Set JWT_SECRET; the seeder signs in through the app's own sessions.");
  const db = createDatabase(config.mongo.uri, config.mongo.db);
  let password = "";
  const say: Say = (line) => {
    let text = line;
    for (const secret of secretsOf(env, password ? [password] : [])) text = text.split(secret).join("•••");
    console.log(text);
  };
  await db.client.connect();
  db.ready = true;
  const s = new Seeder(config, db, (line) => {
    password = s.password;
    say(line);
  });
  try {
    if (values.remove) return await remove(s, values.apply);
    if (values.refresh) {
      if (!values.apply) {
        await s.attach();
        return say("Dry run: --refresh --apply replaces the 3 orders waiting for acceptance and re-offers the packed Fresh Mart order.");
      }
      return await refresh(s);
    }
    const run = await s.load();
    if (run) s.doc = run;
    say(`Database ${DEMO_DB}: ${run ? `a demo run is already recorded (${run.status}, started ${run.startedAt.toISOString()})` : "no demo run recorded yet"}`);
    for (const line of await preflight(s)) say(`  ${line}`);
    printPlan(say);
    if (!values.apply) {
      await loadImages(say);
      return say("Dry run: nothing written. Add --apply to write it.");
    }
    await apply(s, values.resume);
  } finally {
    await db.close();
  }
}

// Windows paths can reach here in either case.
if (process.argv[1] && fileURLToPath(import.meta.url).toLowerCase() === resolve(process.argv[1]).toLowerCase()) {
  try {
    await main(process.env);
  } catch (err) {
    const known = err instanceof SeedError || err instanceof ConfigError;
    let message = known
      ? (err as Error).message
      : `Failed: ${err instanceof Error ? err.message : String(err)}\nSteps after the last ✓ above are unfinished. Fix the problem, then run again with --apply --resume.`;
    for (const secret of secretsOf(process.env, [])) message = message.split(secret).join("•••");
    console.error(message);
    process.exitCode = 1;
  }
}
