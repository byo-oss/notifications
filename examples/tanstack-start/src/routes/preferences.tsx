import { createFileRoute } from "@tanstack/react-router";
import { NotificationPreferences } from "@byo-oss/notifications/react";
import { authClient } from "../lib/auth-client";

export const Route = createFileRoute("/preferences")({
  component: Preferences,
});

function Preferences() {
  const { data: session, isPending } = authClient.useSession();
  if (isPending) return null;
  if (!session) return <p>Sign in to manage your notification preferences.</p>;
  return (
    <div>
      <h1>Preferences</h1>
      <NotificationPreferences client={authClient} />
    </div>
  );
}
