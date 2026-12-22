import { randomUUID } from "node:crypto";
import { ObjectId } from "mongodb";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { stamp } from "../src/platform/db.js";
import { forgetModuleState } from "../src/platform/module-switch.js";
import { signIn, startStack, web, type Stack } from "./helpers.js";

type User = Awaited<ReturnType<typeof signIn>>;

describe("module testers", () => {
  let stack: Stack;

  beforeAll(async () => {
    stack = await startStack();
  });
  afterAll(() => stack?.stop());
  beforeEach(async () => {
    await Promise.all([stack.db.businesses.deleteMany({}), stack.db.auditLogs.deleteMany({}), stack.db.ruxstarStaff.deleteMany({})]);
    await stack.db.moduleSettings.updateOne({ module: "halls" }, { $set: { live: false, signupsOpen: false }, $unset: { testers: "" } }, { upsert: true });
    forgetModuleState();
  });

  const call = (method: "GET" | "POST" | "PUT" | "DELETE", url: string, token?: string, payload?: object) =>
    stack.app.inject({
      method,
      url: `/v1${url}`,
      headers: web(token, method === "GET" ? {} : { "idempotency-key": randomUUID() }),
      ...(payload ? { payload } : {}),
    });

  async function vendor(): Promise<User> {
    const user = await signIn(stack, { vendor: true });
    await stack.db.users.updateOne({ _id: user.userId }, { $set: { name: "Asha Rao", username: `asha${Date.now() % 1e6}${Math.floor(Math.random() * 1e3)}`, "kyc.base": "approved" } });
    return user;
  }
  async function staffer(permissions: string[]) {
    const user = await signIn(stack, { ruxstarStaff: true });
    await stack.db.ruxstarStaff.insertOne({ _id: new ObjectId(), userId: user.userId, title: "Ops", modules: [], permissions, grantedBy: user.userId, status: "active", ...stamp() });
    return user;
  }
  const halls = async (token?: string) =>
    ((await call("GET", "/vendor/catalog", token)).json().data.categories as { module: string; live: boolean; beta: boolean; signupsOpen: boolean }[]).find(
      (c) => c.module === "halls",
    );
  const startHall = (owner: User) =>
    call("POST", "/vendor/businesses", owner.token, {
      module: "halls",
      type: "function_hall",
      name: "Lotus Events",
      phone: "9876543210",
      location: { state: "Telangana", city: "Hyderabad", doorNo: "2-9", street: "Road 2", area: "Madhapur", pincode: "500081" },
    });

  it("opens a switched-off module only to its testers and Ruxstar staff, and keeps their answers out of shared caches", async () => {
    const tester = await vendor();
    const other = await vendor();
    const ops = await staffer(["modules.view", "modules.manage"]);

    expect(await halls()).toMatchObject({ live: false, beta: false, signupsOpen: false });
    expect(await halls(tester.token)).toMatchObject({ live: false, beta: false });
    expect((await startHall(tester)).json().error.code).toBe("MODULE_OFF");

    const added = await call("PUT", `/ruxstar/modules/halls/testers/${tester.userId.toHexString()}`, ops.token);
    expect(added.statusCode, added.body).toBe(200);
    expect(added.json().data).toEqual([{ user: expect.objectContaining({ id: tester.userId.toHexString(), name: "Asha Rao" }), addedAt: expect.any(String) }]);
    expect((await call("PUT", `/ruxstar/modules/halls/testers/${tester.userId.toHexString()}`, ops.token)).json().data).toHaveLength(1);
    expect(await stack.db.auditLogs.countDocuments({ action: "module_settings.tester_add" })).toBe(1);

    expect(await halls(tester.token)).toEqual(expect.objectContaining({ live: true, beta: true, signupsOpen: true }));
    expect(await halls(other.token)).toMatchObject({ live: false, beta: false });
    expect(await halls()).toMatchObject({ live: false, beta: false });
    expect(await halls(ops.token)).toMatchObject({ live: true, beta: true });

    const created = await startHall(tester);
    expect(created.statusCode, created.body).toBe(201);
    expect((await startHall(other)).json().error.code).toBe("MODULE_OFF");
    expect((await call("GET", "/vendor/businesses", tester.token)).json().data[0]).toMatchObject({ module: "halls" });

    const listing = await call("GET", "/halls", tester.token);
    expect(listing.statusCode).toBe(200);
    expect(listing.headers["cache-control"]).toBe("private, no-store");
    expect((await call("GET", "/halls")).headers["cache-control"]).toMatch(/^public/);

    const removed = await call("DELETE", `/ruxstar/modules/halls/testers/${tester.userId.toHexString()}`, ops.token);
    expect(removed.json().data).toEqual([]);
    expect(await stack.db.auditLogs.countDocuments({ action: "module_settings.tester_remove" })).toBe(1);
    expect(await halls(tester.token)).toMatchObject({ live: false, beta: false });
    expect((await startHall(tester)).json().error.code).toBe("MODULE_OFF");
  });

  it("shows everyone the same once the module is switched on, and needs modules.manage to change testers", async () => {
    const tester = await vendor();
    const viewer = await staffer(["modules.view"]);
    expect((await call("PUT", `/ruxstar/modules/halls/testers/${tester.userId.toHexString()}`, viewer.token)).statusCode).toBe(403);
    expect((await call("GET", "/ruxstar/modules/halls/testers", viewer.token)).json().data).toEqual([]);
    expect((await call("PUT", `/ruxstar/modules/halls/testers/${new ObjectId().toHexString()}`, (await staffer(["modules.manage"])).token)).statusCode).toBe(404);

    await stack.db.moduleSettings.updateOne({ module: "halls" }, { $set: { live: true, signupsOpen: true } });
    forgetModuleState();
    expect(await halls()).toMatchObject({ live: true, beta: false, signupsOpen: true });
    expect(await halls(tester.token)).toMatchObject({ live: true, beta: false });
  });

  it("opens freelancing's own rules to its testers while it's switched off", async () => {
    const tester = await vendor();
    const other = await vendor();
    await stack.db.moduleSettings.updateOne(
      { module: "gigs" },
      { $set: { live: false, signupsOpen: false, testers: [{ userId: tester.userId, addedBy: tester.userId, addedAt: new Date() }] } },
      { upsert: true },
    );
    forgetModuleState();
    const rules = async (token?: string) => (await call("GET", "/gigs/rules", token)).json().data;
    expect(await rules(tester.token)).toMatchObject({ live: true, signupsOpen: true });
    expect(await rules(other.token)).toMatchObject({ live: false, signupsOpen: false });
    expect(await rules()).toMatchObject({ live: false });
  });
});
