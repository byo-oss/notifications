import type { AuthContext, DBTransactionAdapter, Where } from "better-auth";
import { findManyIn } from "../adapter";
import type { NotificationPreference } from "../schema";

// The notificationPreference table holds opt-outs only: a row means the user
// turned that type off on that channel, and no row means on. It exists only
// when inbox({ types }) is set.

const MODEL = "notificationPreference";
const PAGE = 1000;

type Tuple = { userId: string; type: string; channel: string };

const tupleWhere = ({ userId, type, channel }: Tuple): Where[] => [
  { field: "userId", value: userId },
  { field: "type", value: type },
  { field: "channel", value: channel },
];

/** The ids among `userIds` that turned `type` off in the in-app inbox. */
export async function findInAppOptOuts(
  adapter: DBTransactionAdapter,
  type: string,
  userIds: string[],
): Promise<Set<string>> {
  const rows = await findManyIn<Pick<NotificationPreference, "id" | "userId">>(
    adapter,
    {
      model: MODEL,
      field: "userId",
      values: userIds,
      where: [
        { field: "type", value: type },
        { field: "channel", value: "inApp" },
      ],
      select: ["id", "userId"],
    },
  );
  return new Set(rows.map((row) => row.userId));
}

/**
 * Every opt-out of each of `userIds`, as userId to a set of
 * `${type}\u0000${channel}`. Users with none have no entry.
 */
export async function prefetchOptOuts(
  adapter: DBTransactionAdapter,
  userIds: string[],
): Promise<Map<string, Set<string>>> {
  const rows = await findManyIn<
    Pick<NotificationPreference, "id" | "userId" | "type" | "channel">
  >(adapter, {
    model: MODEL,
    field: "userId",
    values: userIds,
    select: ["id", "userId", "type", "channel"],
  });
  const optOuts = new Map<string, Set<string>>();
  for (const row of rows) {
    let keys = optOuts.get(row.userId);
    if (!keys) {
      keys = new Set();
      optOuts.set(row.userId, keys);
    }
    keys.add(`${row.type}\u0000${row.channel}`);
  }
  return optOuts;
}

/** All of one user's opt-outs. */
export async function listPreferenceRows(
  adapter: DBTransactionAdapter,
  userId: string,
): Promise<{ type: string; channel: string }[]> {
  const rows: { type: string; channel: string }[] = [];
  for (let offset = 0; ; offset += PAGE) {
    const page = await adapter.findMany<
      Pick<NotificationPreference, "id" | "type" | "channel">
    >({
      model: MODEL,
      where: [{ field: "userId", value: userId }],
      limit: PAGE,
      offset,
      sortBy: { field: "id", direction: "asc" },
      select: ["id", "type", "channel"],
    });
    rows.push(...page.map(({ type, channel }) => ({ type, channel })));
    if (page.length < PAGE) return rows;
  }
}

/**
 * Turns `type` off on `channel` for the user. Takes the endpoint context, as
 * touchPresence does. Idempotent: an existing row is left alone, and a create
 * that fails because a concurrent request already wrote the row counts as
 * success.
 */
export async function optOut(
  ctx: Pick<AuthContext, "adapter">,
  tuple: Tuple,
): Promise<void> {
  const find = () =>
    ctx.adapter.findOne<Pick<NotificationPreference, "id">>({
      model: MODEL,
      where: tupleWhere(tuple),
    });
  if (await find()) return;
  try {
    await ctx.adapter.create({
      model: MODEL,
      data: {
        userId: tuple.userId,
        type: tuple.type,
        channel: tuple.channel,
        createdAt: new Date(),
      },
    });
  } catch (error) {
    // the unique index rejected a row another request wrote first
    if (!(await find())) throw error;
  }
}

/**
 * Turns `type` back on on `channel` for the user by deleting every matching
 * row, so duplicates on adapters without the unique index can't survive.
 */
export async function resetPreference(
  adapter: DBTransactionAdapter,
  tuple: Tuple,
): Promise<void> {
  await adapter.deleteMany({ model: MODEL, where: tupleWhere(tuple) });
}
