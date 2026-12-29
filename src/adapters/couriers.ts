import type { FastifyBaseLogger } from "fastify";

/** A packed parcel: grams, and whole centimetres. */
export interface Parcel {
  grams: number;
  length: number;
  breadth: number;
  height: number;
}

/** One courier company's offer for a parcel, in paise. */
export interface CourierQuote {
  id: number;
  name: string;
  charge: number;
  /** Charged as well if the parcel comes back. */
  returnCharge: number;
  hours: number | null;
  /** Out of 5; null when Shiprocket has no history. */
  pickup: number | null;
  onTime: number | null;
  returns: number | null;
  rating: number | null;
}

export interface CourierPlace {
  name: string;
  phone: string;
  line: string;
  city: string;
  state: string;
  pincode: string;
}

export interface CourierOrder {
  /** Ours, and the retry key: the same key never makes a second order. */
  key: string;
  pickup: string;
  to: CourierPlace;
  items: { name: string; units: number; price: number }[];
  /** Paise. */
  value: number;
  parcel: Parcel;
  at: Date;
}

/** How the courier shows it was handed over: a photo, or the customer's code. */
export interface DeliveryProof {
  how: "photo" | "code";
  url: string | null;
}

export interface CourierDesk {
  quotes(from: string, to: string, parcel: Parcel): Promise<CourierQuote[]>;
  stateOf(pincode: string): Promise<string>;
  /** Saves where the parcel is collected, under a name of ours. Safe to repeat. */
  addPickup(nickname: string, place: CourierPlace): Promise<void>;
  createOrder(order: CourierOrder): Promise<{ orderId: number; shipmentId: number; awb: string | null }>;
  /** Books the courier. This takes the charge from the Shiprocket wallet. A parcel that already has a courier answers with that one. */
  assign(shipmentId: number, courierId: number): Promise<{ awb: string }>;
  requestPickup(shipmentId: number): Promise<void>;
  label(shipmentId: number): Promise<string | null>;
  cancel(orderId: number): Promise<void>;
  /** Shiprocket's shipment status number, or null before the first scan. `due` is the courier's own arrival date (YYYY-MM-DD), when it gives one. */
  track(awb: string): Promise<{ status: number; label: string; due?: string | null; proof?: DeliveryProof | null } | null>;
  /** The latest failed delivery attempt and why, or null when Shiprocket has none. */
  failedAttempt(awb: string): Promise<{ attempt: number; reason: string | null } | null>;
  /** After a failed attempt: try again on `date` (YYYY-MM-DD, after today and not a Sunday), or send it back. */
  answerFailed(awb: string, answer: { do: "retry"; date: string; note: string } | { do: "return"; note: string }): Promise<void>;
  /** Paise Shiprocket has charged for the parcel in the end, there and back, or null while it doesn't say. */
  charged(shipmentId: number): Promise<number | null>;
}

/** `sure`: Shiprocket refused, so nothing was booked. Otherwise nobody knows, and the same call must be repeated. */
export class CourierError extends Error {
  constructor(
    message: string,
    readonly sure: boolean,
  ) {
    super(message);
    this.name = "CourierError";
  }
}

export interface ShiprocketSettings {
  email: string;
  password: string;
  /** Shiprocket sends it with every update, so ours can be told from anyone else's. */
  hookToken: string;
}

const BASE = "https://apiv2.shiprocket.in/v1/external";
const TIMEOUT_MS = 20_000;
/** Shiprocket's tokens last days; a 401 renews one sooner. */
const TOKEN_MS = 24 * 60 * 60_000;

const paise = (rupees: unknown) => Math.round(Number(rupees) * 100);
/** Paise, or null for Shiprocket's "N/A", "-" and empty amounts. */
const amount = (value: unknown) => (value !== null && value !== "" && Number(value) > 0 ? paise(value) : null);
const outOf5 = (value: unknown) => (typeof value === "number" && value > 0 ? Math.min(5, value) : null);
export const phone10 = (phone: string) => phone.replace(/\D/g, "").slice(-10);

type Json = Record<string, any>;

class Shiprocket implements CourierDesk {
  private token: { value: string; until: number } | null = null;

  constructor(
    private readonly settings: ShiprocketSettings,
    private readonly log: FastifyBaseLogger,
  ) {}

