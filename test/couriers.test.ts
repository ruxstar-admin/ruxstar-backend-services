import type { FastifyBaseLogger } from "fastify";
import { afterEach, expect, it, vi } from "vitest";
import { createCourierDesk, type CourierQuote } from "../src/adapters/couriers.js";
import { rankCouriers, topCouriers } from "../src/modules/delivery/rank.js";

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

it("names the best, cheapest and fastest, and never calls one without a time the fastest", () => {
  expect(topCouriers(rankCouriers([quote(1, 5000, null), quote(2, 9000, 24), quote(3, 9000, 48)]))).toMatchObject({ cheapest: 1, fastest: 2 });
  expect(topCouriers(rankCouriers([quote(1, 5000, null)])).fastest).toBeNull();
  expect(topCouriers([])).toEqual({ best: null, cheapest: null, fastest: null });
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

it("reads the arrival day, the failed attempt and the final charge, and guesses none of them", async () => {
  const track = (more: object) => ({ tracking_data: { track_status: 1, shipment_status: 21, shipment_track: [{ current_status: "Undelivered", edd: null }], ...more } });
  stub(() => [200, track({ etd: "2026-12-31 19:28:00" })]);
  expect(await desk().track("A1")).toEqual({ status: 21, label: "Undelivered", due: "2026-12-31", proof: null });
  stub(() => [200, track({ etd: "" })]);
  expect((await desk().track("A1"))!.due).toBeNull();
  stub(() => [200, { data: [{ history: [{ ndr_attempt: 1, ndr_reason: "Address incomplete" }, { ndr_attempt: 2, ndr_reason: "Customer refused" }] }] }]);
  expect(await desk().failedAttempt("A1")).toEqual({ attempt: 2, reason: "Customer refused" });
  stub(() => [200, { data: [] }]);
  expect(await desk().failedAttempt("A1")).toBeNull();
  stub(() => [200, { data: { charges: { applied_weight_amount: "60.00", charged_weight_amount: "85.50", charged_weight_amount_rto: "N/A", applied_weight_amount_rto: "" } } }]);
  expect(await desk().charged(7)).toBe(8550);
  stub(() => [200, { data: { charges: { applied_weight_amount: "N/A", charged_weight_amount: "" } } }]);
  expect(await desk().charged(7)).toBeNull();
});

it("reads the courier's proof, and sends the answer to a failed attempt as Shiprocket wants it", async () => {
  const track = (pod_status: string) => () => [200, { tracking_data: { track_status: 1, shipment_status: 7, shipment_track: [{ current_status: "Delivered", pod_status }] } }] as [number, unknown];
  const proof = async (given: string) => {
    stub(track(given));
    return (await desk().track("A1"))!.proof;
  };
  expect(await proof("https://pods.test/1.png")).toEqual({ how: "photo", url: "https://pods.test/1.png" });
  expect(await proof("OTP Based Delivery")).toEqual({ how: "code", url: null });
  expect(await proof("")).toBeNull();

  const calls = stub(() => [200, { status: true }]);
  await desk().answerFailed("A1", { do: "retry", date: "2027-01-04", note: "Home now" });
  await desk().answerFailed("A1", { do: "return", note: "Not wanted" });
  expect(calls.filter((c) => c.path === "/ndr/A1/action").map((c) => c.body)).toEqual([
    { action: "re-attempt", deferred_date: "2027-01-04", comments: "Home now" },
    { action: "return", comments: "Not wanted" },
  ]);
});
