import { useCallback, useEffect, useRef, useState } from "react";

type ChannelState = { enabled: boolean; effective: boolean };

export type NotificationPreferenceType = {
  type: string;
  label: string;
  description?: string;
  category?: string;
  required: boolean;
  requiredReason?: string;
  retired?: true;
  channels: Record<string, ChannelState>;
};

export type NotificationPreferencesData = {
  channels: string[];
  types: NotificationPreferenceType[];
};

/** The slice of the better-auth client (with `inboxClient()`) the hook calls. */
export type PreferencesFetchClient = {
  getNotificationPreferences: () => Promise<{
    data: NotificationPreferencesData | null;
    error: unknown;
  }>;
  setNotificationPreference: (input: {
    type: string;
    channel: string;
    enabled: boolean;
  }) => Promise<{ data: unknown; error: unknown }>;
};

/** `effective` follows the server's rule: required, or enabled with in-app on. */
const withEffective = (
  entry: NotificationPreferenceType,
): NotificationPreferenceType => {
  const inAppOn = entry.channels.inApp?.enabled ?? true;
  const channels: Record<string, ChannelState> = {};
  for (const [channel, state] of Object.entries(entry.channels)) {
    channels[channel] = {
      enabled: state.enabled,
      effective:
        entry.required || (state.enabled && (channel === "inApp" || inAppOn)),
    };
  }
  return { ...entry, channels };
};

const setCell = (
  data: NotificationPreferencesData,
  type: string,
  channel: string,
  enabled: boolean,
): NotificationPreferencesData => ({
  ...data,
  types: data.types.map((entry) =>
    entry.type === type && entry.channels[channel]
      ? withEffective({
          ...entry,
          channels: {
            ...entry.channels,
            [channel]: { enabled, effective: false },
          },
        })
      : entry,
  ),
});

export type UseNotificationPreferencesOptions = {
  /** Refetch when the tab becomes visible again, unless a save is in flight. @default true */
  refreshOnFocus?: boolean;
};

export function useNotificationPreferences(
  client: PreferencesFetchClient,
  options: UseNotificationPreferencesOptions = {},
) {
  const { refreshOnFocus = true } = options;
  const [data, setData] = useState<NotificationPreferencesData | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<unknown>(null);

  const clientRef = useRef(client);
  clientRef.current = client;
  const mountedRef = useRef(true);
  // Writes to one cell run in order: the server's off is two round trips and
  // its on is one, so overlapping requests can land out of order.
  const queues = useRef(new Map<string, Promise<void>>());
  const pending = useRef(0);
  const failed = useRef(false);
  const errorRef = useRef<unknown>(null);

  const load = useCallback(async (initial: boolean) => {
    try {
      const res = await clientRef.current.getNotificationPreferences();
      if (!mountedRef.current) return;
      if (res.data) setData(res.data);
      else setError(() => res.error);
    } catch (reason) {
      if (mountedRef.current) setError(() => reason);
    } finally {
      if (initial && mountedRef.current) setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    void load(true);
    return () => {
      mountedRef.current = false;
    };
  }, [load]);

  useEffect(() => {
    if (!refreshOnFocus) return;
    const onVisible = () => {
      if (document.visibilityState === "visible" && pending.current === 0) {
        void load(false);
      }
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [refreshOnFocus, load]);

  /**
   * Turns one type on or off on one channel. The change shows at once. When
   * the server refuses it, `error` is set and, once every queued save has
   * settled, the server's state is fetched again: the screen then shows what
   * is stored, whatever order the saves failed in. Never throws.
   * Turning a retired entry's channel on clears its stored opt-out.
   */
  const set = useCallback(
    (type: string, channel: string, enabled: boolean): Promise<void> => {
      setData((current) =>
        current ? setCell(current, type, channel, enabled) : current,
      );
      setError(null);
      const key = `${type}|${channel}`;
      pending.current += 1;
      const run = (queues.current.get(key) ?? Promise.resolve()).then(
        async () => {
          try {
            const res = await clientRef.current.setNotificationPreference({
              type,
              channel,
              enabled,
            });
            if (res.error) throw res.error;
          } catch (reason) {
            failed.current = true;
            errorRef.current = reason;
            if (mountedRef.current) setError(() => reason);
          }
        },
      );
      queues.current.set(key, run);
      return run.then(async () => {
        pending.current -= 1;
        if (queues.current.get(key) === run) queues.current.delete(key);
        if (pending.current === 0 && failed.current) {
          failed.current = false;
          const reason = errorRef.current;
          await load(false);
          if (mountedRef.current) setError(() => reason);
        }
      });
    },
    [load],
  );

  return { data, isLoading, error, set };
}
