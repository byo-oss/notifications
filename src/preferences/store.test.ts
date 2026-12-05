import { getAuthTables } from "@better-auth/core/db";
import type { AuthContext } from "better-auth";
import { describe, expect, it } from "vitest";
import { inbox } from "../index";
import { createTestAuth, signUpUser } from "../test-utils";
import {
  findInAppOptOuts,
  listPreferenceRows,
  optOut,
  prefetchOptOuts,
  resetPreference,
} from "./store";

const types = [
  { type: "comment.created", label: "New comments" },
  { type: "invoice.paid", label: "Invoice paid" },
];

async function setup() {
  const auth = createTestAuth({ types });
  const ctx = (await auth.$context) as unknown as AuthContext;
  const rows = () =>
    ctx.adapter.findMany<{ userId: string; type: string; channel: string }>({
      model: "notificationPreference",
      limit: 10_000,
    });
  // the memory adapter enforces no foreign key or unique index, so rows can
  // be written for made-up users and written twice
  const insert = (userId: string, type: string, channel: string) =>
    ctx.adapter.create({
      model: "notificationPreference",
      data: { userId, type, channel, createdAt: new Date() },
    });
  return { auth, ctx, rows, insert };
}

const withAdapter = <C extends { adapter: object }>(
  ctx: C,
  overrides: Record<string, unknown>,
) => ({ ...ctx, adapter: { ...ctx.adapter, ...overrides } }) as C;

const duplicateKey = () =>
  Object.assign(
    new Error(
      'duplicate key value violates unique constraint "notificationPreference_user_type_channel_uidx"',
    ),
    { code: "23505" },
  );

describe("notificationPreference schema", () => {
  it("declares a unique (userId, type, channel) index when types is set", () => {
    const tables = getAuthTables({ plugins: [inbox({ types })] });
    expect(tables.notificationPreference?.indexes).toEqual([
      {
        name: "notificationPreference_user_type_channel_uidx",
        fields: ["userId", "type", "channel"],
        unique: true,
      },
    ]);
    expect(tables.notificationPreference?.fields.userId?.references).toEqual({
      model: "user",
      field: "id",
      onDelete: "cascade",
    });
  });

  it("adds no table without types, or with an empty list", () => {
    expect(
      getAuthTables({ plugins: [inbox()] }).notificationPreference,
    ).toBeUndefined();
    expect(
      getAuthTables({ plugins: [inbox({ types: [] })] }).notificationPreference,
    ).toBeUndefined();
  });

  it("renames the table with the schema option, and ignores that rename without types", () => {
    const schema = {
      notificationPreference: { modelName: "notification_opt_out" },
    };
    const renamed = getAuthTables({ plugins: [inbox({ types, schema })] });
    expect(renamed.notificationPreference?.modelName).toBe(
      "notification_opt_out",
    );
    const without = getAuthTables({ plugins: [inbox({ schema })] });
    expect(without.notificationPreference).toBeUndefined();
    // one instance's rename doesn't leak into the next
    expect(
      getAuthTables({ plugins: [inbox({ types })] }).notificationPreference
        ?.modelName,
    ).toBe("notificationPreference");
  });
});

