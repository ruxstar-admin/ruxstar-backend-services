import type { FastifyBaseLogger } from "fastify";
import { afterEach, expect, it, vi } from "vitest";
import { createCourierDesk, type CourierQuote } from "../src/adapters/couriers.js";
import { rankCouriers } from "../src/modules/delivery/rank.js";

const quote = (id: number, charge: number, hours: number | null, more: Partial<CourierQuote> = {}): CourierQuote => ({
  id, name: `C${id}`, charge, returnCharge: 0, hours, pickup: null, onTime: null, returns: null, rating: null, ...more,
});
const desk = () => createCourierDesk({ email: "a@b.c", password: "p", hookToken: "h" }, { warn: vi.fn() } as unknown as FastifyBaseLogger)!;
function stub(answer: (path: string, body: any) => [number, unknown]) {
  const calls: { path: string; body: any; auth: string | undefined }[] = [];
  vi.stubGlobal("fetch", async (url: string, init: { headers: Record<string, string>; body?: string }) => {
    const path = url.replace("https://apiv2.shiprocket.in/v1/external", "");
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ path, body, auth: init.headers.Authorization });
    const [status, reply] = path === "/auth/login" ? [200, { token: `t${calls.filter((c) => c.path === path).length}` }] : answer(path, body);
    return new Response(JSON.stringify(reply), { status: status as number });
  });
  return calls;
}
afterEach(() => vi.unstubAllGlobals());

it("ranks the same offers the same way, cheaper first on a tie", () => {
  expect(rankCouriers([quote(1, 9000, 48), quote(2, 5000, 48)]).map((q) => q.id)).toEqual([2, 1]);
  expect(rankCouriers([quote(1, 5000, 96), quote(2, 5000, 24)]).map((q) => q.id)).toEqual([2, 1]);
  // ₹2 more for one that turns up and is on time.
  expect(rankCouriers([quote(1, 5000, 48, { onTime: 1, pickup: 1 }), quote(2, 5200, 48, { onTime: 5, pickup: 5 }), quote(3, 9000, 90)])[0]!.id).toBe(2);
  expect(rankCouriers([quote(9, 5000, 48), quote(4, 5000, 48)]).map((q) => q.id)).toEqual([4, 9]);
  expect(rankCouriers([])).toEqual([]);
  expect(rankCouriers([quote(1, 5000, null)])[0]!.score).toBeGreaterThan(0);
});

it("reads offers in paise and leaves out couriers without a price", async () => {
  stub(() => [200, { data: { available_courier_companies: [
    { courier_company_id: 43, courier_name: "Delhivery", rate: 54.5, rto_charges: 40, etd_hours: 91, pickup_performance: 4.7, rating: 4.9 },
    { courier_company_id: 5, courier_name: "None", rate: "N/A" },
    { courier_company_id: 6, courier_name: "Blocked", rate: 10, blocked: 1 },
  ] } }]);
  const quotes = await desk().quotes("500001", "110001", { grams: 500, length: 20, breadth: 15, height: 5 });
  expect(quotes).toEqual([quote(43, 5450, 91, { name: "Delhivery", returnCharge: 4000, pickup: 4.7, rating: 4.9 })]);
});

it("signs in once, renews a refused token, and takes a repeated booking as the same one", async () => {
  let refused = false;
  const calls = stub((path) => {
    if (!refused) { refused = true; return [401, {}]; }
    return path.includes("assign") ? [400, { message: "AWB is already assigned with awb - 3210557 and status - 1" }] : [200, {}];
  });
  const d = desk();
  expect(await d.assign(7, 43)).toEqual({ awb: "3210557" });
  await d.requestPickup(7);
  expect(calls.filter((c) => c.path === "/auth/login")).toHaveLength(2);
  expect(calls.at(-1)!.auth).toBe("Bearer t2");
});

it("tells a refusal from not knowing", async () => {
  stub(() => [200, { awb_assign_status: 0, message: "Low balance" }]);
  await expect(desk().assign(7, 43)).rejects.toMatchObject({ sure: true, message: "Low balance" });
  stub(() => [502, {}]);
  await expect(desk().assign(7, 43)).rejects.toMatchObject({ sure: false });
  vi.stubGlobal("fetch", async () => { throw new Error("down"); });
  await expect(desk().assign(7, 43)).rejects.toMatchObject({ sure: false });
});
