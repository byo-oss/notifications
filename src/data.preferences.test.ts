import { describe, expect, it } from "vitest";
import {
  deleteNotificationPreferences,
  exportNotificationPreferencesData,
  type InboxChannel,
  inbox,
} from "./index";
import { createTestAuth, signUpUser } from "./test-utils";

const types = [
  { type: "comment.created", label: "New comments" },
  { type: "invoice.paid", label: "Invoice paid" },
];

async function setup() {
  const auth = createTestAuth({ types });
  const context = await auth.$context;
  const insert = (userId: string, type: string, channel: string) =>
    context.adapter.create({
      model: "notificationPreference",
      data: { userId, type, channel, createdAt: new Date() },
    });
  const rows = () =>
    context.adapter.findMany<{ userId: string; type: string; channel: string }>(
      { model: "notificationPreference", limit: 10_000 },
    );
  return { auth, context, insert, rows };
}

describe("user delete", () => {
  it("removes the user's preference rows on an adapter without foreign keys", async () => {
    const { auth, context, insert, rows } = await setup();
    const alice = await signUpUser(auth, "alice@example.com");
    const bob = await signUpUser(auth, "bob@example.com");
    await insert(alice.user.id, "comment.created", "inApp");
    await insert(alice.user.id, "invoice.paid", "email");
    await insert(bob.user.id, "comment.created", "inApp");

    await context.internalAdapter.deleteUser(alice.user.id);

    expect(await rows()).toEqual([
      expect.objectContaining({
        userId: bob.user.id,
        type: "comment.created",
        channel: "inApp",
      }),
    ]);
  });

  it("still deletes users without types, when there is no preference table", async () => {
    const auth = createTestAuth();
    const alice = await signUpUser(auth, "alice@example.com");
    const context = await auth.$context;
    await context.internalAdapter.deleteUser(alice.user.id);
    expect(await context.internalAdapter.findUserById(alice.user.id)).toBe(
      null,
    );
  });
});

describe("exportNotificationPreferencesData", () => {
  it("pages every row by id, with userId and userEmail, including users with no notifications", async () => {
    const { auth, insert } = await setup();
    const alice = await signUpUser(auth, "alice@example.com");
    const bob = await signUpUser(auth, "bob@example.com");
    await insert(alice.user.id, "comment.created", "inApp");
    await insert(alice.user.id, "invoice.paid", "email");
    await insert(bob.user.id, "comment.created", "email");
    // a row whose user is gone (an adapter that didn't clean up) still exports
    await insert("gone-user", "comment.created", "inApp");

    const first = await exportNotificationPreferencesData(auth, { limit: 3 });
    expect(first.preferences).toHaveLength(3);
    expect(first.cursor).not.toBeNull();
    const second = await exportNotificationPreferencesData(auth, {
      limit: 3,
      cursor: first.cursor,
    });
    expect(second.cursor).toBeNull();

    const all = [...first.preferences, ...second.preferences];
    const line = (p: (typeof all)[number]) =>
      `${p.userEmail} ${p.type} ${p.channel}`;
    expect(all.map(line).sort()).toEqual([
      "alice@example.com comment.created inApp",
      "alice@example.com invoice.paid email",
      "bob@example.com comment.created email",
      "null comment.created inApp",
    ]);
    for (const row of all) {
      expect(Object.keys(row).sort()).toEqual([
        "channel",
        "createdAt",
        "type",
        "userEmail",
        "userId",
      ]);
      expect(row.userId).toEqual(expect.any(String));
      expect(new Date(row.createdAt).toISOString()).toBe(row.createdAt);
    }
    expect(all.find((p) => p.userEmail === "bob@example.com")?.userId).toBe(
      bob.user.id,
    );
  });

  it("returns an empty page and no cursor when nothing is stored", async () => {
    const { auth } = await setup();
    expect(await exportNotificationPreferencesData(auth)).toEqual({
      preferences: [],
      cursor: null,
    });
  });

  it("rejects a bad limit or cursor", async () => {
    const { auth } = await setup();
    await expect(
      exportNotificationPreferencesData(auth, { limit: 0 }),
    ).rejects.toThrow(/limit must be an integer from 1 to 1000/);
    await expect(
      exportNotificationPreferencesData(auth, { limit: 1001 }),
    ).rejects.toThrow(/limit/);
    await expect(
      exportNotificationPreferencesData(auth, { cursor: "abc" }),
    ).rejects.toThrow(/invalid cursor/);
  });

  it("explains that it needs the types option", async () => {
    await expect(
      exportNotificationPreferencesData(createTestAuth()),
    ).rejects.toThrow(/\[@byo-oss\/notifications\].*needs the types option/);
  });
});

describe("deleteNotificationPreferences", () => {
  it("deletes every user's rows for a type no longer in the catalog", async () => {
    const { auth, insert, rows } = await setup();
    await insert("user-1", "retired.type", "inApp");
    await insert("user-2", "retired.type", "email");
    await insert("user-1", "comment.created", "email");

    expect(
      await deleteNotificationPreferences(auth, { type: "retired.type" }),
    ).toEqual({ deleted: 2 });
    expect(await rows()).toEqual([
      expect.objectContaining({ userId: "user-1", type: "comment.created" }),
    ]);
  });

  it("refuses a type that is still in the catalog", async () => {
    const { auth, insert, rows } = await setup();
    await insert("user-1", "comment.created", "email");
    await expect(
      deleteNotificationPreferences(auth, { type: "comment.created" }),
    ).rejects.toThrow(/\[@byo-oss\/notifications\].*is in the catalog/);
    expect(await rows()).toHaveLength(1);
  });

  it("refuses without the types option", async () => {
    await expect(
      deleteNotificationPreferences(createTestAuth(), { type: "retired.type" }),
    ).rejects.toThrow(/\[@byo-oss\/notifications\].*needs the types option/);
  });
});

describe("wrapping the plugin to add indexes", () => {
  // the shape apps use to add their own indexes to the plugin's tables:
  // spread plugin.schema, rebuild one table with an indexes array, return it.
  // `bun run typecheck` proves the assignment; this test proves the result.
  function withIndexes(
    plugin: ReturnType<typeof inbox>,
  ): ReturnType<typeof inbox> {
    const deliveryIndexes = {
      indexes: [
        {
          name: "notificationDelivery_due_idx",
          fields: ["status", "scheduledFor"],
        },
        {
          name: "notificationDelivery_throttle_idx",
          fields: ["userId", "type", "channel", "sentAt"],
        },
      ],
    };
    const schema = plugin.schema;
    return {
      ...plugin,
      schema: {
        ...schema,
        notificationDelivery: {
          ...schema.notificationDelivery,
          ...deliveryIndexes,
        },
      },
    };
  }

  it("accepts inbox({ types }) with a typed channel and keeps both tables' indexes", () => {
    const email: InboxChannel = { deliver: async () => {} };
    const plugin = withIndexes(
      inbox({
        channels: { email },
        types: [
          {
            type: "comment.created",
            label: "New comments",
            rules: [{ channel: "email" }],
          },
        ],
      }),
    );
    const schema = plugin.schema as Record<
      string,
      { indexes?: readonly { name?: string }[] }
    >;
    expect(schema.notificationDelivery?.indexes?.map((i) => i.name)).toEqual([
      "notificationDelivery_due_idx",
      "notificationDelivery_throttle_idx",
    ]);
    expect(schema.notificationPreference?.indexes?.map((i) => i.name)).toEqual([
      "notificationPreference_user_type_channel_uidx",
    ]);
  });
});
