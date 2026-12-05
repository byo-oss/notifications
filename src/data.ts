import {
  type AuthContext,
  type DBTransactionAdapter,
  getCurrentAdapter,
  type Where,
} from "better-auth";
import { createAuthMiddleware, isAPIError } from "better-auth/api";
import { findManyIn, IN_CHUNK } from "./adapter";
import type {
  Notification,
  NotificationDelivery,
  NotificationPreference,
} from "./schema";

/**
 * Any better-auth instance (your `auth`). Loose on purpose: a typed instance's
 * `$context` doesn't assign to the generic `AuthContext`.
 */
export type AuthWithContext = { $context: Promise<object> };

const EXPORT_LIMIT_MAX = 1000;

async function inboxContext(auth: AuthWithContext, caller: string) {
  const context = (await auth.$context) as AuthContext;
  if (!context.options.plugins?.some((plugin) => plugin.id === "inbox")) {
    throw new Error(
      `[@byo-oss/notifications] ${caller} needs the inbox plugin installed on this auth instance`,
    );
  }
  return context;
}

// inside a better-auth transaction (runWithTransaction, e.g. SCIM
// deprovisioning) this is that transaction, so our writes commit and roll back
// with the caller's; the outer adapter would wait on it, or deadlock on one
// connection
const currentAdapter = (context: AuthContext) =>
  getCurrentAdapter(context.adapter);

// deliveries go first: adapters without foreign keys (memory, MongoDB) don't
// cascade, and a delivery must never outlive its notification
async function deleteNotifications(
  adapter: DBTransactionAdapter,
  where: Where[],
) {
  let deleted = 0;
  for (;;) {
    const page = await adapter.findMany<Pick<Notification, "id">>({
      model: "notification",
      where,
      limit: IN_CHUNK,
      select: ["id"],
    });
    if (page.length === 0) return deleted;
    const ids = page.map((row) => row.id);
    await adapter.deleteMany({
      model: "notificationDelivery",
      where: [{ field: "notificationId", operator: "in", value: ids }],
    });
    const removed = await adapter.deleteMany({
      model: "notification",
      where: [{ field: "id", operator: "in", value: ids }],
    });
    // a delete that matched rows but removed none (row-level security, a
    // trigger) would otherwise loop forever
    if (removed === 0) {
      throw new Error(
        `[@byo-oss/notifications] found ${ids.length} notifications to delete but deleted none`,
      );
    }
    deleted += removed;
  }
}

/**
 * Removes everything held about a user. Foreign keys cascade this on SQL;
 * adapters without them (memory, MongoDB) rely on this running after the
 * user row is deleted.
 */
export async function deleteUserRows(
  context: AuthContext,
  userId: string,
  pushSubscriptions = false,
  preferences = false,
) {
  const adapter = await currentAdapter(context);
  await deleteNotifications(adapter, [{ field: "userId", value: userId }]);
  // deliveries carry userId too, so none can be left behind
  await adapter.deleteMany({
    model: "notificationDelivery",
    where: [{ field: "userId", value: userId }],
  });
  await adapter.deleteMany({
    model: "inboxPresence",
    where: [{ field: "userId", value: userId }],
  });
  // the table exists only with the webPush option
  if (pushSubscriptions) {
    await adapter.deleteMany({
      model: "pushSubscription",
      where: [{ field: "userId", value: userId }],
    });
  }
  // the table exists only with the types option
  if (preferences) {
    await adapter.deleteMany({
      model: "notificationPreference",
      where: [{ field: "userId", value: userId }],
    });
  }
}

// what each organization endpoint returns says whose notifications to drop
const orgCleanup: Record<string, (returned: any) => Where[] | undefined> = {
  "/organization/delete": (org) =>
    org?.id ? [{ field: "organizationId", value: org.id }] : undefined,
  "/organization/remove-member": (body) => memberWhere(body?.member),
  // leaving fires no organizationHooks, so an app couldn't wire this one itself
  "/organization/leave": (member) => memberWhere(member),
};

const memberWhere = (member: any): Where[] | undefined =>
  member?.userId && member?.organizationId
    ? [
        { field: "userId", value: member.userId },
        { field: "organizationId", value: member.organizationId },
      ]
    : undefined;

/**
 * Cleans up after the organization plugin's delete, remove-member and leave
 * endpoints. Deletes made any other way need the exported functions, and so
 * does a delete whose own organizationHooks threw: that error replaces the
 * response this hook reads.
 */
