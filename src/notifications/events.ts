/** The moments OctoShell may tell you about, and how loudly.
 *
 *  The list is deliberately short: a notification you get for something you
 *  would not have acted on trains you to ignore the next one. So the default
 *  set is "the app needs you, or something it was doing for you fell over",
 *  plus a quiet banner when a turn finishes somewhere you are not looking. */

/** What happens when an event fires. Mirrors the per-event choice in the
 *  Claude Notifications VS Code extension, so the two feel like one system. */
export type NotifyAction = "none" | "sound" | "banner" | "both";

export type NotifyEventId =
  | "orchestratorQuestion"
  | "orchestratorAction"
  | "orchestratorDone"
  | "orchestratorFailed"
  | "agentQuestion"
  | "agentApproval"
  | "agentWaiting"
  | "agentDone"
  | "agentFailed"
  | "reviewBlocking"
  | "qaReady";

export interface NotifyEventDef {
  id: NotifyEventId;
  label: string;
  desc: string;
  /** Grouping in Settings, and the reason each default is what it is. */
  group: "Needs you" | "Progress";
  action: NotifyAction;
  sound: string;
}

/** Sound ids are resolved by `sounds.ts`: `bundled:*` ship with the app,
 *  `system:<name>` is an OS sound, `custom` uses the event's own file path. */
export const NOTIFY_EVENTS: NotifyEventDef[] = [
  {
    id: "orchestratorQuestion",
    label: "Orchestrator asks you something",
    desc: "It stopped to ask a question it cannot decide on its own.",
    group: "Needs you",
    action: "both",
    sound: "bundled:notification",
  },
  {
    id: "orchestratorAction",
    label: "An action is waiting for your OK",
    desc: "A dispatch, review or stop card needs your click (orchestrator in Ask mode).",
    group: "Needs you",
    action: "both",
    sound: "bundled:notification",
  },
  {
    id: "agentQuestion",
    label: "An agent asks you something",
    desc: "A dispatched agent raised a question and is blocked until you answer.",
    group: "Needs you",
    action: "both",
    sound: "bundled:notification",
  },
  {
    id: "agentApproval",
    label: "An agent needs approval",
    desc: "A tool call is waiting for your ✓ (agent in Ask mode).",
    group: "Needs you",
    action: "both",
    sound: "bundled:notification",
  },
  {
    id: "agentWaiting",
    label: "An agent is waiting and nothing will wake it",
    desc: "Its turn ended on STATUS: WAITING with no background task left running, so it stays idle until you step in. Replaces the finished banner for that turn.",
    group: "Needs you",
    action: "both",
    sound: "bundled:notification",
  },
  {
    id: "qaReady",
    label: "QA is ready",
    desc: "Finished work is waiting for your manual pass.",
    group: "Needs you",
    action: "banner",
    sound: "bundled:task-complete",
  },
  {
    id: "orchestratorFailed",
    label: "The orchestrator stopped or hit a limit",
    desc: "Its turn failed, or the account ran into a usage limit. Nothing moves until you look.",
    group: "Needs you",
    action: "both",
    sound: "bundled:notification",
  },
  {
    id: "agentFailed",
    label: "An agent stopped or failed",
    desc: "A dispatched agent ended early, errored, or hit a usage limit.",
    group: "Needs you",
    action: "both",
    sound: "bundled:notification",
  },
  {
    id: "orchestratorDone",
    label: "The orchestrator finished the plan",
    desc: "It ran out of next steps and is waiting for you.",
    group: "Progress",
    action: "banner",
    sound: "bundled:task-complete",
  },
  {
    id: "reviewBlocking",
    label: "A review found something blocking",
    desc: "The automatic review agent returned a blocking verdict.",
    group: "Progress",
    action: "banner",
    sound: "bundled:notification",
  },
  {
    id: "agentDone",
    label: "An agent finished a turn",
    desc: "Only when its tab is out of sight. With several agents running this fires often, so it is a banner without a sound.",
    group: "Progress",
    action: "banner",
    sound: "bundled:task-complete",
  },
];

export const NOTIFY_EVENT_IDS = NOTIFY_EVENTS.map((e) => e.id);

/** The "finished" events. They only say something when the place they finished
 *  in is out of sight: a turn ending on screen is already news to you. */
export const DONE_EVENTS: NotifyEventId[] = ["agentDone", "orchestratorDone"];
