import type { FastifyBaseLogger } from "fastify";
import { afterEach, expect, it, vi } from "vitest";
import { createRiderPush } from "../src/adapters/push.js";

const log = { warn: vi.fn() } as unknown as FastifyBaseLogger;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const offer = (to: string) => ({ to, title: "New delivery offer", body: "Earn ₹40", data: { screen: "delivery_offers" }, urgent: true });

function stub(fcm: (to: string) => Response, metadataUp = true) {
  const calls: { url: string; headers: Record<string, string>; body: any }[] = [];
  vi.stubGlobal("fetch", async (url: string, init: { headers: Record<string, string>; body?: string }) => {
    if (url.includes("metadata.google.internal")) {
      calls.push({ url, headers: init.headers, body: null });
      if (!metadataUp) throw new Error("no metadata here");
      return url.endsWith("project-id") ? new Response("proj") : json({ access_token: "tok", expires_in: 3600 });
    }
    const body = JSON.parse(init.body!);
    calls.push({ url, headers: init.headers, body });
    return url.includes("exp.host") ? json({ data: body.map(() => ({ status: "ok" })) }) : fcm(body.message.token);
  });
  return calls;
}

afterEach(() => vi.unstubAllGlobals());

it("rings Android phones through Firebase and iPhones through Expo, once each", async () => {
  const calls = stub(() => json({ name: "sent" }));
  const riders = createRiderPush(log);
  expect(await riders.send([offer("abc:android"), offer("ExponentPushToken[iphone]")])).toEqual([]);
  const fcm = calls.filter((c) => c.url.includes("fcm.googleapis.com"));
  expect(fcm).toHaveLength(1);
  expect(fcm[0]!.url).toBe("https://fcm.googleapis.com/v1/projects/proj/messages:send");
  expect(fcm[0]!.headers.Authorization).toBe("Bearer tok");
  expect(fcm[0]!.body.message).toEqual({
    token: "abc:android",
    notification: { title: "New delivery offer", body: "Earn ₹40" },
    data: { title: "New delivery offer", message: "Earn ₹40", body: '{"screen":"delivery_offers"}' },
    android: { priority: "HIGH", ttl: "600s", notification: { channel_id: "offers", sound: "offer" } },
  });
  const expo = calls.filter((c) => c.url.includes("exp.host"));
  expect(expo.map((c) => c.body.map((m: { to: string }) => m.to))).toEqual([["ExponentPushToken[iphone]"]]);

  // A build that draws offers itself gets no ready-made notification, or the phone would show both.
  await riders.send([{ ...offer("abc:full"), fullScreen: true }, { ...offer("abc:update"), urgent: false, fullScreen: true }]);
  const [full, update] = calls.filter((c) => c.url.includes("fcm.googleapis.com")).slice(1).map((c) => c.body.message);
  expect(full).toEqual({
    token: "abc:full",
    data: { title: "New delivery offer", message: "Earn ₹40", body: '{"screen":"delivery_offers"}', alert: "offer", channelId: "offers" },
    android: { priority: "HIGH", ttl: "600s" },
  });
  expect(update.notification).toEqual({ title: "New delivery offer", body: "Earn ₹40" });

  // The Google token is kept until it is about to run out.
  await riders.send([offer("abc:android")]);
  expect(calls.filter((c) => c.url.includes("metadata"))).toHaveLength(2);
});

it("forgets only phones Firebase says are gone, and never throws", async () => {
  stub((to) =>
    to === "gone"
      ? json({ error: { details: [{ errorCode: "UNREGISTERED" }] } }, 404)
      : to === "denied"
        ? json({ error: { status: "PERMISSION_DENIED" } }, 403)
        : json({ name: "sent" }),
  );
  expect(await createRiderPush(log).send([offer("gone"), offer("denied"), offer("fine")])).toEqual(["gone"]);
  stub(() => json({}), false);
  expect(await createRiderPush(log).send([offer("fine")])).toEqual([]);
});