describe("optOut", () => {
  it("stores one row per tuple, however often it's called", async () => {
    const { auth, ctx, rows } = await setup();
    const alice = await signUpUser(auth, "alice@example.com");
    const tuple = {
      userId: alice.user.id,
      type: "comment.created",
      channel: "inApp",
    };
    await optOut(ctx, tuple);
    await optOut(ctx, tuple);
    expect(await rows()).toEqual([expect.objectContaining(tuple)]);
  });

  it("treats a duplicate-key error as success when a concurrent write won", async () => {
    const { auth, ctx, rows, insert } = await setup();
    const alice = await signUpUser(auth, "alice@example.com");
    const tuple = {
      userId: alice.user.id,
      type: "comment.created",
      channel: "inApp",
    };
    // the other request's row, not yet visible to the first read
    await insert(tuple.userId, tuple.type, tuple.channel);
    let misses = 1;
    const raced = withAdapter(ctx, {
      findOne: async (args: { model: string }) =>
        args.model === "notificationPreference" && misses-- > 0
          ? null
          : ctx.adapter.findOne(args as never),
      create: async () => {
        throw duplicateKey();
      },
    });
    await expect(optOut(raced, tuple)).resolves.toBeUndefined();
    expect(await rows()).toHaveLength(1);
  });

  it("rethrows a create failure when no row exists", async () => {
    const { auth, ctx, rows } = await setup();
    const alice = await signUpUser(auth, "alice@example.com");
    const broken = withAdapter(ctx, {
      findOne: async () => null,
      create: async () => {
        throw duplicateKey();
      },
    });
    await expect(
      optOut(broken, {
        userId: alice.user.id,
        type: "comment.created",
        channel: "inApp",
      }),
    ).rejects.toThrow(/duplicate key/);
    expect(await rows()).toHaveLength(0);
  });
});

describe("resetPreference", () => {
  it("removes every duplicate of the tuple and nothing else", async () => {
    const { ctx, rows, insert } = await setup();
    await insert("user-1", "comment.created", "email");
    await insert("user-1", "comment.created", "email");
    await insert("user-1", "comment.created", "inApp");
    await insert("user-2", "comment.created", "email");

    await resetPreference(ctx.adapter, {
      userId: "user-1",
      type: "comment.created",
      channel: "email",
    });

    expect(
      (await rows()).map((r) => `${r.userId} ${r.type} ${r.channel}`).sort(),
    ).toEqual(["user-1 comment.created inApp", "user-2 comment.created email"]);
  });
});

describe("listPreferenceRows", () => {
  it("returns all of one user's rows past the first page, and only theirs", async () => {
    const { ctx, insert } = await setup();
    for (let i = 0; i < 1005; i++) await insert("user-1", `type.${i}`, "email");
    await insert("user-2", "type.0", "email");

    const list = await listPreferenceRows(ctx.adapter, "user-1");

    expect(list).toHaveLength(1005);
    expect(new Set(list.map((r) => r.type)).size).toBe(1005);
    expect(list[0]).toEqual({ type: expect.any(String), channel: "email" });
  });
});

describe("findInAppOptOuts", () => {
  it("returns the users with an inApp row for that type, across query chunks", async () => {
    const { ctx, insert } = await setup();
    const userIds = Array.from({ length: 200 }, (_, i) => `user-${i}`);
    // more ids than one `in` chunk holds, opted out on either side of the split
    await insert("user-3", "comment.created", "inApp");
    await insert("user-150", "comment.created", "inApp");
    // these don't count: another channel, another type, a user not asked about
    await insert("user-4", "comment.created", "email");
    await insert("user-5", "invoice.paid", "inApp");
    await insert("user-999", "comment.created", "inApp");

    const optedOut = await findInAppOptOuts(
      ctx.adapter,
      "comment.created",
      userIds,
    );

    expect([...optedOut].sort()).toEqual(["user-150", "user-3"]);
    expect(await findInAppOptOuts(ctx.adapter, "comment.created", [])).toEqual(
      new Set(),
    );
  });
});

describe("prefetchOptOuts", () => {
  it("maps each user to their type and channel pairs", async () => {
    const { ctx, insert } = await setup();
    await insert("user-1", "comment.created", "email");
    await insert("user-1", "invoice.paid", "inApp");
    await insert("user-2", "comment.created", "push");
    await insert("user-3", "comment.created", "email");

    const optOuts = await prefetchOptOuts(ctx.adapter, [
      "user-1",
      "user-2",
      "user-4",
    ]);

    expect(optOuts).toEqual(
      new Map([
        [
          "user-1",
          new Set(["comment.created\u0000email", "invoice.paid\u0000inApp"]),
        ],
        ["user-2", new Set(["comment.created\u0000push"])],
      ]),
    );
  });
});
