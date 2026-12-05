import type { AuthContext } from "better-auth";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DeliveryContext, InboxChannel } from "./delivery";
import type { InboxOptions } from "./index";
import type { Notification, NotificationDelivery } from "./schema";
import {
  createTestAuth,
  createTestAuthWithOrg,
  signUpUser,
} from "./test-utils";

const MINUTE = 60_000;

function fakeChannel() {
  const sent: DeliveryContext[] = [];
  const channel = {
    deliver: async (ctx: DeliveryContext) => {
      sent.push(ctx);
    },
  } satisfies InboxChannel;
  return { channel, sent };
}

function setup(extra: Partial<InboxOptions> = {}) {
  const email = fakeChannel();
  const options = {
    channels: { email: email.channel },
    types: [
      {
        type: "comment.created",
        label: "New comments",
        rules: [{ channel: "email" }],
      },
      {
        type: "billing.payment_failed",
        label: "Payment failed",
        rules: [{ channel: "email", ifUnreadAfter: { minutes: 15 } }],
      },
      {
        type: "security.new_login",
        label: "New sign-in",
        required: true,
        rules: [{ channel: "email" }],
      },
    ],
    ...extra,
  } satisfies InboxOptions;
  return { email, options };
}

type Auth = { $context: Promise<unknown> };

const adapterOf = async (auth: Auth) =>
  ((await auth.$context) as AuthContext).adapter;

// the memory adapter enforces no foreign key, so a row is a plain insert
async function optOut(
  auth: Auth,
  userId: string,
  type: string,
  channel: string,
) {
  const adapter = await adapterOf(auth);
  await adapter.create({
    model: "notificationPreference",
    data: { userId, type, channel, createdAt: new Date() },
  });
}

async function rows(auth: Auth) {
  const adapter = await adapterOf(auth);
  const [notifications, deliveries] = await Promise.all([
    adapter.findMany<Notification>({ model: "notification", limit: 1000 }),
    adapter.findMany<NotificationDelivery>({
      model: "notificationDelivery",
      limit: 1000,
    }),
  ]);
  return { notifications, deliveries };
}

const advance = (ms: number) => vi.setSystemTime(Date.now() + ms);

beforeEach(() => {
  // only Date: better-auth and the memory adapter still need real timers
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-10-19T12:00:00Z"));
});

afterEach(() => {
  vi.useRealTimers();
});

describe("channel opt-out (check 4)", () => {
  it("skips the email on the sweep and keeps the in-app notification", async () => {
    const { email, options } = setup();
    const auth = createTestAuth(options);
    const alice = await signUpUser(auth, "alice@example.com");
    await optOut(auth, alice.user.id, "comment.created", "email");

    const res = await auth.api.notify({
      body: { userId: alice.user.id, type: "comment.created", title: "Hi" },
    });
    expect(res.count).toBe(1);
    expect(await auth.api.processDeliveries({})).toMatchObject({
      sent: 0,
      skipped: 1,
    });

    expect(email.sent).toHaveLength(0);
    const { notifications, deliveries } = await rows(auth);
    expect(notifications).toMatchObject([
      { userId: alice.user.id, type: "comment.created" },
    ]);
    expect(deliveries).toMatchObject([
      { channel: "email", status: "skipped", detail: "preference" },
    ]);
  });

  it("skips the email on the immediate path inside notify", async () => {
    const tasks: Promise<unknown>[] = [];
    const { email, options } = setup();
    const auth = createTestAuth(options, {
      advanced: { backgroundTasks: { handler: (p) => void tasks.push(p) } },
    });
    const alice = await signUpUser(auth, "alice@example.com");
    await optOut(auth, alice.user.id, "comment.created", "email");
    tasks.length = 0;

    await auth.api.notify({
      body: { userId: alice.user.id, type: "comment.created", title: "Hi" },
    });
    await Promise.all(tasks);

    expect(email.sent).toHaveLength(0);
    const { notifications, deliveries } = await rows(auth);
    expect(notifications).toHaveLength(1);
    expect(deliveries).toMatchObject([
      { channel: "email", status: "skipped", detail: "preference" },
    ]);
    // nothing was left for the sweep: the immediate attempt did the skip
    expect(await auth.api.processDeliveries({})).toMatchObject({
      sent: 0,
      skipped: 0,
    });
  });

  it("only affects the opted-out user and type", async () => {
    const { email, options } = setup();
    const auth = createTestAuth(options);
    const alice = await signUpUser(auth, "alice@example.com");
    const bob = await signUpUser(auth, "bob@example.com");
    await optOut(auth, alice.user.id, "comment.created", "email");

    for (const userId of [alice.user.id, bob.user.id]) {
      await auth.api.notify({
        body: { userId, type: "comment.created", title: "Hi" },
      });
    }
    await auth.api.notify({
      body: { userId: alice.user.id, type: "security.new_login", title: "x" },
    });
    expect(await auth.api.processDeliveries({})).toMatchObject({
      sent: 2,
      skipped: 1,
    });
    expect(
      email.sent.map((s) => [s.user.email, s.notification.type]).sort(),
    ).toEqual([
      ["alice@example.com", "security.new_login"],
      ["bob@example.com", "comment.created"],
    ]);
  });

  it("skips a delayed email when the user opts out of email before it is due", async () => {
    const { email, options } = setup();
    const auth = createTestAuth(options);
    const alice = await signUpUser(auth, "alice@example.com");
    // alice is in the app, so the email waits 15 minutes
    await auth.api.unreadCount({ headers: alice.headers, query: {} });

    await auth.api.notify({
      body: {
        userId: alice.user.id,
        type: "billing.payment_failed",
        title: "Payment failed",
      },
    });
    expect(await auth.api.processDeliveries({})).toMatchObject({ sent: 0 });
    await optOut(auth, alice.user.id, "billing.payment_failed", "email");
    advance(15 * MINUTE);

    expect(await auth.api.processDeliveries({})).toMatchObject({
      sent: 0,
      skipped: 1,
    });
    expect(email.sent).toHaveLength(0);
    expect((await rows(auth)).deliveries).toMatchObject([
      { status: "skipped", detail: "preference" },
    ]);
  });

  it("skips a delayed email when the user turns the type off in-app before it is due", async () => {
    const { email, options } = setup();
    const auth = createTestAuth(options);
    const alice = await signUpUser(auth, "alice@example.com");
    await auth.api.unreadCount({ headers: alice.headers, query: {} });

    await auth.api.notify({
      body: {
        userId: alice.user.id,
        type: "billing.payment_failed",
        title: "Payment failed",
      },
    });
    await optOut(auth, alice.user.id, "billing.payment_failed", "inApp");
    advance(15 * MINUTE);

    expect(await auth.api.processDeliveries({})).toMatchObject({
      sent: 0,
      skipped: 1,
    });
    expect(email.sent).toHaveLength(0);
    expect((await rows(auth)).deliveries).toMatchObject([
      { status: "skipped", detail: "preference" },
    ]);
  });

  it("enforces a stored row for a type that is not in the catalog", async () => {
    const { email, options } = setup({
      routes: { "legacy.ping": [{ channel: "email" }] },
    });
    const auth = createTestAuth(options);
    const alice = await signUpUser(auth, "alice@example.com");
    await optOut(auth, alice.user.id, "legacy.ping", "email");

    await auth.api.notify({
      body: { userId: alice.user.id, type: "legacy.ping", title: "x" },
    });
    expect(await auth.api.processDeliveries({})).toMatchObject({
      skipped: 1,
    });
    expect(email.sent).toHaveLength(0);
  });
});