export const organizationCleanupHook = {
  matcher: (ctx: { path?: string }) => !!ctx.path && ctx.path in orgCleanup,
  handler: createAuthMiddleware(async (ctx) => {
    const returned = ctx.context.returned;
    if (!ctx.path || isAPIError(returned)) return;
    const where = orgCleanup[ctx.path]?.(returned);
    if (!where) return;
    try {
      await deleteNotifications(await currentAdapter(ctx.context), where);
    } catch (error) {
      // the org change already happened; failing the response wouldn't undo it
      ctx.context.logger.error(
        `[@byo-oss/notifications] cleanup after ${ctx.path} failed`,
        error,
      );
    }
  }),
};

/**
 * Deletes every notification (and its deliveries) stamped with this
 * organization. The plugin already does this after `/organization/delete`;
 * call it for organizations deleted any other way. Inside a better-auth
 * transaction (`runWithTransaction`) it runs in that transaction and rolls
 * back with it.
 */
export async function deleteOrganizationData(
  auth: AuthWithContext,
  organizationId: string,
): Promise<{ notifications: number }> {
  const context = await inboxContext(auth, "deleteOrganizationData");
  const adapter = await currentAdapter(context);
  const notifications = await deleteNotifications(adapter, [
    { field: "organizationId", value: organizationId },
  ]);
  return { notifications };
}

/**
 * Deletes one person's notifications (and deliveries) in one organization, for
 * when they leave it or are removed. Their other notifications stay. The
 * plugin already does this after `/organization/remove-member` and
 * `/organization/leave`. Inside a better-auth transaction
 * (`runWithTransaction`, as in SCIM deprovisioning) it runs in that
 * transaction and rolls back with it.
 */
export async function deleteMemberData(
  auth: AuthWithContext,
  { userId, organizationId }: { userId: string; organizationId: string },
): Promise<{ notifications: number }> {
  const context = await inboxContext(auth, "deleteMemberData");
  const adapter = await currentAdapter(context);
  const notifications = await deleteNotifications(adapter, [
    { field: "userId", value: userId },
    { field: "organizationId", value: organizationId },
  ]);
  return { notifications };
}

type Serialized<T> = {
  [K in keyof T]: T[K] extends Date
    ? string
    : T[K] extends Date | null | undefined
      ? string | Exclude<T[K], Date>
      : T[K];
};

export type ExportedDelivery = Serialized<NotificationDelivery>;

/** One notification as exported: the documented schema, dates as ISO strings. */
export type ExportedNotification = Serialized<Notification> & {
  /** The user's email, to match them in the tool you're moving to. */
  userEmail: string | null;
  /** Its email (or other channel) deliveries. */
  deliveries: ExportedDelivery[];
};

export type ExportNotificationsDataOptions = {
  /** Only this organization's notifications. Omit for all of them. */
  organizationId?: string;
  /** `cursor` from the previous page. Omit for the first page. */
  cursor?: string | null;
  /**
   * Notifications per page, 1 to 1000.
   * @default 500
   */
  limit?: number;
};

const serialize = <T extends object>(row: T): Serialized<T> =>
  Object.fromEntries(
    Object.entries(row).map(([key, value]) => [
      key,
      value instanceof Date ? value.toISOString() : value,
    ]),
  ) as Serialized<T>;

/**
 * The export cursor: where the last page stopped, as a `createdAt` plus the ids
 * already exported with exactly that `createdAt`. Sorting and comparing dates
 * gives the same order on every adapter, which comparing string ids doesn't
 * (the memory adapter sorts with localeCompare and compares with `>`).
 */
type ExportCursor = { t: string; ids: string[] };

const ENCODED_CURSOR = /^[A-Za-z0-9_-]+$/;

