// @vitest-environment happy-dom
import {
  act,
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

const comment = (data: NotificationPreferencesData) => {
  const entry = data.types[0];
  if (!entry?.channels.email || !entry.channels.inApp)
    throw new Error("fixture");
  return entry as typeof entry & {
    channels: { email: { enabled: boolean }; inApp: { enabled: boolean } };
  };
};

const box = (name: string) => screen.getByRole("checkbox", { name });

const returnToTab = () => {
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    get: () => "visible",
  });
  document.dispatchEvent(new Event("visibilitychange"));
};

/** Lets every settled promise's callbacks, and the renders they cause, run. */
const flush = () => act(async () => {});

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
    await waitFor(() =>
      expect(client.setNotificationPreference).toHaveBeenCalledWith({
        type: "comment",
        channel: "email",
        enabled: false,
      }),
    );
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
    await waitFor(() =>
      expect(client.setNotificationPreference).toHaveBeenCalledWith({
        type: "old-digest",
        channel: "email",
        enabled: true,
      }),
    );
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

  it("turns email off and back on", async () => {
    const client = makeClient();
    render(<NotificationPreferences client={client} />);
    const email = (await screen.findByRole("checkbox", {
      name: "Comments: Email",
    })) as HTMLInputElement;
    fireEvent.click(email);
    expect(email.checked).toBe(false);
    fireEvent.click(email);
    expect(email.checked).toBe(true);
    await waitFor(() =>
      expect(client.setNotificationPreference).toHaveBeenCalledTimes(2),
    );
    expect(client.setNotificationPreference).toHaveBeenLastCalledWith({
      type: "comment",
      channel: "email",
      enabled: true,
    });
  });

  it("runs quick toggles on one cell in order", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const set = vi
      .fn()
      .mockImplementationOnce(async () => {
        await gate;
        return { data: {}, error: null };
      })
      .mockResolvedValue({ data: {}, error: null });
    render(<NotificationPreferences client={makeClient(fixture(), set)} />);
    const email = await screen.findByRole("checkbox", {
      name: "Comments: Email",
    });
    fireEvent.click(email);
    fireEvent.click(email);
    await Promise.resolve();
    expect(set).toHaveBeenCalledTimes(1);
    release();
    await waitFor(() => expect(set).toHaveBeenCalledTimes(2));
    expect(set.mock.calls.map(([input]) => input.enabled)).toEqual([
      false,
      true,
    ]);
  });

  it("matches the server after two quick toggles where the first fails", async () => {
    // Server: comment/email starts on. The off fails; the on succeeds, so it
    // stays on. A rollback to a value captured before the toggles would show off.
    const server = { email: true };
    const set = vi
      .fn()
      .mockImplementationOnce(async () => ({
        data: null,
        error: { message: "nope" },
      }))
      .mockImplementation(async (input: { enabled: boolean }) => {
        server.email = input.enabled;
        return { data: {}, error: null };
      });
    const client: PreferencesFetchClient = {
      getNotificationPreferences: vi.fn().mockImplementation(async () => {
        const data = fixture();
        comment(data).channels.email.enabled = server.email;
        return { data, error: null };
      }),
      setNotificationPreference: set,
    };
    render(<NotificationPreferences client={client} />);
    const email = (await screen.findByRole("checkbox", {
      name: "Comments: Email",
    })) as HTMLInputElement;
    fireEvent.click(email); // off, fails
    fireEvent.click(email); // on, succeeds
    await waitFor(() => expect(set).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(screen.getByRole("status").textContent).toMatch(/Couldn’t save/),
    );
    expect(server.email).toBe(true);
    expect(email.checked).toBe(true);
  });

  it("matches the server when every quick toggle fails", async () => {
    const set = vi
      .fn()
      .mockResolvedValue({ data: null, error: { message: "x" } });
    render(<NotificationPreferences client={makeClient(fixture(), set)} />);
    const email = (await screen.findByRole("checkbox", {
      name: "Comments: Email",
    })) as HTMLInputElement;
    fireEvent.click(email);
    fireEvent.click(email);
    fireEvent.click(email); // optimistic state ends off
    await waitFor(() => expect(set).toHaveBeenCalledTimes(3));
    await waitFor(() =>
      expect(screen.getByRole("status").textContent).toMatch(/Couldn’t save/),
    );
    // Server still has email on.
    expect(email.checked).toBe(true);
  });

  it("shows a save error and a load error to sighted users", async () => {
    const saving = makeClient(
      fixture(),
      vi.fn().mockResolvedValue({ data: null, error: { message: "x" } }),
    );
    render(<NotificationPreferences client={saving} />);
    fireEvent.click(
      await screen.findByRole("checkbox", { name: "Comments: Email" }),
    );
    const saveStatus = await screen.findByText(/Couldn’t save/);
    expect(saveStatus.className).not.toMatch(/sr-only/);
    cleanup();

    const client: PreferencesFetchClient = {
      getNotificationPreferences: vi
        .fn()
        .mockResolvedValue({ data: null, error: { message: "x" } }),
      setNotificationPreference: vi.fn(),
    };
    render(<NotificationPreferences client={client} />);
    const status = await screen.findByText(/Couldn’t load/);
    expect(status.className).not.toMatch(/sr-only/);
  });

  it("undoes a failed save when the refetch fails too", async () => {
    // Offline: the save and the refetch after it both fail.
    const get = vi
      .fn()
      .mockResolvedValueOnce({ data: fixture(), error: null })
      .mockRejectedValue(new Error("offline"));
    const client: PreferencesFetchClient = {
      getNotificationPreferences: get,
      setNotificationPreference: vi
        .fn()
        .mockRejectedValue(new Error("offline")),
    };
    render(<NotificationPreferences client={client} />);
    const email = (await screen.findByRole("checkbox", {
      name: "Comments: Email",
    })) as HTMLInputElement;
    fireEvent.click(email);
    await waitFor(() => expect(get).toHaveBeenCalledTimes(2));
    await flush();
    expect(email.checked).toBe(true);
    expect(screen.getByRole("status").textContent).toMatch(/Couldn’t save/);
  });

  it("keeps a click made while a focus refetch is in flight", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const get = vi
      .fn()
      .mockResolvedValueOnce({ data: fixture(), error: null })
      .mockImplementationOnce(async () => {
        await gate;
        return { data: fixture(), error: null }; // read before the click: email on
      });
    const set = vi.fn().mockResolvedValue({ data: {}, error: null });
    render(
      <NotificationPreferences
        client={{
          getNotificationPreferences: get,
          setNotificationPreference: set,
        }}
      />,
    );
    const email = (await screen.findByRole("checkbox", {
      name: "Comments: Email",
    })) as HTMLInputElement;
    returnToTab();
    expect(get).toHaveBeenCalledTimes(2);
    fireEvent.click(email);
    await waitFor(() => expect(set).toHaveBeenCalledTimes(1));
    await flush(); // the save has landed
    release();
    await flush(); // the stale read has landed
    expect(email.checked).toBe(false);
  });

  it("clears the save error once a later save succeeds", async () => {
    const get = vi.fn().mockResolvedValue({ data: fixture(), error: null });
    const set = vi
      .fn()
      .mockResolvedValueOnce({ data: null, error: { message: "nope" } })
      .mockResolvedValue({ data: {}, error: null });
    render(
      <NotificationPreferences
        client={{
          getNotificationPreferences: get,
          setNotificationPreference: set,
        }}
      />,
    );
    const email = (await screen.findByRole("checkbox", {
      name: "Comments: Email",
    })) as HTMLInputElement;
    fireEvent.click(email);
    await waitFor(() => expect(get).toHaveBeenCalledTimes(2));
    await flush();
    expect(screen.getByRole("status").textContent).toMatch(/Couldn’t save/);
    fireEvent.click(email);
    await waitFor(() => expect(set).toHaveBeenCalledTimes(2));
    await flush();
    expect(email.checked).toBe(false);
    expect(screen.getByRole("status").textContent).toBe("");
  });

  it("announces a repeat save failure again", async () => {
    const get = vi.fn().mockResolvedValue({ data: fixture(), error: null });
    const set = vi.fn().mockRejectedValue(new Error("offline"));
    render(
      <NotificationPreferences
        client={{
          getNotificationPreferences: get,
          setNotificationPreference: set,
        }}
      />,
    );
    const email = (await screen.findByRole("checkbox", {
      name: "Comments: Email",
    })) as HTMLInputElement;
    const status = screen.getByRole("status");
    fireEvent.click(email);
    await waitFor(() => expect(get).toHaveBeenCalledTimes(2));
    await flush();
    expect(status.textContent).toMatch(/Couldn’t save/);
    // the retry clears the message, so the second failure changes the region
    fireEvent.click(email);
    expect(status.textContent).toBe("");
    await waitFor(() => expect(get).toHaveBeenCalledTimes(3));
    await flush();
    expect(status.textContent).toMatch(/Couldn’t save/);
    expect(email.checked).toBe(true);
  });

  it("never lets a slow first load overwrite a newer focus load and a save", async () => {
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const get = vi
      .fn()
      .mockImplementationOnce(async () => {
        await firstGate;
        return { data: fixture(), error: null }; // read before the click
      })
      .mockResolvedValue({ data: fixture(), error: null });
    const set = vi.fn().mockResolvedValue({ data: {}, error: null });
    render(
      <NotificationPreferences
        client={{
          getNotificationPreferences: get,
          setNotificationPreference: set,
        }}
      />,
    );
    returnToTab(); // the focus load lands first and renders the table
    const email = (await screen.findByRole("checkbox", {
      name: "Comments: Email",
    })) as HTMLInputElement;
    fireEvent.click(email);
    await waitFor(() => expect(set).toHaveBeenCalledTimes(1));
    await flush();
    releaseFirst();
    await flush();
    expect(email.checked).toBe(false);
  });

  it("shows a slow first load that succeeds after a newer focus load failed", async () => {
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const get = vi
      .fn()
      .mockImplementationOnce(async () => {
        await firstGate;
        return { data: fixture(), error: null };
      })
      .mockRejectedValue(new Error("offline"));
    render(
      <NotificationPreferences
        client={{
          getNotificationPreferences: get,
          setNotificationPreference: vi.fn(),
        }}
      />,
    );
    returnToTab(); // the focus load fails first and shows the load error
    await waitFor(() => expect(get).toHaveBeenCalledTimes(2));
    await flush();
    expect(screen.getByRole("status").textContent).toMatch(/Couldn’t load/);
    releaseFirst();
    expect(
      await screen.findByRole("checkbox", { name: "Comments: Email" }),
    ).toBeTruthy();
    expect(screen.getByRole("status").textContent).toBe("");
  });

  it("checks again after a save that the refetch was dropped for", async () => {
    // the first save reports failure; a click lands while the check runs, so
    // that check is dropped and has to run again once the new save settles
    let releaseCheck!: () => void;
    const checkGate = new Promise<void>((resolve) => {
      releaseCheck = resolve;
    });
    const get = vi
      .fn()
      .mockResolvedValueOnce({ data: fixture(), error: null })
      .mockImplementationOnce(async () => {
        await checkGate;
        return { data: fixture(), error: null };
      })
      .mockResolvedValue({ data: fixture(), error: null });
    const set = vi
      .fn()
      .mockResolvedValueOnce({ data: null, error: { message: "timeout" } })
      .mockResolvedValue({ data: {}, error: null });
    render(
      <NotificationPreferences
        client={{
          getNotificationPreferences: get,
          setNotificationPreference: set,
        }}
      />,
    );
    const email = (await screen.findByRole("checkbox", {
      name: "Comments: Email",
    })) as HTMLInputElement;
    fireEvent.click(email);
    await waitFor(() => expect(get).toHaveBeenCalledTimes(2));
    fireEvent.click(box("Comments: In-app"));
    await waitFor(() => expect(set).toHaveBeenCalledTimes(2));
    await flush();
    releaseCheck();
    await waitFor(() => expect(get).toHaveBeenCalledTimes(3));
  });

  it("shows the load error when a focus refetch fails", async () => {
    const get = vi
      .fn()
      .mockResolvedValueOnce({ data: fixture(), error: null })
      .mockRejectedValue(new Error("offline"));
    render(
      <NotificationPreferences
        client={{
          getNotificationPreferences: get,
          setNotificationPreference: vi.fn(),
        }}
      />,
    );
    await screen.findByRole("checkbox", { name: "Comments: Email" });
    returnToTab();
    await waitFor(() =>
      expect(screen.getByRole("status").textContent).toMatch(/Couldn’t load/),
    );
    expect(box("Comments: Email")).toBeTruthy();
  });

  it("accepts className for the root", async () => {
    const { container } = render(
      <NotificationPreferences
        client={makeClient()}
        className="mine"
        classNames={{ root: "r-root" }}
      />,
    );
    await screen.findByText("Comments");
    expect(container.querySelector("section.mine.r-root")).toBeTruthy();
  });

  it("lets labels reword the composed strings", async () => {
    render(
      <NotificationPreferences
        client={makeClient()}
        labels={{
          cellLabel: (name, channel) => `${channel} for ${name}`,
          resetLabel: (name) => `Forget ${name}`,
          requiredNote: (reason) => `Always on (${reason})`,
          descriptionLabel: (type) =>
            type === "comment" ? "Replies to you" : undefined,
        }}
      />,
    );
    await screen.findByText("Replies to you");
    expect(box("Email for Comments")).toBeTruthy();
    expect(
      screen.getByText("Always on (Needed to protect your account)"),
    ).toBeTruthy();
    expect(
      screen.getByRole("button", { name: "Forget old-digest" }),
    ).toBeTruthy();
  });

  it("names each table by its heading and ties required boxes to the reason", async () => {
    render(<NotificationPreferences client={makeClient()} />);
    await screen.findByText("Security alerts");
    expect(screen.getByRole("table", { name: "account" })).toBeTruthy();
    const described = box("Security alerts: Email").getAttribute(
      "aria-describedby",
    );
    expect(document.getElementById(described ?? "")?.textContent).toMatch(
      /Needed to protect your account/,
    );
  });

  it("keeps focus on the section after the last reset", async () => {
    render(<NotificationPreferences client={makeClient()} />);
    await screen.findByText("Not in the catalog");
    fireEvent.click(screen.getByRole("button", { name: "Reset: old-digest" }));
    await waitFor(() =>
      expect(screen.queryByText("Not in the catalog")).toBeNull(),
    );
    expect(document.activeElement).toBe(
      screen.getByRole("region", { name: "Notification preferences" }),
    );
  });

  it("renders a custom row and a type with a space in it", async () => {
    const data = fixture();
    comment(data).type = "new comment";
    comment(data).channels.inApp.enabled = false;
    render(<NotificationPreferences client={makeClient(data)} />);
    const email = (await screen.findByRole("checkbox", {
      name: "Comments: Email",
    })) as HTMLInputElement;
    const id = email.getAttribute("aria-describedby") ?? "";
    expect(id).not.toMatch(/\s/);
    expect(document.getElementById(id)?.textContent).toMatch(/stops this/);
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
