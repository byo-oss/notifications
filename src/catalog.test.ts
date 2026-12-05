import { describe, expect, it, vi } from "vitest";
import { channelsFor, resolveCatalog, ruleFor, rulesFor } from "./catalog";
import type { DeliveryContext, DeliveryRule, InboxChannel } from "./delivery";
import { inbox } from "./index";
import { createTestAuth, signUpUser } from "./test-utils";

function fakeChannel() {
  const sent: DeliveryContext[] = [];
  const channel = {
    deliver: vi.fn(async (ctx: DeliveryContext) => {
      sent.push(ctx);
    }),
  } satisfies InboxChannel;
  return { channel, sent };
}

// rules are loosely typed so a test can name a channel the app doesn't have
const entry = (type: string, rules?: DeliveryRule[]): any => ({
  type,
  label: type,
  rules,
});

describe("catalog validation at creation", () => {
  const email = fakeChannel().channel;

  it("rejects a type listed twice", () => {
    expect(() => inbox({ types: [entry("a"), entry("a")] })).toThrow(
      /\[@byo-oss\/notifications\].*"a" more than once/,
    );
  });

  it("rejects a type starting with notifications.", () => {
    expect(() => inbox({ types: [entry("notifications.read")] })).toThrow(
      /\[@byo-oss\/notifications\].*reserved/,
    );
  });

  it('rejects the type "*"', () => {
    expect(() => inbox({ types: [entry("*")] })).toThrow(
      /\[@byo-oss\/notifications\].*"\*"/,
    );
  });

  it("rejects a rule naming an unknown channel", () => {
    expect(() =>
      inbox({
        channels: { email },
        types: [entry("a", [{ channel: "sms" as "email" }])],
      }),
    ).toThrow(/\[@byo-oss\/notifications\].*"sms".*not in channels/);
  });

  it("rejects a channel listed twice in one type's rules", () => {
    expect(() =>
      inbox({
        channels: { email },
        types: [entry("a", [{ channel: "email" }, { channel: "email" }])],
      }),
    ).toThrow(/\[@byo-oss\/notifications\].*"email" more than once/);
  });

  it("rejects a duplicate channel that comes from a routes override", () => {
    expect(() =>
      inbox({
        channels: { email },
        routes: { a: [{ channel: "email" }, { channel: "email" }] },
        types: [entry("a")],
      }),
    ).toThrow(/more than once/);
  });

  it("rejects a type longer than 191 characters and accepts 191", () => {
    expect(() => inbox({ types: [entry("a".repeat(192))] })).toThrow(
      /\[@byo-oss\/notifications\].*191/,
    );
    expect(() => inbox({ types: [entry("a".repeat(191))] })).not.toThrow();
  });

  it("rejects a channel name longer than 191 characters", () => {
    expect(() =>
      inbox({ channels: { ["c".repeat(192)]: email }, types: [entry("a")] }),
    ).toThrow(/\[@byo-oss\/notifications\].*191/);
  });

  it("reserves the channel name inApp only when types is non-empty", () => {
    const channels = { inApp: email };
    expect(() => inbox({ channels, types: [entry("a")] })).toThrow(
      /\[@byo-oss\/notifications\].*inApp.*reserved/,
    );
    expect(() => inbox({ channels })).not.toThrow();
    expect(() => inbox({ channels, types: [] })).not.toThrow();
  });
});

describe("merging catalog rules with routes", () => {
  const channels = { email: {}, sms: {} };
  const resolve = (
    types: unknown[],
    routes: Record<string, DeliveryRule[]> = {},
  ) => {
    const catalog = resolveCatalog(types as never, routes, channels);
    return { catalog, routes };
  };

  it('rules: [] and omitted rules beat routes["*"]; "*" still covers uncatalogued types', () => {
    const o = resolve([entry("empty", []), entry("omitted")], {
      "*": [{ channel: "email" }],
    });
    expect(rulesFor(o, "empty")).toEqual([]);
    expect(rulesFor(o, "omitted")).toEqual([]);
    expect(rulesFor(o, "other")).toEqual([{ channel: "email" }]);
  });

  it("routes[type] overrides the catalog entry's rules", () => {
    const o = resolve([entry("a", [{ channel: "email" }])], {
      a: [{ channel: "sms" }],
    });
    expect(rulesFor(o, "a")).toEqual([{ channel: "sms" }]);
    expect(ruleFor(o, "a", "email")).toBeUndefined();
  });

  it("channelsFor lists inApp first, then the merged rule channels in order", () => {
    const o = resolve(
      [entry("a", [{ channel: "sms" }, { channel: "email" }]), entry("b")],
      { c: [{ channel: "email" }] },
    );
    expect(channelsFor(o, "a")).toEqual(["inApp", "sms", "email"]);
    expect(channelsFor(o, "b")).toEqual(["inApp"]);
    expect(channelsFor(o, "c")).toEqual(["inApp", "email"]);
    expect(channelsFor(o, "unknown")).toEqual(["inApp"]);
  });
});

describe("catalog rules at send time", () => {
  it("honours a catalog throttle through notify and processDeliveries", async () => {
    const email = fakeChannel();
    const auth = createTestAuth({
      channels: { email: email.channel },
      types: [
        entry("run.failed", [{ channel: "email", throttle: { hours: 1 } }]),
      ],
    });
    const alice = await signUpUser(auth, "alice@example.com");
    for (const title of ["a", "b", "c"]) {
      await auth.api.notify({
        body: { userId: alice.user.id, type: "run.failed", title },
      });
    }
    expect(await auth.api.processDeliveries({})).toMatchObject({
      sent: 1,
      skipped: 2,
    });
    expect(email.sent).toHaveLength(1);
  });

  it('a catalog entry with rules: [] sends no email even with routes["*"]', async () => {
    const email = fakeChannel();
    const auth = createTestAuth({
      channels: { email: email.channel },
      routes: { "*": [{ channel: "email" }] },
      types: [entry("quiet", []), entry("loud", [{ channel: "email" }])],
    });
    const alice = await signUpUser(auth, "alice@example.com");
    for (const type of ["quiet", "loud", "uncatalogued"]) {
      await auth.api.notify({
        body: { userId: alice.user.id, type, title: type },
      });
    }
    await auth.api.processDeliveries({});
    expect(email.sent.map((s) => s.notification.type).sort()).toEqual([
      "loud",
      "uncatalogued",
    ]);
  });
});
