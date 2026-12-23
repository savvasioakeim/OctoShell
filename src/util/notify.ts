import { settingsStore } from "../settings/settingsStore";

/** Whether this side of the app may interrupt the user right now, per the
 *  Notifications scope setting (Everything / Agents only / Orchestrator only /
 *  Nothing).
 *
 *  The notifications themselves go through `notifications/notify.ts`, which
 *  asks this before it shows a banner or plays a sound, so the per-event table
 *  and the scope never disagree and nothing fires twice. The phone push goes
 *  through there too; the taskbar dot asks this directly. */
export function notifyAllowed(from: "agent" | "orchestrator"): boolean {
  const { scope } = settingsStore.getSnapshot().notifications;
  if (scope === "off") return false;
  if (scope === "all") return true;
  return scope === (from === "agent" ? "agents" : "orchestrator");
}