describe("in-app opt-out (check 5)", () => {
  async function orgOf(
    auth: ReturnType<typeof createTestAuthWithOrg>,
    members: { role: "admin" | "member" }[],
  ) {
    const owner = await signUpUser(auth, "owner@example.com");
    const org = await auth.api.createOrganization({
      headers: owner.headers,
      body: { name: "Acme", slug: "acme" },
    });
    const users = [];
    for (const [i, { role }] of members.entries()) {
      const user = await signUpUser(auth, `member${i}@example.com`);
      await auth.api.addMember({
        body: { userId: user.user.id, organizationId: org!.id, role },
      });
      users.push(user.user);
    }
    return { owner: owner.user, orgId: org!.id, users };
  }

  it("creates nothing for an opted-out single user, and still notifies others", async () => {
    const { email, options } = setup();
    const auth = createTestAuth(options);
    const alice = await signUpUser(auth, "alice@example.com");
    const bob = await signUpUser(auth, "bob@example.com");
    await optOut(auth, alice.user.id, "comment.created", "inApp");

    const off = await auth.api.notify({
      body: { userId: alice.user.id, type: "comment.created", title: "Hi" },
    });
    const on = await auth.api.notify({
      body: { userId: bob.user.id, type: "comment.created", title: "Hi" },
    });
    expect(off.count).toBe(0);
    expect(on.count).toBe(1);
    expect(await auth.api.processDeliveries({})).toMatchObject({ sent: 1 });

    const { notifications, deliveries } = await rows(auth);
    expect(notifications.map((n) => n.userId)).toEqual([bob.user.id]);
    expect(deliveries.map((d) => d.userId)).toEqual([bob.user.id]);
    expect(email.sent.map((s) => s.user.email)).toEqual(["bob@example.com"]);
  });

  it("creates nothing for an opted-out member addressed by userId in an org", async () => {
    const { options } = setup();
    const auth = createTestAuthWithOrg(options);
    const { orgId, users } = await orgOf(auth, [{ role: "member" }]);
    const [member] = users;
    await optOut(auth, member!.id, "comment.created", "inApp");

    const res = await auth.api.notify({
      body: {
        organizationId: orgId,
        userId: member!.id,
        type: "comment.created",
        title: "Hi",
      },
    });
    expect(res.count).toBe(0);
    expect(await rows(auth)).toEqual({ notifications: [], deliveries: [] });
  });

  it("leaves an opted-out member out of an org fan-out", async () => {
    const { email, options } = setup();
    const auth = createTestAuthWithOrg(options);
    const { owner, orgId, users } = await orgOf(auth, [
      { role: "member" },
      { role: "member" },
    ]);
    const [m0, m1] = users;
    await optOut(auth, m0!.id, "comment.created", "inApp");

    const res = await auth.api.notify({
      body: { organizationId: orgId, type: "comment.created", title: "Hi" },
    });
    expect(res.count).toBe(2);
    await auth.api.processDeliveries({});

    const { notifications, deliveries } = await rows(auth);
    const expected = [owner.id, m1!.id].sort();
    expect(notifications.map((n) => n.userId).sort()).toEqual(expected);
    expect(deliveries.map((d) => d.userId).sort()).toEqual(expected);
    expect(email.sent).toHaveLength(2);
  });

  it("leaves an opted-out member out of a roles fan-out", async () => {
    const { options } = setup();
    const auth = createTestAuthWithOrg(options);
    const { orgId, users } = await orgOf(auth, [
      { role: "admin" },
      { role: "admin" },
      { role: "member" },
    ]);
    const [a0, a1] = users;
    await optOut(auth, a0!.id, "comment.created", "inApp");

    const res = await auth.api.notify({
      body: {
        organizationId: orgId,
        roles: ["admin"],
        type: "comment.created",
        title: "Hi",
      },
    });
    expect(res.count).toBe(1);
    const { notifications, deliveries } = await rows(auth);
    expect(notifications.map((n) => n.userId)).toEqual([a1!.id]);
    expect(deliveries.map((d) => d.userId)).toEqual([a1!.id]);
  });

  it("returns an empty result, not an error, when every recipient opted out", async () => {
    const { options } = setup();
    const auth = createTestAuthWithOrg(options);
    const { owner, orgId } = await orgOf(auth, []);
    await optOut(auth, owner.id, "comment.created", "inApp");

    const res = await auth.api.notify({
      body: { organizationId: orgId, type: "comment.created", title: "Hi" },
    });
    expect(res).toMatchObject({ count: 0, notifications: [] });
  });
});

