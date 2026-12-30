import { randomUUID } from "node:crypto";
import { ObjectId } from "mongodb";
import { PDFDocument } from "pdf-lib";
import sharp from "sharp";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { stamp } from "../src/platform/db.js";
import { forgetModuleState } from "../src/platform/module-switch.js";
import { signIn, startStack, web, type Stack } from "./helpers.js";

type User = Awaited<ReturnType<typeof signIn>>;
const ADDRESS = { name: "Ravi Kumar", phone: "9876501234", line: "Flat 302, Green Towers, Madhapur", city: "Hyderabad", pincode: "500081" };
const BW = 200;
const COLOUR = 1_000;

/** SCRUM-232, and the mixed colour asked for on SCRUM-87. */
describe("print page design", () => {
  let stack: Stack;
  let owner: User;
  let customer: User;
  let shopId: string;
  let photo: Buffer;

  beforeAll(async () => {
    stack = await startStack();
    photo = await sharp({ create: { width: 800, height: 600, channels: 3, background: "#8a6a40" } }).jpeg().toBuffer();
  });
  afterAll(() => stack?.stop());
  beforeEach(async () => {
    await Promise.all([stack.db.businesses.deleteMany({}), stack.db.podOrders.deleteMany({}), stack.db.printFiles.deleteMany({}), stack.db.ledgerEntries.deleteMany({}), stack.db.invoices.deleteMany({})]);
    await stack.db.moduleSettings.updateOne({ module: "pod" }, { $set: { live: true, signupsOpen: true, commissionBps: 1000, platformFee: 500 } });
    forgetModuleState();
    owner = await signIn(stack, { vendor: true });
    await stack.db.users.updateOne({ _id: owner.userId }, { $set: { name: "Asha Rao", "kyc.base": "approved" } });
    await stack.db.kycCases.insertOne({
      _id: new ObjectId(),
      userId: owner.userId,
      track: "base",
      status: "approved",
      rejections: 0,
      steps: { aadhaar: { status: "verified", verificationId: "v", referenceId: null, name: "Asha Rao", last4: "1234", reason: null, tries: 1, at: new Date() } },
      submittedAt: new Date(),
      review: null,
      ...stamp(),
    });
    shopId = await shop({ bw: BW, color: COLOUR });
    customer = await signIn(stack);
  });

  const call = (method: "GET" | "POST" | "PATCH", url: string, token: string, payload?: object) =>
    stack.app.inject({ method, url: `/v1${url}`, headers: web(token, method === "GET" ? {} : { "idempotency-key": randomUUID() }), ...(payload ? { payload } : {}) });

  async function shop(rates: { bw?: number; color?: number }) {
    const created = await call("POST", "/vendor/businesses", owner.token, {
      module: "pod",
      type: "print_shop",
      name: "Rao Prints",
      phone: "9876543210",
      location: { state: "Telangana", city: "Hyderabad", doorNo: "4-1", street: "Main Road", area: "Madhapur", pincode: "500081" },
    });
    const id = created.json().data.id as string;
    await stack.app.inject({ method: "POST", url: `/v1/vendor/businesses/${id}/photos`, headers: web(owner.token, { "content-type": "image/jpeg" }), payload: photo });
    expect((await call("PATCH", `/vendor/businesses/${id}/pod`, owner.token, { products: ["documents"], cities: ["Hyderabad"], prices: [{ product: "documents", ...rates }] })).statusCode).toBe(200);
    expect((await call("POST", `/vendor/businesses/${id}/publish`, owner.token)).statusCode).toBe(200);
    return id;
  }

  /** Each page is 1 point wider than the last, so the order of pages can be read back. */
  async function pdf(pages: number) {
    const doc = await PDFDocument.create();
    for (let i = 1; i <= pages; i++) doc.addPage([300 + i, 400]);
    return Buffer.from(await doc.save());
  }
  const upload = async (data: Buffer, type = "application/pdf", name = "Project.pdf") =>
    (await stack.app.inject({ method: "POST", url: "/v1/pod/files", headers: web(customer.token, { "content-type": type, "x-file-name": name }), payload: data })).json().data as { id: string };

  async function designer(fileId: string) {
    const link = (await call("POST", `/pod/files/${fileId}/design-link`, customer.token)).json().data as { exp: number; t: string; url: string };
    const url = `/v1/pod/designs/${fileId}?exp=${link.exp}&t=${link.t}`;
    return {
      link,
      get: () => stack.app.inject({ method: "GET", url, headers: { "x-client": "web" } }),
      save: (payload: object) => stack.app.inject({ method: "PUT", url, headers: { "x-client": "web" }, payload }),
    };
  }
  const open = async (url: string) => {
    const at = new URL(url);
    const res = await stack.app.inject({ method: "GET", url: at.pathname + at.search });
    expect(res.statusCode).toBe(200);
    return (await PDFDocument.load(res.rawPayload)).getPages().map((p) => Math.round(p.getWidth()));
  };
  const book = (extra: object = {}) => ({
    cover: { source: "page", page: 1, colour: "color" },
    keepCoverPage: true,
    first: { use: "pdf", colour: "bw" },
    binding: "Soft cover",
    doubleSided: false,
    ...extra,
  });
  const choice = (fileIds: string[], extra: object = {}) => ({ shopId, product: "documents", options: { paperSize: "A4", binding: "Soft cover" }, colour: "bw", quantity: 1, fileIds, ...extra });
  const quote = async (body: object) => (await call("POST", "/pod/quote", customer.token, body)).json();
  const ids = (res: { json(): { data: { design: { files: { id: string }[] } } } }) => res.json().data.design.files.map((f) => f.id);

  it("prices colour and black and white pages apart, and prints the ticket's 6-page book as confirmed", async () => {
    const file = await upload(await pdf(6));
    const d = await designer(file.id);
    expect(d.link.url).toContain(`/print-design/${file.id}?`);
    const first = await d.save({ mode: "smart", colourPages: "2,3,5", book: book() });
    expect(first.statusCode).toBe(200);
    expect(first.json().data.design.files).toMatchObject([{ pages: 6, colourPages: "2-3, 5" }, { cover: { colour: "color", spine: null, first: "pdf" } }]);
    const before = ids(first);
    expect((await quote(choice(before))).data).toMatchObject({
      pages: 6,
      units: 6,
      items: 3 * BW + 3 * COLOUR + COLOUR,
      parts: [{ what: "bw", units: 3, unitPrice: BW }, { what: "color", units: 3, unitPrice: COLOUR }, { what: "cover", units: 1, unitPrice: COLOUR }],
    });

    // Page 5 to black and white: the first proof can't be ordered any more.
    const second = await d.save({ mode: "smart", colourPages: "2,3", book: book() });
    expect((await quote(choice(before))).error.message).toBe("This file is gone. Upload it again.");
    const files = ids(second);
    expect((await quote(choice(files, { quantity: 2 }))).data).toMatchObject({ units: 12, items: 2 * (4 * BW + 2 * COLOUR + COLOUR) });
    expect((await d.get()).json().data.design).toMatchObject({ mode: "smart", colourPages: "2-3", book: { binding: "Soft cover" } });

    const placed = await call("POST", "/pod/orders", customer.token, { ...choice(files), address: ADDRESS, returnTo: "https://ruxstar.com/orders" });
    expect(placed.statusCode).toBe(201);
    const { order, checkoutUrl } = placed.json().data;
    const total = 4 * BW + 2 * COLOUR + COLOUR;
    expect(order).toMatchObject({ colour: "color", price: { items: total }, files: [{ colourPages: "2-3" }, { cover: { binding: "Soft cover" } }] });
    const pay = new URL(checkoutUrl);
    await stack.app.inject({ method: "POST", url: `${pay.pathname}/test${pay.search}` });
    const seen = (await call("GET", `/vendor/orders/${order.id}`, owner.token)).json().data;
    expect(seen.files).toMatchObject([{ pages: 6, colourPages: "2-3" }, { cover: { colour: "color" } }]);
    expect(await open((await call("GET", `/vendor/orders/${order.id}/files/${files[0]}`, owner.token)).json().data.url)).toEqual([301, 302, 303, 304, 305, 306]);
    expect(await open((await call("GET", `/vendor/orders/${order.id}/files/${files[1]}`, owner.token)).json().data.url)).toEqual([301]);

    for (const status of ["accepted", "printing", "ready", "out_for_delivery", "delivered"]) await call("POST", `/vendor/orders/${order.id}/status`, owner.token, { status });
    const invoice = await stack.db.invoices.findOne({ "source.id": new ObjectId(order.id), role: { $ne: "fee" } });
    const lines = invoice!.lines.filter((l) => l.description !== "Delivery");
    expect(lines.map((l) => [l.quantity, l.unitPrice])).toEqual([[4, BW], [2, COLOUR], [1, COLOUR]]);
    expect(lines.reduce((s, l) => s + l.total, 0)).toBe(total);
    // The order is placed, so its design is closed.
    expect((await stack.db.printFiles.countDocuments({ orderId: new ObjectId(order.id) }))).toBe(2);
  });

  it("refunds a mixed order once and in full", async () => {
    const file = await upload(await pdf(4));
    await (await designer(file.id)).save({ mode: "smart", colourPages: "4" });
    const { order, checkoutUrl } = (await call("POST", "/pod/orders", customer.token, { ...choice([file.id]), address: ADDRESS, returnTo: "https://ruxstar.com/orders" })).json().data;
    expect(order.price).toMatchObject({ items: 3 * BW + COLOUR });
    const pay = new URL(checkoutUrl);
    await stack.app.inject({ method: "POST", url: `${pay.pathname}/test${pay.search}` });
    await Promise.all([1, 2].map(() => call("POST", `/vendor/orders/${order.id}/status`, owner.token, { status: "rejected", reason: "Printer is down today" })));
    const doc = await stack.db.podOrders.findOne({ _id: new ObjectId(order.id) });
    expect(doc!.status).toBe("rejected");
    expect(doc!.refunds).toHaveLength(1);
    expect(doc!.refunds![0]!.amount).toBe(doc!.price.total);
  });

  it("adds the cover design before page 1 or in its place, and never drops a page unasked", async () => {
    const file = await upload(await pdf(4));
    const d = await designer(file.id);
    const inside = async (extra: object, colourPages = "") => {
      const res = await d.save({ mode: "smart", colourPages, book: book(extra) });
      expect(res.statusCode).toBe(200);
      const { design, links } = res.json().data;
      return { widths: await open(links[0].url), colour: design.files[0].colourPages };
    };
    expect(await inside({}, "2")).toEqual({ widths: [301, 302, 303, 304], colour: "2" });
    // The cover design is drawn at the size of page 1.
    expect(await inside({ cover: { source: "template", colour: "bw", title: { text: "Solar Tracker", align: "center", top: 0.4, size: 24 } }, first: { use: "insert", colour: "color" } }, "2")).toEqual({ widths: [301, 301, 302, 303, 304], colour: "1, 3" });
    expect(await inside({ cover: { source: "page", page: 3, colour: "bw" }, first: { use: "replace", colour: "bw" } }, "2")).toEqual({ widths: [301, 302, 303, 304], colour: "2" });
    expect(await inside({ cover: { source: "page", page: 3, colour: "bw" }, keepCoverPage: false })).toEqual({ widths: [301, 302, 304], colour: "" });
  });

  it("checks the spine against the binding and the book's thickness before anything is paid", async () => {
    const spine = { text: "Solar Tracker • 2026", direction: "down" };
    const thin = await designer((await upload(await pdf(6))).id);
    expect((await thin.save({ mode: "bw", colourPages: "", book: book({ spine }) })).json().error.message).toContain("spine is about 0.6 mm");
    const thick = await designer((await upload(await pdf(60))).id);
    expect((await thick.save({ mode: "bw", colourPages: "", book: book({ spine, binding: "Spiral bind" }) })).json().error.message).toContain("Spiral bind has no spine");
    expect((await thick.save({ mode: "bw", colourPages: "", book: book({ spine: { ...spine, text: "A very long project title that can never fit on the spine of a small book at all" } }) })).json().error.message).toContain("too long for the spine");
    const ok = await thick.save({ mode: "bw", colourPages: "", book: book({ spine }) });
    expect(ok.json().data.design.files[1].cover.spine).toEqual({ ...spine, widthMm: 6 });
    expect(await open(ok.json().data.links[1].url)).toEqual([301, 17]);
    expect((await quote(choice(ids(ok), { options: { paperSize: "A4", binding: "Spiral bind" } }))).error.message).toContain("binding or sides changed");
    expect((await quote(choice(ids(ok).slice(0, 1)))).error.message).toContain("together");
  });

  it("takes artwork for the cover, and refuses text it can't print", async () => {
    const file = await upload(await pdf(2));
    const d = await designer(file.id);
    // Through the link, as the app's browser does it.
    const sent = (t: string) =>
      stack.app.inject({ method: "POST", url: `/v1/pod/designs/${file.id}/artwork?exp=${d.link.exp}&t=${t}`, headers: { "x-client": "web", "content-type": "image/jpeg", "x-file-name": "cover.jpg" }, payload: photo });
    expect((await sent("forged")).statusCode).toBe(401);
    const made = await sent(d.link.t);
    expect(made.statusCode).toBe(201);
    const art = made.json().data as { id: string };
    expect((await d.save({ mode: "bw", colourPages: "", book: book({ cover: { source: "artwork", artworkId: art.id, colour: "color" } }) })).statusCode).toBe(200);
    const title = { align: "center", top: 0.4, size: 24 };
    expect((await d.save({ mode: "bw", colourPages: "", book: book({ cover: { source: "template", colour: "bw", title: { ...title, text: "తెలుగు" } } }) })).json().error.message).toContain("upload the cover as artwork");
    expect((await d.save({ mode: "bw", colourPages: "", book: book({ cover: { source: "template", colour: "bw", title: { ...title, top: 0.99, text: "Low" } } }) })).json().error.message).toContain("doesn't fit");
  });

  it("prints chosen pages with their own colours, in whole-document modes too", async () => {
    const file = await upload(await pdf(5));
    const d = await designer(file.id);
    const smart = await d.save({ mode: "smart", pageRange: "2-5", colourPages: "1, 3" });
    expect(smart.json().data.design).toMatchObject({ pageRange: "2-5", colourPages: "3", files: [{ id: file.id, pages: 4, pageRange: "2-5", colourPages: "2" }] });
    expect((await quote(choice([file.id]))).data).toMatchObject({ units: 4, items: 3 * BW + COLOUR });
    await d.save({ mode: "color", colourPages: "" });
    expect((await quote(choice([file.id]))).data).toMatchObject({ units: 5, unitPrice: COLOUR, items: 5 * COLOUR });
    const plain = await d.save({ mode: "bw", colourPages: "1-5" });
    expect(plain.json().data.design.colourPages).toBe("");
    const priced = (await quote(choice([file.id], { colour: "color" }))).data;
    expect(priced).toMatchObject({ units: 5, unitPrice: BW, items: 5 * BW });
    expect(priced.parts).toBeUndefined();
    // The same price before a file is there, for the design page.
    expect((await quote(choice([], { pages: 6, colourCount: 2, cover: "color" }))).data.items).toBe(4 * BW + 3 * COLOUR);
  });

  it("refuses colour at a black and white shop, and keeps the design to its link", async () => {
    const file = await upload(await pdf(3));
    const d = await designer(file.id);
    await d.save({ mode: "smart", colourPages: "2" });
    const plainShop = await shop({ bw: BW });
    expect((await quote(choice([file.id], { shopId: plainShop }))).error.message).toBe("This shop prints in black and white only.");
    const other = await signIn(stack);
    expect((await call("POST", `/pod/files/${file.id}/design-link`, other.token)).statusCode).toBe(422);
    const second = await upload(await pdf(1));
    expect((await stack.app.inject({ method: "GET", url: `/v1/pod/designs/${second.id}?exp=${d.link.exp}&t=${d.link.t}`, headers: { "x-client": "web" } })).statusCode).toBe(401);
  });
});
