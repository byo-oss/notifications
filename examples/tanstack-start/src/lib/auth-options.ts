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
      // No email channel here, so every type is in-app only. Add a channel
      // and a `rules: [{ channel: "email" }]` entry to get an email column.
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
        },
      ],
    }),
  ],
} satisfies BetterAuthOptions;
