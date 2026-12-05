import type { ReactNode } from "react";
import { useEffect, useId, useRef, useState } from "react";
import { InboxPanel } from "./inbox-panel";
import { type InboxLabels, resolveLabels } from "./labels";
import type { InboxFetchClient, InboxNotification } from "./use-inbox";
import { useInbox } from "./use-inbox";

export type InboxButtonProps = {
  client: InboxFetchClient;
  onNavigate?: (href: string) => void;
  renderItem?: (notification: InboxNotification) => ReactNode;
  pollInterval?: number;
  refreshOnFocus?: boolean;
  filter?: "unread" | "all";
  organizationId?: string;
  /** classes for the wrapper around the trigger and panel */
  className?: string;
  /**
   * replaces the trigger's default look (size, shape, colors), e.g. shadcn's
   * `buttonVariants({ variant: "ghost", size: "icon" })`. The trigger keeps
   * `relative` so the unread badge stays anchored.
   */
  buttonClassName?: string;
  /** Replace any of the English strings. */
  labels?: Partial<InboxLabels>;
};

const DEFAULT_BUTTON_CLASS =
  "inline-flex size-9 items-center justify-center rounded-md text-foreground hover:bg-accent";

export function InboxButton({
  client,
  onNavigate,
  renderItem,
  pollInterval,
  refreshOnFocus,
  filter,
  organizationId,
  className,
  buttonClassName,
  labels: labelOverrides,
}: InboxButtonProps) {
  const labels = resolveLabels(labelOverrides);
  const [view, setView] = useState<"unread" | "all">("unread");
  // a filter prop locks the panel to that list; without one, the tabs choose
  // what to fetch, so the unread tab is a real page of unread rows
  const locked = filter !== undefined;
  const effectiveFilter = locked ? filter : view;
  const inbox = useInbox(client, {
    ...(pollInterval !== undefined ? { pollInterval } : {}),
    ...(refreshOnFocus !== undefined ? { refreshOnFocus } : {}),
    filter: effectiveFilter,
    ...(organizationId !== undefined ? { organizationId } : {}),
  });
  const [open, setOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const countId = useId();

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: MouseEvent) => {
      if (!containerRef.current?.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: refresh only when the panel opens, not when inbox.refresh changes identity
  useEffect(() => {
    // always fetch: opening the bell is a deliberate look, so it must show what
    // arrived since mount. A refresh already in flight is shared, not doubled.
    if (open) void inbox.refresh();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- refresh only when opening
  }, [open]);

  return (
    <div
      ref={containerRef}
      className={`relative inline-block ${className ?? ""}`}
    >
      <button
        type="button"
        ref={triggerRef}
        aria-label={labels.notifications}
        aria-describedby={countId}
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
        className={`relative ${buttonClassName ?? DEFAULT_BUTTON_CLASS}`}
      >
        <svg
          aria-hidden
          width="18"
          height="18"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9" />
          <path d="M10.3 21a1.94 1.94 0 0 0 3.4 0" />
        </svg>
        {inbox.unreadCount > 0 ? (
          <span className="absolute -right-0.5 -top-0.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-primary px-1 text-[10px] font-medium text-primary-foreground">
            {labels.badge(inbox.unreadCount)}
          </span>
        ) : null}
      </button>
      {/* outside the button, so its accessible name stays the label alone;
          the bell points at it as its description */}
      <span id={countId} className="sr-only" aria-live="polite">
        {inbox.unreadCount > 0 ? labels.unreadCount(inbox.unreadCount) : ""}
      </span>

      {open ? (
        <div className="absolute right-0 z-50 mt-2">
          <InboxPanel
            inbox={inbox}
            onNavigate={onNavigate}
            renderItem={renderItem}
            labels={labels}
            {...(locked ? {} : { view, onViewChange: setView })}
          />
        </div>
      ) : null}
    </div>
  );
}
