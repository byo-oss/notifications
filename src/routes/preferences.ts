import { getCurrentAdapter } from "better-auth";
import {
  APIError,
  createAuthEndpoint,
  sessionMiddleware,
} from "better-auth/api";
import * as z from "zod";
import { channelsFor } from "../catalog";
import type { ResolvedDeliveryOptions } from "../delivery";
import { INBOX_ERROR_CODES } from "../error-codes";
import {
  listPreferenceRows,
  optOut,
  resetPreference,
} from "../preferences/store";

type ChannelState = { enabled: boolean; effective: boolean };

const setBodySchema = z.object({
  type: z.string(),
  channel: z.string(),
  enabled: z.boolean(),
});

const requirePreferences = (options: ResolvedDeliveryOptions) => {
  if (!options.preferences) {
    throw APIError.from("BAD_REQUEST", INBOX_ERROR_CODES.PREFERENCES_DISABLED);
  }
};

export const getNotificationPreferences = (options: ResolvedDeliveryOptions) =>
  createAuthEndpoint(
    "/inbox/preferences",
    { method: "GET", use: [sessionMiddleware] },
    async (ctx) => {
      requirePreferences(options);
      const adapter = await getCurrentAdapter(ctx.context.adapter);
      const rows = await listPreferenceRows(
        adapter,
        ctx.context.session.user.id,
      );
      const optedOut = new Set(rows.map((r) => `${r.type}\u0000${r.channel}`));

      const channels = new Set<string>(["inApp"]);
      const types = [...options.catalog.values()].map((entry) => {
        const typeChannels = channelsFor(options, entry.type);
        for (const channel of typeChannels) channels.add(channel);
        const enabledOf = (channel: string) =>
          entry.required || !optedOut.has(`${entry.type}\u0000${channel}`);
        const inAppEnabled = enabledOf("inApp");
        const states: Record<string, ChannelState> = {};
        for (const channel of typeChannels) {
          const enabled = enabledOf(channel);
          states[channel] = {
            enabled,
            effective:
              entry.required ||
              (enabled && (channel === "inApp" || inAppEnabled)),
          };
        }
        return {
          type: entry.type,
          label: entry.label,
          description: entry.description,
          category: entry.category,
          required: entry.required,
          requiredReason: entry.requiredReason,
          channels: states,
        };
      });

      const retired = new Map<string, Record<string, ChannelState>>();
      for (const { type, channel } of rows) {
        if (options.catalog.has(type)) continue;
        const states = retired.get(type) ?? {};
        states[channel] = { enabled: false, effective: false };
        retired.set(type, states);
      }

      return {
        channels: [...channels],
        types: [
          ...types,
          ...[...retired].map(([type, states]) => ({
            type,
            label: type,
            required: false,
            retired: true as const,
            channels: states,
          })),
        ],
      };
    },
  );

export const setNotificationPreference = (options: ResolvedDeliveryOptions) =>
  createAuthEndpoint(
    "/inbox/preferences/set",
    { method: "POST", body: setBodySchema, use: [sessionMiddleware] },
    async (ctx) => {
      requirePreferences(options);
      const { type, channel, enabled } = ctx.body;
      const tuple = { userId: ctx.context.session.user.id, type, channel };
      const adapter = await getCurrentAdapter(ctx.context.adapter);
      const entry = options.catalog.get(type);

      if (!entry) {
        // the one allowed change on an uncatalogued type: clearing a stored row
        const stored =
          enabled &&
          (await listPreferenceRows(adapter, tuple.userId)).some(
            (row) => row.type === type && row.channel === channel,
          );
        if (!stored) {
          throw APIError.from(
            "BAD_REQUEST",
            INBOX_ERROR_CODES.UNKNOWN_NOTIFICATION_TYPE,
          );
        }
        await resetPreference(adapter, tuple);
        return { type, channel, enabled: true };
      }
      if (entry.required) {
        throw APIError.from(
          "BAD_REQUEST",
          INBOX_ERROR_CODES.REQUIRED_NOTIFICATION_TYPE,
        );
      }
      if (!channelsFor(options, type).includes(channel)) {
        throw APIError.from("BAD_REQUEST", INBOX_ERROR_CODES.UNKNOWN_CHANNEL);
      }
      // reset joins a caller's transaction; optOut writes on the base adapter so a
      // concurrent duplicate can't abort that transaction (it re-reads instead)
      if (enabled) await resetPreference(adapter, tuple);
      else await optOut(ctx.context, tuple);
      return { type, channel, enabled };
    },
  );
