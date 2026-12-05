import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DeliveryContext, InboxChannel } from "./delivery";
import type { inbox } from "./index";
import { createTestAuth, signUpUser } from "./test-utils";
import { markAway } from "./testing";

function setup() {
  const sent: DeliveryContext[] = [];
  const channel = {
    deliver: vi.fn(async (ctx: DeliveryContext) => {
      sent.push(ctx);
    }),
  } satisfies InboxChannel;
  const auth = createTestAuth({
    channels: { email: channel },
    routes: {
      "billing.payment_failed": [
        { channel: "email", ifUnreadAfter: { minutes: 15 } },
      ],
    },
  } satisfies Parameters<typeof inbox>[0]);
  return { auth, sent };
}

const notify = (auth: ReturnType<typeof setup>["auth"], userId: string) =>
  auth.api.notify({
    body: { userId, type: "billing.payment_failed", title: "Payment failed" },
  });

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-10-19T12:00:00Z"));
});
afterEach(() => vi.useRealTimers());

describe("markAway", () => {
  it("sends an email scheduled after it on the next sweep", async () => {
    const { auth, sent } = setup();
    const alice = await signUpUser(auth, "alice@example.com");
    await auth.api.unreadCount({ headers: alice.headers, query: {} });
    await notify(auth, alice.user.id);
    expect(await auth.api.processDeliveries({})).toMatchObject({ sent: 0 });

    await markAway(auth, alice.user.id);
    await notify(auth, alice.user.id);
    expect(await auth.api.processDeliveries({})).toMatchObject({ sent: 1 });
    expect(sent).toHaveLength(1);
  });

  it("does nothing for a user with no presence row", async () => {
    const { auth } = setup();
    const alice = await signUpUser(auth, "alice@example.com");
    await expect(markAway(auth, alice.user.id)).resolves.toBeUndefined();
  });
});
