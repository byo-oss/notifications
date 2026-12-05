import type { DeliveryRule, ResolvedDeliveryOptions } from "./delivery";

/** The MySQL key length for the unique index over a type or channel name. */
export const MAX_NAME_LENGTH = 191;

/**
 * One notification type the app can send. `rules` are its default delivery
 * rules; `routes[type]` overrides them. Omitted or `[]` means in-app only.
 */
export type NotificationTypeEntry<C extends string = string> = {
  type: string;
  label: string;
  description?: string;
  category?: string;
  required?: boolean;
  requiredReason?: string;
  rules?: DeliveryRule<NoInfer<C> | "push">[];
};

export type ResolvedTypeEntry = {
  type: string;
  label: string;
  description?: string;
  category?: string;
  required: boolean;
  requiredReason?: string;
  /** The merged result: `routes[type]`, else the entry's own rules. */
  rules: DeliveryRule[];
};

const PREFIX = "[@byo-oss/notifications]";

/**
 * Validates the catalog and merges each entry's rules with `routes` (D-2).
 * `routes["*"]` never applies to a catalog type.
 */
export const resolveCatalog = (
  types: readonly NotificationTypeEntry<string>[],
  routes: Record<string, DeliveryRule[]>,
  channels: Record<string, unknown>,
): Map<string, ResolvedTypeEntry> => {
  const catalog = new Map<string, ResolvedTypeEntry>();
  for (const entry of types) {
    const { type } = entry;
    if (catalog.has(type)) {
      throw new Error(`${PREFIX} types lists "${type}" more than once`);
    }
    if (type === "*") {
      throw new Error(
        `${PREFIX} types["*"] is reserved: "*" is the routes fallback, not a notification type`,
      );
    }
    if (type.startsWith("notifications.")) {
      throw new Error(
        `${PREFIX} types["${type}"] uses a reserved type: types starting with "notifications." are the plugin's own events`,
      );
    }
    if (type.length > MAX_NAME_LENGTH) {
      throw new Error(
        `${PREFIX} type "${type.slice(0, 40)}..." is longer than ${MAX_NAME_LENGTH} characters`,
      );
    }
    const rules = (routes[type] ?? entry.rules ?? []) as DeliveryRule[];
    const seen = new Set<string>();
    for (const rule of rules) {
      if (!Object.hasOwn(channels, rule.channel)) {
        throw new Error(
          rule.channel === "push"
            ? `${PREFIX} types["${type}"] uses channel "push", which needs the webPush option`
            : `${PREFIX} types["${type}"] uses channel "${rule.channel}", which is not in channels`,
        );
      }
      if (seen.has(rule.channel)) {
        throw new Error(
          `${PREFIX} types["${type}"] lists channel "${rule.channel}" more than once`,
        );
      }
      seen.add(rule.channel);
    }
    catalog.set(type, {
      type,
      label: entry.label,
      description: entry.description,
      category: entry.category,
      required: entry.required ?? false,
      requiredReason: entry.requiredReason,
      rules,
    });
  }
  return catalog;
};

/** Delivery rules for a type: its catalog rules, else `routes[type]`, else `routes["*"]`. */
export const rulesFor = (
  options: Pick<ResolvedDeliveryOptions, "catalog" | "routes">,
  type: string,
): DeliveryRule[] => {
  const entry = options.catalog.get(type);
  if (entry) return entry.rules;
  return options.routes[type] ?? options.routes["*"] ?? [];
};

// init rejects a type listing one channel twice, so this lookup is unambiguous
export const ruleFor = (
  options: Pick<ResolvedDeliveryOptions, "catalog" | "routes">,
  type: string,
  channel: string,
): DeliveryRule | undefined =>
  rulesFor(options, type).find((rule) => rule.channel === channel);

/** `"inApp"` first, then the channels of the type's merged rules. */
export const channelsFor = (
  options: Pick<ResolvedDeliveryOptions, "catalog" | "routes">,
  type: string,
): string[] => ["inApp", ...rulesFor(options, type).map((r) => r.channel)];