function encodeCursor(cursor: ExportCursor): string {
  const bytes = new TextEncoder().encode(JSON.stringify(cursor));
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

const timeOf = (n: Pick<Notification, "createdAt">) =>
  new Date(n.createdAt).getTime();

// the last row returned sets the position; ids already exported at that same
// createdAt (from an earlier page) stay in the list, since the window still
// holds them
function cursorAfter(
  rows: Notification[],
  from: Date | null,
  exported: Set<string>,
): ExportCursor {
  const last = timeOf(rows[rows.length - 1]!);
  const ids = rows.filter((n) => timeOf(n) === last).map((n) => n.id);
  if (from?.getTime() === last) ids.push(...exported);
  return { t: new Date(last).toISOString(), ids };
}

function decodeCursor(value: string): ExportCursor | null {
  if (!ENCODED_CURSOR.test(value)) return null;
  try {
    const binary = atob(value.replace(/-/g, "+").replace(/_/g, "/"));
    const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
    const parsed = JSON.parse(new TextDecoder().decode(bytes));
    if (
      typeof parsed?.t === "string" &&
      !Number.isNaN(Date.parse(parsed.t)) &&
      Array.isArray(parsed.ids) &&
      parsed.ids.every((id: unknown) => typeof id === "string")
    ) {
      return parsed as ExportCursor;
    }
  } catch {
    // not base64 or not JSON: the caller reports it
  }
  return null;
}

/**
 * Exports every notification (or one organization's) with its deliveries and
 * the user's email, a page at a time, as plain JSON. Server-only; for moving
 * to another tool or keeping an archive.
 *
 * Pages follow `createdAt`, and the cursor names the last row returned, so a
 * row deleted mid-export (a member leaving, say) can't make a later row skip.
 * Rows that share a `createdAt` have no fixed order between pages, but none is
 * skipped. A row inserted mid-export is picked up if its `createdAt` is at or
 * after the page you're on; one backdated behind it (an import, say) is not.
 * Presence (`inboxPresence`) isn't exported; it's a minute-level heartbeat.
 * Neither are push subscriptions (`pushSubscription`): their endpoint and keys
 * are credentials, so no export, backup or migration tool should carry them.
 * Devices subscribe again on the other side.
 *
 * A cursor from an earlier release (a bare offset) is rejected: it can't be
 * resumed without skipping rows. Start over with no cursor and keep one copy
 * of each `id`.
 */
export async function exportNotificationsData(
  auth: AuthWithContext,
  options: ExportNotificationsDataOptions = {},
): Promise<{ notifications: ExportedNotification[]; cursor: string | null }> {
  const context = await inboxContext(auth, "exportNotificationsData");
  const adapter = await currentAdapter(context);
  const fail = (message: string) =>
    new Error(`[@byo-oss/notifications] exportNotificationsData: ${message}`);
  const limit = options.limit ?? 500;
  if (!Number.isInteger(limit) || limit < 1 || limit > EXPORT_LIMIT_MAX) {
    throw fail(`limit must be an integer from 1 to ${EXPORT_LIMIT_MAX}`);
  }
  const where: Where[] = [];
  // an empty organizationId must not fall through to "every organization"
  if (options.organizationId !== undefined) {
    if (!options.organizationId) throw fail("organizationId is empty");
    where.push({ field: "organizationId", value: options.organizationId });
  }
  let after: ExportCursor | null = null;
  if (options.cursor) {
    if (/^\d+$/.test(options.cursor)) {
      throw fail(
        "cursor is an offset from an earlier release and can't be resumed safely; start over with no cursor and keep one copy of each id",
      );
    }
    after = decodeCursor(options.cursor);
    if (!after) throw fail(`invalid cursor: ${options.cursor}`);
  }
  const from = after ? new Date(after.t) : null;
  if (from) where.push({ field: "createdAt", operator: "gte", value: from });
  // ids already exported at `from` come back in the window too, so the window
  // always holds `limit + 1` rows not yet exported when that many remain
  const exported = new Set(after?.ids ?? []);
  const page = await adapter.findMany<Notification>({
    model: "notification",
    where,
    limit: limit + 1 + exported.size,
    sortBy: { field: "createdAt", direction: "asc" },
  });
  const fresh = page.filter((n) => !exported.has(n.id));
  if (fresh.length === 0) return { notifications: [], cursor: null };
  // the first `limit` unexported rows, so nothing unexported sorts before the
  // last one returned
  const rows = fresh.slice(0, limit);
  rows.sort(
    (a, b) => timeOf(a) - timeOf(b) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );

  const [users, deliveries] = await Promise.all([
    findManyIn<{ id: string; email: string }>(adapter, {
      model: "user",
      field: "id",
      values: rows.map((n) => n.userId),
      select: ["id", "email"],
    }),
    findManyIn<NotificationDelivery>(adapter, {
      model: "notificationDelivery",
      field: "notificationId",
      values: rows.map((n) => n.id),
    }),
  ]);
  const emails = new Map(users.map((user) => [user.id, user.email]));

  return {
    notifications: rows.map((notification) => ({
      ...serialize(notification),
      userEmail: emails.get(notification.userId) ?? null,
      deliveries: deliveries
        .filter((d) => d.notificationId === notification.id)
        .map(serialize),
    })),
    cursor:
      fresh.length > limit
        ? encodeCursor(cursorAfter(rows, from, exported))
        : null,
  };
}

// the catalog's types, from the inbox plugin on this auth instance; the
// notificationPreference table exists only when there are some
async function preferencesContext(auth: AuthWithContext, caller: string) {
  const context = await inboxContext(auth, caller);
  const plugin = context.options.plugins?.find((p) => p.id === "inbox") as
    | { options?: { types?: { type: string }[] } }
    | undefined;
  const types = plugin?.options?.types ?? [];
  if (types.length === 0) {
    throw new Error(
      `[@byo-oss/notifications] ${caller} needs the types option: without it there is no notificationPreference table`,
    );
  }
  return { context, types };
}

/** One opt-out as exported, with the user's email and `createdAt` as an ISO string. */
export type ExportedNotificationPreference = {
  userId: string;
  /** The user's email, to match them in the tool you're moving to. */
  userEmail: string | null;
  type: string;
  channel: string;
  createdAt: string;
};

export type ExportNotificationPreferencesDataOptions = {
  /** `cursor` from the previous page. Omit for the first page. */
  cursor?: string | null;
  /**
   * Rows per page, 1 to 1000.
   * @default 500
   */
  limit?: number;
};

/**
 * Exports every stored preference (each row is an opt-out: that user turned
 * that type off on that channel), a page at a time, with the user's email.
 * Server-only. Needs the `types` option. Preferences belong to users, not
 * organizations, so there is no per-organization export.
 *
 * Pages are an offset over `id`. A row deleted mid-export (a user turning a
 * channel back on) can shift a later row onto a page already read, so rerun
 * from the start if the data changed meanwhile.
 */
export async function exportNotificationPreferencesData(
  auth: AuthWithContext,
  options: ExportNotificationPreferencesDataOptions = {},
): Promise<{
  preferences: ExportedNotificationPreference[];
  cursor: string | null;
}> {
  const caller = "exportNotificationPreferencesData";
  const fail = (message: string) =>
    new Error(`[@byo-oss/notifications] ${caller}: ${message}`);
  const limit = options.limit ?? 500;
  if (!Number.isInteger(limit) || limit < 1 || limit > EXPORT_LIMIT_MAX) {
    throw fail(`limit must be an integer from 1 to ${EXPORT_LIMIT_MAX}`);
  }
  let offset = 0;
  if (options.cursor) {
    if (!/^\d+$/.test(options.cursor)) {
      throw fail(`invalid cursor: ${options.cursor}`);
    }
    offset = Number(options.cursor);
  }
  const { context } = await preferencesContext(auth, caller);
  const adapter = await currentAdapter(context);
  // one row past the page says whether another page follows
  const page = await adapter.findMany<NotificationPreference>({
    model: "notificationPreference",
    limit: limit + 1,
    offset,
    sortBy: { field: "id", direction: "asc" },
  });
  const rows = page.slice(0, limit);
  const users = await findManyIn<{ id: string; email: string }>(adapter, {
    model: "user",
    field: "id",
    values: rows.map((row) => row.userId),
    select: ["id", "email"],
  });
  const emails = new Map(users.map((user) => [user.id, user.email]));
  return {
    preferences: rows.map((row) => ({
      userId: row.userId,
      userEmail: emails.get(row.userId) ?? null,
      type: row.type,
      channel: row.channel,
      createdAt: new Date(row.createdAt).toISOString(),
    })),
    cursor: page.length > limit ? String(offset + limit) : null,
  };
}

/**
 * Deletes every user's stored preferences for a type that is no longer in the
 * catalog. Rows for a retired type stay in force while the type is still
 * sent; call this once you've stopped sending it. Refuses a type that is
 * still in `types`. Inside a better-auth transaction (`runWithTransaction`)
 * it runs in that transaction and rolls back with it.
 */
export async function deleteNotificationPreferences(
  auth: AuthWithContext,
  { type }: { type: string },
): Promise<{ deleted: number }> {
  const caller = "deleteNotificationPreferences";
  const { context, types } = await preferencesContext(auth, caller);
  if (!type) {
    throw new Error(`[@byo-oss/notifications] ${caller}: type is empty`);
  }
  if (types.some((entry) => entry.type === type)) {
    throw new Error(
      `[@byo-oss/notifications] ${caller}: "${type}" is in the catalog; remove it from types first`,
    );
  }
  const adapter = await currentAdapter(context);
  const deleted = await adapter.deleteMany({
    model: "notificationPreference",
    where: [{ field: "type", value: type }],
  });
  return { deleted };
}