describe("required types (check 6)", () => {
  it("ignores inserted opt-out rows for a required type", async () => {
    const { email, options } = setup();
    const auth = createTestAuthWithOrg(options);
    const alice = await signUpUser(auth, "alice@example.com");
    await optOut(auth, alice.user.id, "security.new_login", "inApp");
    await optOut(auth, alice.user.id, "security.new_login", "email");

    const res = await auth.api.notify({
      body: {
        userId: alice.user.id,
        type: "security.new_login",
        title: "New sign-in",
      },
    });
    expect(res.count).toBe(1);
    expect(await auth.api.processDeliveries({})).toMatchObject({
      sent: 1,
      skipped: 0,
    });
    expect(email.sent.map((s) => s.user.email)).toEqual(["alice@example.com"]);
  });

  it("ignores in-app opt-outs for a required type in an org fan-out", async () => {
    const { options } = setup();
    const auth = createTestAuthWithOrg(options);
    const owner = await signUpUser(auth, "owner@example.com");
    const org = await auth.api.createOrganization({
      headers: owner.headers,
      body: { name: "Acme", slug: "acme" },
    });
    await optOut(auth, owner.user.id, "security.new_login", "inApp");

    const res = await auth.api.notify({
      body: { organizationId: org!.id, type: "security.new_login", title: "x" },
    });
    expect(res.count).toBe(1);
  });

  it("still lets shouldDeliver skip a required type", async () => {
    const { email, options } = setup({ shouldDeliver: () => false });
    const auth = createTestAuth(options);
    const alice = await signUpUser(auth, "alice@example.com");

    await auth.api.notify({
      body: { userId: alice.user.id, type: "security.new_login", title: "x" },
    });
    expect(await auth.api.processDeliveries({})).toMatchObject({
      skipped: 1,
    });
    expect(email.sent).toHaveLength(0);
    expect((await rows(auth)).deliveries).toMatchObject([
      { status: "skipped", detail: "opted out" },
    ]);
  });

  it("checks preferences before shouldDeliver", async () => {
    // both would skip; the detail says which one did
    const { options } = setup({ shouldDeliver: () => false });
    const auth = createTestAuth(options);
    const alice = await signUpUser(auth, "alice@example.com");
    await optOut(auth, alice.user.id, "comment.created", "email");

    await auth.api.notify({
      body: { userId: alice.user.id, type: "comment.created", title: "x" },
    });
    await auth.api.processDeliveries({});
    expect((await rows(auth)).deliveries).toMatchObject([
      { status: "skipped", detail: "preference" },
    ]);
  });
});

describe("without types", () => {
  it("notifies and delivers without touching a preference table", async () => {
    const email = fakeChannel();
    const auth = createTestAuth({
      channels: { email: email.channel },
      routes: { "*": [{ channel: "email" }] },
    });
    const alice = await signUpUser(auth, "alice@example.com");

    const res = await auth.api.notify({
      body: { userId: alice.user.id, type: "comment.created", title: "Hi" },
    });
    expect(res.count).toBe(1);
    expect(await auth.api.processDeliveries({})).toMatchObject({ sent: 1 });
  });
});
