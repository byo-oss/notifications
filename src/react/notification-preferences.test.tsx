// @vitest-environment happy-dom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NotificationPreferences } from "./notification-preferences";
import type {
  NotificationPreferencesData,
  PreferencesFetchClient,
} from "./use-notification-preferences";

const on = { enabled: true, effective: true };

const fixture = (): NotificationPreferencesData => ({
  channels: ["inApp", "email"],
  types: [
    {
      type: "comment",
      label: "Comments",
      category: "social",
      required: false,
      channels: { inApp: { ...on }, email: { ...on } },
    },
    {
      type: "security",
      label: "Security alerts",
      category: "account",
      required: true,
      requiredReason: "Needed to protect your account",
      channels: { inApp: { ...on }, email: { ...on } },
    },
    {
      type: "old-digest",
      label: "old-digest",
      required: false,
      retired: true,
      channels: { email: { enabled: false, effective: false } },
    },
  ],
});

function makeClient(
  data = fixture(),
  set: PreferencesFetchClient["setNotificationPreference"] = vi
    .fn()
    .mockResolvedValue({ data: {}, error: null }),
) {
  const client: PreferencesFetchClient = {
    getNotificationPreferences: vi
      .fn()
      .mockResolvedValue({ data, error: null }),
    setNotificationPreference: set,
  };
  return client;
}

const box = (name: string) => screen.getByRole("checkbox", { name });

describe("NotificationPreferences", () => {
  afterEach(cleanup);

  it("toggles call the client and show at once", async () => {
    const client = makeClient();
    render(<NotificationPreferences client={client} />);
    const email = await screen.findByRole("checkbox", {
      name: "Comments: Email",
    });
    fireEvent.click(email);
    expect((email as HTMLInputElement).checked).toBe(false);
    expect(client.setNotificationPreference).toHaveBeenCalledWith({
      type: "comment",
      channel: "email",
      enabled: false,
    });
  });

  it("locks required types and shows the reason", async () => {
    render(<NotificationPreferences client={makeClient()} />);
    await screen.findByText("Security alerts");
    expect((box("Security alerts: In-app") as HTMLInputElement).disabled).toBe(
      true,
    );
    expect((box("Security alerts: Email") as HTMLInputElement).disabled).toBe(
      true,
    );
    expect(
      screen.getByText(/Required: Needed to protect your account/),
    ).toBeTruthy();
  });

  it("in-app off disables and de-emphasises other channels; back on restores them", async () => {
    render(<NotificationPreferences client={makeClient()} />);
    const inApp = (await screen.findByRole("checkbox", {
      name: "Comments: In-app",
    })) as HTMLInputElement;
    const email = box("Comments: Email") as HTMLInputElement;
    fireEvent.click(inApp);
    expect(email.disabled).toBe(true);
    expect(email.closest("td")?.getAttribute("data-effective")).toBe("false");
    expect(inApp.disabled).toBe(false);
    expect(screen.getByText(/stops this notification/)).toBeTruthy();
    expect(email.getAttribute("aria-describedby")).toBeTruthy();
    fireEvent.click(inApp);
    expect(email.disabled).toBe(false);
    expect(email.closest("td")?.getAttribute("data-effective")).toBe("true");
  });

  it("a retired entry can be reset", async () => {
    const client = makeClient();
    render(<NotificationPreferences client={client} />);
    await screen.findByText("Not in the catalog");
    fireEvent.click(screen.getByRole("button", { name: "Reset: old-digest" }));
    expect(client.setNotificationPreference).toHaveBeenCalledWith({
      type: "old-digest",
      channel: "email",
      enabled: true,
    });
    await waitFor(() =>
      expect(screen.queryByText("Not in the catalog")).toBeNull(),
    );
  });

  it("rolls back and announces a failed save", async () => {
    const client = makeClient(
      fixture(),
      vi.fn().mockResolvedValue({ data: null, error: { message: "nope" } }),
    );
    render(<NotificationPreferences client={client} />);
    const email = (await screen.findByRole("checkbox", {
      name: "Comments: Email",
    })) as HTMLInputElement;
    fireEvent.click(email);
    await waitFor(() => expect(email.checked).toBe(true));
    expect(screen.getByRole("status").textContent).toMatch(/Couldn’t save/);
  });

  it("rolls back when the request rejects", async () => {
    const client = makeClient(
      fixture(),
      vi.fn().mockRejectedValue(new Error("offline")),
    );
    render(<NotificationPreferences client={client} />);
    const email = (await screen.findByRole("checkbox", {
      name: "Comments: Email",
    })) as HTMLInputElement;
    fireEvent.click(email);
    await waitFor(() => expect(email.checked).toBe(true));
    expect(screen.getByRole("status").textContent).toMatch(/Couldn’t save/);
  });

  it("applies label overrides and class names", async () => {
    const { container } = render(
      <NotificationPreferences
        client={makeClient()}
        labels={{
          typeLabel: (type) => (type === "comment" ? "Replies" : undefined),
          categoryLabel: (c) => (c === "social" ? "People" : undefined),
          channel: (c) => (c === "email" ? "Mail" : "App"),
          required: "Locked",
        }}
        classNames={{
          root: "r-root",
          group: "r-group",
          row: "r-row",
          cell: "r-cell",
        }}
      />,
    );
    await screen.findByText("People");
    expect(box("Replies: Mail")).toBeTruthy();
    expect(screen.getByText(/Locked: Needed/)).toBeTruthy();
    expect(
      container.querySelector(".r-root .r-group .r-row .r-cell"),
    ).toBeTruthy();
  });

  it("renderRow replaces a row", async () => {
    render(
      <NotificationPreferences
        client={makeClient()}
        renderRow={(entry, def) =>
          entry.type === "comment" ? (
            <tr key="x">
              <td>custom {entry.type}</td>
            </tr>
          ) : (
            def
          )
        }
      />,
    );
    await screen.findByText("custom comment");
    expect(
      screen.queryByRole("checkbox", { name: "Comments: Email" }),
    ).toBeNull();
    expect(box("Security alerts: Email")).toBeTruthy();
  });

  it("announces a load failure", async () => {
    const client: PreferencesFetchClient = {
      getNotificationPreferences: vi
        .fn()
        .mockResolvedValue({ data: null, error: { message: "x" } }),
      setNotificationPreference: vi.fn(),
    };
    render(<NotificationPreferences client={client} />);
    await waitFor(() =>
      expect(screen.getByRole("status").textContent).toMatch(/Couldn’t load/),
    );
  });
});
