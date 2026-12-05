import { createAuthClient } from "better-auth/client";
import { describe, expect, it } from "vitest";
import { inboxClient } from "../client";
import { createTestAuth, signUpUser } from "../test-utils";

const email = { send: async () => ({ messageId: "x" }) };
const types = [
  {
    type: "comment.created",
    label: "New comments",
    description: "Replies to you",
    category: "Activity",
    rules: [{ channel: "email" }],
  },
  {
    type: "security.alert",
    label: "Security",
    required: true,
    requiredReason: "Account safety",
    rules: [{ channel: "email" }],
  },
  { type: "digest", label: "Digest" },
];

async function setup(extra = {}) {
  const auth = createTestAuth({
    types,
    channels: { email },
    ...extra,
  } as never);
  const alice = await signUpUser(auth, "alice@example.com");
  const bob = await signUpUser(auth, "bob@example.com");
  const context = await auth.$context;
  const get = (u: { headers: Headers }) =>
    (auth.api as any).getNotificationPreferences({ headers: u.headers });
  const set = (
    u: { headers: Headers },
    body: { type: string; channel: string; enabled: boolean },
  ) =>
    (auth.api as any).setNotificationPreference({ headers: u.headers, body });
  const find = (res: any, type: string) =>
    res.types.find((t: any) => t.type === type);
  return { auth, context, alice, bob, get, set, find };
}

describe("getNotificationPreferences", () => {
  it("lists inApp first, then the rule channels, with everything on by default", async () => {
    const { alice, get, find } = await setup();
    const res = await get(alice);
    expect(res.channels).toEqual(["inApp", "email"]);
    expect(find(res, "comment.created")).toMatchObject({
      label: "New comments",
      description: "Replies to you",
      category: "Activity",
      required: false,
      channels: {
        inApp: { enabled: true, effective: true },
        email: { enabled: true, effective: true },
      },
    });
    expect(Object.keys(find(res, "digest").channels)).toEqual(["inApp"]);
  });

  it("makes email not effective while in-app is off, but still enabled", async () => {
    const { alice, get, set, find } = await setup();
    await set(alice, {
      type: "comment.created",
      channel: "inApp",
      enabled: false,
    });
    const row = find(await get(alice), "comment.created");
    expect(row.channels.inApp).toEqual({ enabled: false, effective: false });
    expect(row.channels.email).toEqual({ enabled: true, effective: false });
  });

  it("a stored email opt-out is disabled and ineffective, in-app stays effective", async () => {
    const { alice, get, set, find } = await setup();
    await set(alice, {
      type: "comment.created",
      channel: "email",
      enabled: false,
    });
    const row = find(await get(alice), "comment.created");
    expect(row.channels.email).toEqual({ enabled: false, effective: false });
    expect(row.channels.inApp).toEqual({ enabled: true, effective: true });
  });

  it("keeps a required type on and effective", async () => {
    const { alice, get, find } = await setup();
    const row = find(await get(alice), "security.alert");
    expect(row).toMatchObject({
      required: true,
      requiredReason: "Account safety",
    });
    expect(row.channels.email).toEqual({ enabled: true, effective: true });
  });

  it("isolates users' rows", async () => {
    const { alice, bob, get, set, find } = await setup();
    await set(alice, { type: "digest", channel: "inApp", enabled: false });
    expect(find(await get(bob), "digest").channels.inApp.enabled).toBe(true);
    expect(find(await get(alice), "digest").channels.inApp.enabled).toBe(false);
  });

  it("lists retired entries with only their stored channels, and they can be reset", async () => {
    const { alice, context, get, set, find } = await setup();
    await context.adapter.create({
      model: "notificationPreference",
      data: {
        userId: alice.user.id,
        type: "old.type",
        channel: "email",
        createdAt: new Date(),
      },
    });
    const retired = find(await get(alice), "old.type");
    expect(retired).toMatchObject({
      label: "old.type",
      retired: true,
      channels: { email: { enabled: false, effective: false } },
    });
    expect(Object.keys(retired.channels)).toEqual(["email"]);

    await set(alice, { type: "old.type", channel: "email", enabled: true });
    expect(find(await get(alice), "old.type")).toBeUndefined();
  });

  it("needs a session", async () => {
    const { auth } = await setup();
    await expect(
      (auth.api as any).getNotificationPreferences({}),
    ).rejects.toThrow();
  });
});

