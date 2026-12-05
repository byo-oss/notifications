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

export function useNotificationPreferences(client: PreferencesFetchClient) {
  const [data, setData] = useState<NotificationPreferencesData | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<unknown>(null);

  const clientRef = useRef(client);
  clientRef.current = client;
  const mountedRef = useRef(true);
  const dataRef = useRef(data);
  dataRef.current = data;

  useEffect(() => {
    mountedRef.current = true;
    let cancelled = false;
    clientRef.current
      .getNotificationPreferences()
      .then((res) => {
        if (cancelled) return;
        if (res.data) setData(res.data);
        else setError(() => res.error);
      })
      .catch((reason: unknown) => {
        if (!cancelled) setError(() => reason);
      })
      .finally(() => {
        if (!cancelled) setIsLoading(false);
      });
    return () => {
      cancelled = true;
      mountedRef.current = false;
    };
  }, []);

  /**
   * Turns one type on or off on one channel. The change shows at once and is
   * rolled back, with `error` set, when the server refuses it. Never throws.
   * Turning a retired entry's channel on clears its stored opt-out.
   */
  const set = useCallback(
    async (type: string, channel: string, enabled: boolean) => {
      const previous = dataRef.current?.types.find((t) => t.type === type)
        ?.channels[channel]?.enabled;
      setData((current) =>
        current ? setCell(current, type, channel, enabled) : current,
      );
      setError(null);
      try {
        const res = await clientRef.current.setNotificationPreference({
          type,
          channel,
          enabled,
        });
        if (res.error) throw res.error;
      } catch (reason) {
        if (!mountedRef.current) return;
        setError(() => reason);
        setData((current) =>
          current && previous !== undefined
            ? setCell(current, type, channel, previous)
            : current,
        );
      }
    },
    [],
  );

  return { data, isLoading, error, set };
}
