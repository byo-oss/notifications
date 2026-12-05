import { test } from "@e2e-dev/web";
import { expect } from "e2e";

test(
  "an opted-out type stays out of the inbox; a required type can't be turned off",
  { timeout: 60_000 },
  async ({ app, screen, browser }) => {
    // tap a cell and wait for its save to land before doing anything else
    const SAVE = /\/inbox\/preferences\/set/;
    const tapAndSave = async (cell: { tap(): Promise<unknown> }) => {
      const saved = browser.waitForResponse(SAVE);
      await cell.tap();
      expect((await saved).status).toBe(200);
    };

    await app.open("/");
    await screen.getByLabel("Email").fill(`prefs-${Date.now()}@example.dev`);
    await screen.getByLabel("Password").fill("example-password-123");
    await screen.getByRole("button", "Create account").tap();

    await screen.getByRole("link", "Preferences").tap();
    await expect(screen.getByRole("heading", "Preferences")).toBeVisible();

    // the required type's toggle is disabled
    await expect(
      screen.getByLabel("Payment failed: In-app"),
    ).toBeDisabled();

    // opt out of email first: turning in-app off disables the other cells
    const email = screen.getByLabel("New comments: Email");
    await expect(email).toBeChecked();
    await tapAndSave(email);
    await expect(email).not.toBeChecked();

    // turn the optional type off in-app
    const comments = screen.getByLabel("New comments: In-app");
    await expect(comments).toBeChecked();
    await tapAndSave(comments);
    await expect(comments).not.toBeChecked();

    // both saves have landed; a reload shows what the server stored
    await app.open("/preferences");
    await expect(screen.getByLabel("New comments: In-app")).not.toBeChecked();
    await expect(screen.getByLabel("New comments: Email")).not.toBeChecked();
    await expect(screen.getByLabel("Payment failed: In-app")).toBeDisabled();

    // trigger it the way the inbox test does: from Home, via a server function
    await screen.getByRole("link", "Home").tap();
    await screen.getByRole("button", "Send me a comment notification").tap();
    await expect(screen.getByRole("status")).toHaveText("Sent 1");

    // a type that is still on does arrive, so an empty inbox below means the
    // opt-out held rather than the list failing to load
    await screen.getByRole("button", "Send me a notification").tap();
    await expect(screen.getByRole("status")).toHaveText("Sent 2");

    await screen.getByRole("button", "Notifications").tap();
    await expect(
      screen.getByText("Payment failed — update your card"),
    ).toBeVisible();
    await expect(
      screen.getByText("Someone commented on your post"),
    ).toBeHidden();
  },
);
