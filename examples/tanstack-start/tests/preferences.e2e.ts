import { test } from "@e2e-dev/web";
import { expect } from "e2e";

test(
  "an opted-out type stays out of the inbox; a required type can't be turned off",
  { timeout: 60_000 },
  async ({ app, screen }) => {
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

    // turn the optional type off in-app
    const comments = screen.getByLabel("New comments: In-app");
    await expect(comments).toBeChecked();
    await comments.tap();
    await expect(comments).not.toBeChecked();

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
