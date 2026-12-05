import type { BetterAuthOptions } from "better-auth";
import { inbox } from "@byo-oss/notifications";
import Database from "better-sqlite3";

// Shared with scripts/migrate.ts, which runs under plain Node and so can't
// import the TanStack cookie plugin.
export const authOptions = {
  database: new Database(process.env.DB_PATH ?? "./example.db"),
  emailAndPassword: { enabled: true },
  plugins: [
    inbox({
      // A stand-in email channel that only logs, so the example needs no mail
      // credentials. Swap in a real channel (see the README) for production.
      channels: {
        email: {
          deliver: async ({ notification, user }) => {
            console.log(`[example email] to ${user.email}: ${notification.title}`);
          },
        },
      },
      types: [
        {
          type: "billing.payment_failed",
          label: "Payment failed",
          category: "Billing",
          required: true,
          requiredReason: "We always tell you when a payment fails",
        },
        {
          type: "comment.created",
          label: "New comments",
          category: "Activity",
          rules: [{ channel: "email" }],
        },
      ],
    }),
  ],
} satisfies BetterAuthOptions;