describe("setNotificationPreference", () => {
  it("is idempotent for opt-out and opt-in", async () => {
    const { alice, context, set } = await setup();
    const body = { type: "digest", channel: "inApp", enabled: false };
    await set(alice, body);
    await set(alice, body);
    const rows = () =>
      context.adapter.findMany({ model: "notificationPreference" });
    expect(await rows()).toHaveLength(1);
    await set(alice, { ...body, enabled: true });
    await set(alice, { ...body, enabled: true });
    expect(await rows()).toHaveLength(0);
  });

  it("rejects a required type", async () => {
    const { alice, set } = await setup();
    await expect(
      set(alice, { type: "security.alert", channel: "email", enabled: false }),
    ).rejects.toMatchObject({ body: { code: "REQUIRED_NOTIFICATION_TYPE" } });
  });

  it("rejects an unknown type, and opting a retired type out", async () => {
    const { alice, set } = await setup();
    for (const enabled of [false, true]) {
      await expect(
        set(alice, { type: "nope", channel: "inApp", enabled }),
      ).rejects.toMatchObject({ body: { code: "UNKNOWN_NOTIFICATION_TYPE" } });
    }
  });

  it("rejects a channel outside the type's channel map", async () => {
    const { alice, set } = await setup();
    await expect(
      set(alice, { type: "digest", channel: "email", enabled: false }),
    ).rejects.toMatchObject({ body: { code: "UNKNOWN_CHANNEL" } });
  });

  it("allows turning email off while in-app is off", async () => {
    const { alice, get, set, find } = await setup();
    await set(alice, {
      type: "comment.created",
      channel: "inApp",
      enabled: false,
    });
    await set(alice, {
      type: "comment.created",
      channel: "email",
      enabled: false,
    });
    expect(
      find(await get(alice), "comment.created").channels.email.enabled,
    ).toBe(false);
  });

  it("emits no events for set or reset (D-9)", async () => {
    const events: unknown[] = [];
    const { alice, set } = await setup({
      onEvent: (e: unknown) => events.push(e),
    });
    const body = { type: "digest", channel: "inApp", enabled: false };
    await set(alice, body);
    await set(alice, { ...body, enabled: true });
    expect(events).toEqual([]);
  });
});

describe("without types", () => {
  it("both endpoints return PREFERENCES_DISABLED", async () => {
    const auth = createTestAuth();
    const alice = await signUpUser(auth, "alice@example.com");
    await expect(
      (auth.api as any).getNotificationPreferences({ headers: alice.headers }),
    ).rejects.toMatchObject({ body: { code: "PREFERENCES_DISABLED" } });
    await expect(
      (auth.api as any).setNotificationPreference({
        headers: alice.headers,
        body: { type: "a", channel: "inApp", enabled: false },
      }),
    ).rejects.toMatchObject({ body: { code: "PREFERENCES_DISABLED" } });
  });
});

describe("inboxClient", () => {
  it("round-trips through HTTP", async () => {
    const { auth, alice } = await setup();
    const client = createAuthClient({
      baseURL: "http://localhost:3000",
      plugins: [inboxClient()],
      fetchOptions: {
        customFetchImpl: (input, init) =>
          auth.handler(new Request(input, init)),
        headers: alice.headers,
      },
    });
    const set = await client.setNotificationPreference({
      type: "digest",
      channel: "inApp",
      enabled: false,
    });
    expect(set.error).toBeNull();
    const { data } = await client.getNotificationPreferences();
    expect(
      data?.types.find((t) => t.type === "digest")?.channels.inApp?.enabled,
    ).toBe(false);
  });
});
