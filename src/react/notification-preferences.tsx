import type { ReactNode } from "react";
import { useId } from "react";
import {
  type NotificationPreferenceType,
  type PreferencesFetchClient,
  useNotificationPreferences,
} from "./use-notification-preferences";

/** Every user-facing string in the component. Override any of them with `labels`. */
export type NotificationPreferencesLabels = {
  /** The accessible name of the whole section. */
  title: string;
  loading: string;
  /** Announced when saving a change failed (and the change was undone). */
  saveError: string;
  loadError: string;
  /** Shown on a type that can't be turned off. */
  required: string;
  /** Group for types with no category. */
  uncategorized: string;
  /** Group for stored preferences whose type left the catalog. */
  retiredGroup: string;
  reset: string;
  /** Note on cells that are disabled because in-app is off. */
  inAppOffNote: string;
  /** Column and checkbox name for a channel. */
  channel: (channel: string) => string;
  /** Override the catalog's label for a type. */
  typeLabel?: (type: string) => string | undefined;
  /** Override a category's heading. */
  categoryLabel?: (category: string) => string | undefined;
};

export const defaultNotificationPreferencesLabels: NotificationPreferencesLabels =
  {
    title: "Notification preferences",
    loading: "Loading preferences",
    saveError: "Couldn’t save that change. It was undone.",
    loadError: "Couldn’t load your preferences.",
    required: "Required",
    uncategorized: "Other",
    retiredGroup: "Not in the catalog",
    reset: "Reset",
    inAppOffNote:
      "Turning in-app off stops this notification on every channel.",
    channel: (channel) =>
      channel === "inApp"
        ? "In-app"
        : channel.charAt(0).toUpperCase() + channel.slice(1),
  };

export type NotificationPreferencesClassNames = {
  root?: string;
  group?: string;
  row?: string;
  cell?: string;
};

export type NotificationPreferencesProps = {
  client: PreferencesFetchClient;
  labels?: Partial<NotificationPreferencesLabels>;
  /**
   * Replace a row. Receives the entry and the default `<tr>`; return a `<tr>`
   * (it sits in the group's table body).
   */
  renderRow?: (
    entry: NotificationPreferenceType,
    defaultRow: ReactNode,
  ) => ReactNode;
  classNames?: NotificationPreferencesClassNames;
};

const join = (...parts: (string | undefined)[]) =>
  parts.filter(Boolean).join(" ");

export function NotificationPreferences({
  client,
  labels: overrides,
  renderRow,
  classNames = {},
}: NotificationPreferencesProps) {
  const labels = { ...defaultNotificationPreferencesLabels, ...overrides };
  const { data, isLoading, error, set } = useNotificationPreferences(client);
  const baseId = useId();

  const typeName = (entry: NotificationPreferenceType) =>
    labels.typeLabel?.(entry.type) ?? entry.label;

  const live = (
    <div role="status" aria-live="polite" className="sr-only">
      {error ? (data ? labels.saveError : labels.loadError) : ""}
    </div>
  );

  if (!data) {
    return (
      <section
        aria-label={labels.title}
        className={join("text-foreground", classNames.root)}
      >
        {isLoading ? (
          <p className="text-sm text-muted-foreground">{labels.loading}</p>
        ) : null}
        {live}
      </section>
    );
  }

  const catalogued = data.types.filter((t) => !t.retired);
  const retired = data.types.filter(
    (t) =>
      t.retired && Object.values(t.channels).some((state) => !state.enabled),
  );

  const groups = new Map<string, NotificationPreferenceType[]>();
  for (const entry of catalogued) {
    const key = entry.category ?? "";
    groups.set(key, [...(groups.get(key) ?? []), entry]);
  }

  const row = (entry: NotificationPreferenceType) => {
    const name = typeName(entry);
    const inAppOn = entry.channels.inApp?.enabled ?? true;
    const noteId = `${baseId}-${entry.type}-note`;
    const defaultRow = (
      <tr
        key={entry.type}
        className={join("border-t border-border", classNames.row)}
      >
        <th scope="row" className="py-2 pr-4 text-left font-normal">
          <div className="text-sm font-medium">{name}</div>
          {entry.description ? (
            <div className="text-xs text-muted-foreground">
              {entry.description}
            </div>
          ) : null}
          {entry.required ? (
            <div className="text-xs text-muted-foreground">
              {labels.required}
              {entry.requiredReason ? `: ${entry.requiredReason}` : ""}
            </div>
          ) : null}
          {!inAppOn && !entry.required ? (
            <div id={noteId} className="text-xs text-muted-foreground">
              {labels.inAppOffNote}
            </div>
          ) : null}
        </th>
        {data.channels.map((channel) => {
          const state = entry.channels[channel];
          if (!state) {
            return (
              <td key={channel} className={join("px-2", classNames.cell)} />
            );
          }
          const blockedByInApp =
            !entry.required && channel !== "inApp" && !inAppOn;
          return (
            <td
              key={channel}
              data-effective={state.effective ? "true" : "false"}
              className={join(
                "px-2 text-center",
                state.effective ? undefined : "opacity-60",
                classNames.cell,
              )}
            >
              <input
                type="checkbox"
                aria-label={`${name}: ${labels.channel(channel)}`}
                aria-describedby={blockedByInApp ? noteId : undefined}
                checked={state.enabled}
                disabled={entry.required || blockedByInApp}
                onChange={(event) =>
                  void set(entry.type, channel, event.currentTarget.checked)
                }
              />
            </td>
          );
        })}
      </tr>
    );
    return renderRow ? renderRow(entry, defaultRow) : defaultRow;
  };

  const head = (
    <thead>
      <tr>
        <th scope="col" className="sr-only">
          {labels.title}
        </th>
        {data.channels.map((channel) => (
          <th
            key={channel}
            scope="col"
            className="px-2 text-center text-xs font-medium text-muted-foreground"
          >
            {labels.channel(channel)}
          </th>
        ))}
      </tr>
    </thead>
  );

  return (
    <section
      aria-label={labels.title}
      className={join("text-foreground", classNames.root)}
    >
      {[...groups].map(([category, entries]) => (
        <div key={category} className={join("mb-6", classNames.group)}>
          <h3 className="mb-2 text-sm font-semibold">
            {category
              ? (labels.categoryLabel?.(category) ?? category)
              : labels.uncategorized}
          </h3>
          <table className="w-full">
            {head}
            <tbody>{entries.map(row)}</tbody>
          </table>
        </div>
      ))}
      {retired.length > 0 ? (
        <div className={join("mb-6", classNames.group)}>
          <h3 className="mb-2 text-sm font-semibold">{labels.retiredGroup}</h3>
          <ul>
            {retired.map((entry) => (
              <li
                key={entry.type}
                className={join(
                  "flex items-center justify-between border-t border-border py-2",
                  classNames.row,
                )}
              >
                <span className="text-sm">{typeName(entry)}</span>
                <button
                  type="button"
                  aria-label={`${labels.reset}: ${typeName(entry)}`}
                  className={join(
                    "rounded-md px-2 py-1 text-sm hover:bg-accent",
                    classNames.cell,
                  )}
                  onClick={() => {
                    for (const [channel, state] of Object.entries(
                      entry.channels,
                    )) {
                      if (!state.enabled) void set(entry.type, channel, true);
                    }
                  }}
                >
                  {labels.reset}
                </button>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {live}
    </section>
  );
}