  private async signIn(): Promise<string> {
    if (this.token && this.token.until > Date.now()) return this.token.value;
    const { email, password } = this.settings;
    const { status, body } = await this.fetch("POST", "/auth/login", { email, password });
    if (status !== 200 || !body.token) throw new CourierError("Shiprocket sign-in failed", false);
    this.token = { value: String(body.token), until: Date.now() + TOKEN_MS };
    return this.token.value;
  }

  private async fetch(method: string, path: string, send?: Json, token?: string): Promise<{ status: number; body: Json }> {
    try {
      const response = await fetch(`${BASE}${path}`, {
        method,
        headers: { Accept: "application/json", ...(send ? { "Content-Type": "application/json" } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) },
        ...(send ? { body: JSON.stringify(send) } : {}),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      return { status: response.status, body: ((await response.json().catch(() => null)) ?? {}) as Json };
    } catch (err) {
      throw new CourierError(`Shiprocket didn't answer: ${(err as Error).name}`, false);
    }
  }

  private async call(method: string, path: string, send?: Json): Promise<Json> {
    let { status, body } = await this.fetch(method, path, send, await this.signIn());
    if (status === 401) {
      this.token = null;
      ({ status, body } = await this.fetch(method, path, send, await this.signIn()));
    }
    if (status >= 200 && status < 300) return body;
    const message = typeof body.message === "string" ? body.message : `status ${status}`;
    this.log.warn({ status, path: path.split("?")[0] }, "Shiprocket refused a request");
    throw new CourierError(message, status >= 400 && status < 500 && status !== 401 && status !== 408 && status !== 429);
  }

  async quotes(from: string, to: string, { grams, length, breadth, height }: Parcel) {
    const query = new URLSearchParams({
      pickup_postcode: from,
      delivery_postcode: to,
      cod: "0",
      weight: String(grams / 1000),
      length: String(length),
      breadth: String(breadth),
      height: String(height),
    });
    const body = await this.call("GET", `/courier/serviceability/?${query}`);
    const list = (Array.isArray(body.data?.available_courier_companies) ? body.data.available_courier_companies : []) as Json[];
    return list
      .filter((c) => !c.blocked && Number(c.rate) > 0 && c.courier_company_id)
      .map((c) => ({
        id: Number(c.courier_company_id),
        name: String(c.courier_name ?? "Courier").slice(0, 60),
        charge: paise(c.rate),
        returnCharge: Number(c.rto_charges) > 0 ? paise(c.rto_charges) : 0,
        hours: Number(c.etd_hours) > 0 ? Number(c.etd_hours) : Number(c.estimated_delivery_days) > 0 ? Number(c.estimated_delivery_days) * 24 : null,
        pickup: outOf5(c.pickup_performance),
        onTime: outOf5(c.delivery_performance),
        returns: outOf5(c.rto_performance),
        rating: outOf5(c.rating),
      }));
  }

  async stateOf(pincode: string) {
    const body = await this.call("GET", `/open/postcode/details?postcode=${encodeURIComponent(pincode)}`);
    const state = body.postcode_details?.state;
    if (!state) throw new CourierError("Unknown PIN code", true);
    return String(state);
  }

  async addPickup(nickname: string, place: CourierPlace) {
    try {
      await this.call("POST", "/settings/company/addpickup", {
        pickup_location: nickname,
        name: place.name.slice(0, 60),
        email: this.settings.email,
        phone: phone10(place.phone),
        address: place.line.slice(0, 190),
        city: place.city,
        state: place.state,
        country: "India",
        pin_code: place.pincode,
      });
    } catch (err) {
      if (!(err instanceof CourierError && err.sure && /already|exist/i.test(err.message))) throw err;
    }
  }

  async createOrder({ key, pickup, to, items, value, parcel, at }: CourierOrder) {
    const ist = new Date(at.getTime() + 5.5 * 60 * 60_000).toISOString();
    const body = await this.call("POST", "/orders/create/adhoc", {
      order_id: key,
      order_date: `${ist.slice(0, 10)} ${ist.slice(11, 16)}`,
      pickup_location: pickup,
      billing_customer_name: to.name.slice(0, 60),
      billing_last_name: "",
      billing_address: to.line.slice(0, 190),
      billing_city: to.city.slice(0, 30),
      billing_pincode: to.pincode,
      billing_state: to.state,
      billing_country: "India",
      // Couriers write to it; the customer hears from Ruxstar instead.
      billing_email: this.settings.email,
      billing_phone: phone10(to.phone),
      shipping_is_billing: true,
      order_items: items.map((i, n) => ({ name: i.name.slice(0, 200), sku: `${key.slice(-40)}-${n + 1}`, units: i.units, selling_price: i.price / 100 })),
      payment_method: "Prepaid",
      sub_total: value / 100,
      length: parcel.length,
      breadth: parcel.breadth,
      height: parcel.height,
      weight: parcel.grams / 1000,
    });
    if (!body.order_id || !body.shipment_id) throw new CourierError("Shiprocket made no shipment", true);
    return { orderId: Number(body.order_id), shipmentId: Number(body.shipment_id), awb: body.awb_code ? String(body.awb_code) : null };
  }

  async assign(shipmentId: number, courierId: number) {
    const already = (text: unknown) => /already assigned with awb\s*-\s*([A-Za-z0-9-]+)/i.exec(JSON.stringify(text ?? ""))?.[1];
    let body: Json;
    try {
      body = await this.call("POST", "/courier/assign/awb", { shipment_id: shipmentId, courier_id: courierId, is_return: 0 });
    } catch (err) {
      const awb = err instanceof CourierError ? already(err.message) : undefined;
      if (awb) return { awb };
      throw err;
    }
    const awb = body.awb_assign_status === 1 ? body.response?.data?.awb_code : already(body);
    if (awb) return { awb: String(awb) };
    throw new CourierError(String(body.message || body.response?.data?.awb_assign_error || "The courier can't take it"), true);
  }

  async requestPickup(shipmentId: number) {
    try {
      await this.call("POST", "/courier/generate/pickup", { shipment_id: [shipmentId] });
    } catch (err) {
      if (!(err instanceof CourierError && err.sure && /already/i.test(err.message))) throw err;
    }
  }

  async label(shipmentId: number) {
    const body = await this.call("POST", "/courier/generate/label", { shipment_id: [shipmentId] });
    return body.label_created === 1 && /^https:\/\//.test(String(body.label_url)) ? String(body.label_url) : null;
  }

  async cancel(orderId: number) {
    await this.call("POST", "/orders/cancel", { ids: [orderId] });
  }

  async track(awb: string) {
    const body = await this.call("GET", `/courier/track/awb/${encodeURIComponent(awb)}`);
    const data = body.tracking_data;
    if (!data?.track_status || !Number(data.shipment_status)) return null;
    const due = /^\d{4}-\d{2}-\d{2}/.exec(String(data.shipment_track?.[0]?.edd || data.etd || ""))?.[0] ?? null;
    const given = String(data.shipment_track?.[0]?.pod_status ?? "").trim();
    const proof: DeliveryProof | null = /^https:\/\/\S+$/.test(given) ? { how: "photo", url: given } : /otp/i.test(given) ? { how: "code", url: null } : null;
    return { status: Number(data.shipment_status), label: String(data.shipment_track?.[0]?.current_status ?? "").slice(0, 60), due, proof };
  }

  async failedAttempt(awb: string) {
    const body = await this.call("GET", `/ndr/${encodeURIComponent(awb)}`);
    const history = (Array.isArray(body.data) ? body.data : []).flatMap((d: Json) => (Array.isArray(d.history) ? d.history : [])) as Json[];
    const last = history.reduce<Json | null>((top, h) => (Number(h.ndr_attempt) > Number(top?.ndr_attempt ?? 0) ? h : top), null);
    return last ? { attempt: Number(last.ndr_attempt), reason: String(last.ndr_reason ?? "").trim().slice(0, 120) || null } : null;
  }

  async answerFailed(awb: string, answer: Parameters<CourierDesk["answerFailed"]>[1]) {
    await this.call("POST", `/ndr/${encodeURIComponent(awb)}/action`, {
      comments: answer.note,
      ...(answer.do === "retry" ? { action: "re-attempt", deferred_date: answer.date } : { action: "return" }),
    });
  }

  async charged(shipmentId: number) {
    const charges = ((await this.call("GET", `/shipments/${shipmentId}`)).data?.charges ?? {}) as Json;
    const there = amount(charges.charged_weight_amount) ?? amount(charges.applied_weight_amount);
    const back = amount(charges.charged_weight_amount_rto) ?? amount(charges.applied_weight_amount_rto);
    return there === null ? null : there + (back ?? 0);
  }
}

export const createCourierDesk = (settings: ShiprocketSettings | null, log: FastifyBaseLogger): CourierDesk | null =>
  settings ? new Shiprocket(settings, log) : null;
