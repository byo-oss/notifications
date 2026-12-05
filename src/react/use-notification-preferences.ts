import { useCallback, useEffect, useMemo, useRef, useState } from "react";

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

/** What `error` came from: loading the preferences, or saving a change. */
export type NotificationPreferencesErrorKind = "load" | "save";

type Failure = {
  kind: NotificationPreferencesErrorKind;
  reason: unknown;
  /** How many saves had started when it happened. */
  afterWrites: number;
};

/** A cell's newest unsettled write, shown over the confirmed value. */
type PendingWrite = {
  type: string;
  channel: string;
  enabled: boolean;
  write: number;
};

/**
 * A refetch's job decides what its failure means. `focus` shows a load error.
 * `afterFailedSave` keeps the save error: the change is already undone locally.
 */
type LoadMode = "initial" | "focus" | "afterFailedSave";

export function useNotificationPreferences(
  client: PreferencesFetchClient,
  options: UseNotificationPreferencesOptions = {},
) {
  const { refreshOnFocus = true } = options;
  // The server's last word: the last load, plus each save it accepted since.
  const [confirmed, setConfirmed] =
    useState<NotificationPreferencesData | null>(null);
  const [pendingWrites, setPendingWrites] = useState<
    ReadonlyMap<string, PendingWrite>
  >(new Map());
  const [isLoading, setIsLoading] = useState(true);
  const [failure, setFailure] = useState<Failure | null>(null);

  const clientRef = useRef(client);
  clientRef.current = client;
  const mountedRef = useRef(true);
  // Writes to one cell run in order: the server's off is two round trips and
  // its on is one, so overlapping requests can land out of order.
  const queues = useRef(new Map<string, Promise<void>>());
  // Saves started so far. A background load that sees it move while its GET is
  // in flight drops its response: it may predate the save.
  const writes = useRef(0);
  const unsettled = useRef(0);
  const failedSinceRefetch = useRef(false);
  // Loads started, and the newest one applied: an older response never
  // overwrites a newer one (a slow first load behind a focus load).
  const loads = useRef(0);
  const appliedLoad = useRef(0);

  const load = useCallback(async (mode: LoadMode) => {
    const started = writes.current;
    loads.current += 1;
    const id = loads.current;
    let res: Awaited<
      ReturnType<PreferencesFetchClient["getNotificationPreferences"]>
    >;
    try {
      res = await clientRef.current.getNotificationPreferences();
    } catch (reason) {
      res = { data: null, error: reason };
    }
    if (!mountedRef.current) return;
    if (mode === "initial") setIsLoading(false);
    if (id < appliedLoad.current) return;
    if (mode !== "initial" && writes.current !== started) {
      // a save started meanwhile; if this load was checking a failed save,
      // check again once the new save settles
      if (mode === "afterFailedSave") {
        if (unsettled.current === 0) void load("afterFailedSave");
        else failedSinceRefetch.current = true;
      }
      return;
    }
    const { data, error } = res;
    if (data) {
      // only a success counts as applied: an older success that lands after a
      // newer failure still shows the preferences
      appliedLoad.current = id;
      setConfirmed(data);
      setFailure((current) => (current?.kind === "load" ? null : current));
    } else if (mode !== "afterFailedSave") {
      setFailure({
        kind: "load",
        reason: error ?? new Error("Load failed"),
        afterWrites: started,
      });
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    void load("initial");
    return () => {
      mountedRef.current = false;
    };
  }, [load]);

  useEffect(() => {
    if (!refreshOnFocus) return;
    const onVisible = () => {
      if (document.visibilityState === "visible" && unsettled.current === 0) {
        void load("focus");
      }
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [refreshOnFocus, load]);

  /**
   * Turns one type on or off on one channel. The change shows at once. When
   * the server refuses it, the cell goes back to the value the server last
   * confirmed and `error` is set; once every queued save has settled, the
   * preferences are fetched again. Starting another save clears that error.
   * Never throws.
   * Turning a retired entry's channel on clears its stored opt-out.
   */
  const set = useCallback(
    (type: string, channel: string, enabled: boolean): Promise<void> => {
      writes.current += 1;
      const write = writes.current;
      const key = `${type}|${channel}`;
      // a new attempt clears a shown save error, so a repeat failure changes
      // the status region and is announced again
      setFailure((current) => (current?.kind === "save" ? null : current));
      unsettled.current += 1;
      setPendingWrites((current) =>
        new Map(current).set(key, { type, channel, enabled, write }),
      );
      const run = (queues.current.get(key) ?? Promise.resolve()).then(
        async () => {
          let failed = false;
          let reason: unknown = null;
          try {
            const res = await clientRef.current.setNotificationPreference({
              type,
              channel,
              enabled,
            });
            failed = Boolean(res.error);
            reason = res.error;
          } catch (thrown) {
            failed = true;
            reason = thrown ?? new Error("Save failed");
          }
          if (!mountedRef.current) return;
          if (failed) {
            failedSinceRefetch.current = true;
            setFailure({ kind: "save", reason, afterWrites: writes.current });
          } else {
            setConfirmed((current) =>
              current ? setCell(current, type, channel, enabled) : current,
            );
            // Only a failure seen before this save started is stale.
            setFailure((current) =>
              current && current.afterWrites < write ? null : current,
            );
          }
          setPendingWrites((current) => {
            if (current.get(key)?.write !== write) return current;
            const next = new Map(current);
            next.delete(key);
            return next;
          });
        },
      );
      queues.current.set(key, run);
      return run.then(async () => {
        unsettled.current -= 1;
        if (queues.current.get(key) === run) queues.current.delete(key);
        if (unsettled.current === 0 && failedSinceRefetch.current) {
          failedSinceRefetch.current = false;
          await load("afterFailedSave");
        }
      });
    },
    [load],
  );

  const data = useMemo(() => {
    if (!confirmed) return null;
    let shown = confirmed;
    for (const { type, channel, enabled } of pendingWrites.values()) {
      shown = setCell(shown, type, channel, enabled);
    }
    return shown;
  }, [confirmed, pendingWrites]);

  return {
    data,
    isLoading,
    error: failure?.reason ?? null,
    errorKind: failure?.kind ?? null,
    set,
  };
}
