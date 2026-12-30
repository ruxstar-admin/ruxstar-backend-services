import { randomUUID } from "node:crypto";
import { ObjectId } from "mongodb";
import { PDFDocument } from "pdf-lib";
import sharp from "sharp";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { forgetModuleState } from "../src/platform/module-switch.js";
import { signIn, startStack, web, type Stack } from "./helpers.js";

type User = Awaited<ReturnType<typeof signIn>>;
const BACK = "https://ruxstar.com/orders";
const LOCATION = { state: "Telangana", city: "Hyderabad", doorNo: "4-1", street: "Main Road", area: "Madhapur", pincode: "500081" };
const ADDRESS = { name: "Ravi Kumar", phone: "9876501234", line: "Flat 302, Green Towers, Madhapur", city: "Hyderabad", pincode: "500081" };
const PAID = { print: "placed", shop: "paid" } as const;

describe("vendor dashboard", () => {
  let stack: Stack;
  let photo: Buffer;
  let pdf: Buffer;

  beforeAll(async () => {
    stack = await startStack();
    photo = await sharp({ create: { width: 800, height: 600, channels: 3, background: "#8a6a40" } }).jpeg().toBuffer();
    const doc = await PDFDocument.create();
    doc.addPage();
    pdf = Buffer.from(await doc.save());
  });
  afterAll(() => stack?.stop());
  beforeEach(async () => {
    await Promise.all([
      stack.db.businesses.deleteMany({}),
      stack.db.podOrders.deleteMany({}),
      stack.db.shopOrders.deleteMany({}),
      stack.db.shopProducts.deleteMany({}),
      stack.db.ledgerEntries.deleteMany({}),
      stack.db.notifications.deleteMany({}),
    ]);
    for (const module of ["pod", "shop"] as const) {
      await stack.db.moduleSettings.updateOne({ module }, { $set: { live: true, signupsOpen: true, commissionBps: 1000, platformFee: 500 }, $unset: { gstinRequired: "" } }, { upsert: true });
    }
    forgetModuleState();
  });

  const call = (method: "GET" | "POST" | "PATCH" | "PUT", url: string, token: string, payload?: object) =>
    stack.app.inject({
      method,
      url: `/v1${url}`,
      headers: web(token, method === "GET" ? {} : { "idempotency-key": randomUUID() }),
      ...(payload ? { payload } : {}),
    });
  const get = async (url: string, token: string) => {
    const res = await call("GET", url, token);
    expect(res.statusCode, res.body).toBe(200);
    return res.json();
  };

  async function person(vendor = false): Promise<User> {
    const user = await signIn(stack, vendor ? { vendor: true } : {});
    await stack.db.users.updateOne({ _id: user.userId }, { $set: { name: vendor ? "Asha Rao" : "Kiran Das", "kyc.base": "approved" } });
    return user;
  }

  async function business(owner: User, module: "pod" | "shop", name: string) {
    const created = await call("POST", "/vendor/businesses", owner.token, { module, type: module === "pod" ? "print_shop" : "clothing", name, phone: "9876543210", location: LOCATION });
    expect(created.statusCode, created.body).toBe(201);
    const id = created.json().data.id as string;
    await stack.app.inject({ method: "POST", url: `/v1/vendor/businesses/${id}/photos`, headers: web(owner.token, { "content-type": "image/jpeg" }), payload: photo });
    if (module === "pod") {
      const set = await call("PATCH", `/vendor/businesses/${id}/pod`, owner.token, { products: ["tshirts"], cities: ["Hyderabad"], prices: [{ product: "tshirts", basePrice: 30_000 }] });
      expect(set.statusCode, set.body).toBe(200);
    }
    expect((await call("POST", `/vendor/businesses/${id}/publish`, owner.token)).statusCode).toBe(200);
    if (module === "shop") expect((await call("PUT", `/vendor/businesses/${id}/shop`, owner.token, { delivery: false, pickup: true })).statusCode).toBe(200);
    return id;
  }

  async function pay(checkoutUrl: string, status: string) {
    const url = new URL(checkoutUrl);
    const test = await stack.app.inject({ method: "POST", url: `${url.pathname}/test${url.search}` });
    expect(test.json()).toEqual({ status });
  }

  async function printOrder(customer: User, shopId: string) {
    const file = await stack.app.inject({ method: "POST", url: "/v1/pod/files", headers: web(customer.token, { "content-type": "application/pdf", "x-file-name": "design.pdf" }), payload: pdf });
    const res = await call("POST", "/pod/orders", customer.token, { shopId, product: "tshirts", options: { size: "M" }, quantity: 2, fileIds: [file.json().data.id], address: ADDRESS, returnTo: BACK });
    expect(res.statusCode, res.body).toBe(201);
    await pay(res.json().data.checkoutUrl, PAID.print);
    return res.json().data.order as { id: string; orderNo: number };
  }

  async function product(owner: User, bizId: string) {
    const res = await call("POST", `/vendor/businesses/${bizId}/products`, owner.token, {
      title: "Cotton T-shirt",
      description: "Soft combed cotton.",
      options: [{ name: "Size", values: ["S", "M"] }],
      variants: [{ values: ["S"], price: 49_900, stock: 9 }, { values: ["M"], price: 49_900, stock: 9 }],
    });
    expect(res.statusCode, res.body).toBe(201);
    return res.json().data as { id: string; variants: { id: string }[] };
  }

  async function shopOrder(customer: User, businessId: string, p: { id: string; variants: { id: string }[] }) {
    const res = await call("POST", `/shop/${businessId}/orders`, customer.token, { lines: [{ productId: p.id, variantId: p.variants[0]!.id, quantity: 1 }], method: "pickup", returnTo: BACK });
    expect(res.statusCode, res.body).toBe(201);
    await pay(res.json().data.checkoutUrl, PAID.shop);
    return res.json().data.order as { id: string; orderNo: number };
  }

  type Sale = { kind: string; print: { id: string } | null; store: { id: string } | null };
  const idsOf = (body: { data: Sale[] }) => body.data.map((s) => (s.print ?? s.store)!.id);

  it("lists print and local shop orders together, by status, business and day", async () => {
    const owner = await person(true);
    const customer = await person();
    const prints = await business(owner, "pod", "Print Hub");
    const shop = await business(owner, "shop", "Coal And Crave");
    const p = await product(owner, shop);
    const first = await printOrder(customer, prints);
    const second = await shopOrder(customer, shop, p);
    const third = await printOrder(customer, prints);
    const on = (id: string, at: string) => {
      const set = { $set: { createdAt: new Date(at) } };
      return Promise.all([stack.db.podOrders.updateOne({ _id: new ObjectId(id) }, set), stack.db.shopOrders.updateOne({ _id: new ObjectId(id) }, set)]);
    };
    // 11:30 pm and half past midnight in India, either side of the 11th.
    await on(first.id, "2026-12-10T18:00:00Z");
    await on(second.id, "2026-12-10T19:00:00Z");
    await on(third.id, "2026-12-12T06:00:00Z");
    const all = (query = "") => get(`/vendor/orders/all${query}`, owner.token);

    const everything = await all();
    expect(idsOf(everything)).toEqual([third.id, second.id, first.id]);
    expect(everything.data.map((s: Sale) => s.kind)).toEqual(["print", "shop", "print"]);
    expect(everything.meta.nextCursor).toBeNull();

    const pageOne = await all("?limit=2");
    expect(idsOf(pageOne)).toEqual([third.id, second.id]);
    const pageTwo = await all(`?limit=2&cursor=${pageOne.meta.nextCursor}`);
    expect(idsOf(pageTwo)).toEqual([first.id]);
    expect(pageTwo.meta.nextCursor).toBeNull();

    expect(idsOf(await all(`?business=${shop}`))).toEqual([second.id]);
    expect(idsOf(await all(`?business=${prints}&view=new`))).toEqual([third.id, first.id]);
    expect(idsOf(await all("?from=2026-12-11&to=2026-12-11"))).toEqual([second.id]);
    expect(idsOf(await all("?to=2026-12-10"))).toEqual([first.id]);
    expect(idsOf(await all("?from=2026-12-11&to=2026-12-12"))).toEqual([third.id, second.id]);
    const reversed = await call("GET", "/vendor/orders/all?from=2026-12-12&to=2026-12-10", owner.token);
    expect(reversed.statusCode).toBe(400);
    expect(reversed.json().error.message).toBe("The end date is before the start date.");

    await stack.db.shopOrders.updateOne({ _id: new ObjectId(second.id) }, { $set: { status: "delivered" } });
    expect(idsOf(await all("?view=past"))).toEqual([second.id]);
    expect(idsOf(await all("?view=new"))).toEqual([third.id, first.id]);

    const other = await person(true);
    expect((await get("/vendor/orders/all", other.token)).data).toEqual([]);
    expect((await get(`/vendor/orders/all?business=${shop}`, other.token)).data).toEqual([]);
    expect((await call("GET", "/vendor/orders/all", customer.token)).statusCode).toBe(403);
  }, 90_000);
});
