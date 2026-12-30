import { useEffect, useRef, useState } from "react";
import logoUrl from "../assets/logo.png";
import type { ShellController } from "../shell/ShellController";
import { sayCounts, stateOf, useAgentCounts, type AgentCounts } from "./agentCounts";
import { Elapsed } from "../recording/Elapsed";
import { recordingStore, useRecording } from "../recording/recordingStore";
import { RecordingIcon, StopIcon } from "../ui/icons";
import { WORKSPACES, type WorkspaceId } from "./workspaces";

const BLINK_MS = 5000;

/** The agents of a workspace in numbers. It leads there, and blinks when something changed in
 *  a workspace that is not on screen. A line joins it to the logo while its agents work or
 *  need the user: `over` is the one that passes over the workspace in between. */
function WorkspaceTab({ id, counts, here, line, onOpen }: { id: WorkspaceId; counts: AgentCounts; here: boolean; line: string; onOpen: () => void }) {
  const { name, Icon } = WORKSPACES.find((w) => w.id === id)!;
  const [blinks, setBlinks] = useState(false);
  const before = useRef(counts.each);
  useEffect(() => {
    if (before.current === counts.each) return;
    before.current = counts.each;
    if (here) return;
    setBlinks(true);
    const over = setTimeout(() => setBlinks(false), BLINK_MS);
    return () => clearTimeout(over);
  }, [counts.each, here]);

  const say = `${name}: ${sayCounts(counts).map((s) => s.text).join(", ")}`;
  const state = stateOf(counts);
  return (
    <button
      onClick={onOpen}
      onMouseDown={(e) => e.preventDefault()}
      title={say}
      aria-label={say}
      data-state={state}
      className={`hub-tab ${blinks && !here ? "hub-tab-blinks" : ""}`}
    >
      {state !== "idle" && state !== "done" && <span className={`hub-line ${line}`}><span /></span>}
      <Icon className="hub-tab-icon" />
      {(["waiting", "working", "done", "error"] as const).map((s) => counts[s] > 0 && <span key={s} data-state={s} className="hub-tab-count">{counts[s]}</span>)}
    </button>
  );
}

/** While something is recorded, wherever the user is: for how long, and a way to end it. */
function RecordingTab({ here, line, onOpen }: { here: boolean; line: string; onOpen: () => void }) {
  const { live, busy } = useRecording();
  if (!live && !here) return null;
  const say = live ? `Recording: ${live.title}` : "Recording: nothing now";
  return (
    <>
      <button onClick={onOpen} onMouseDown={(e) => e.preventDefault()} title={say} aria-label={say} data-state={live ? "recording" : "idle"} className={`hub-tab ${live && !here ? "hub-tab-stops" : ""}`}>
        {live && <span className={`hub-line ${line}`}><span /></span>}
        <RecordingIcon className="hub-tab-icon" />
        {live && <span data-state="recording" className="hub-tab-count"><Elapsed since={live.since} /></span>}
      </button>
      {live && !here && (
        <button onClick={() => void recordingStore.stop().catch(() => {})} onMouseDown={(e) => e.preventDefault()} disabled={busy} title="Stop recording" aria-label="Stop recording" className="hub-stop">
          <StopIcon />
        </button>
      )}
    </>
  );
}

/** The line over the middle column. It dips to hold the logo, the way to the main hub, and has
 *  room for two workspaces on each side. */
export function HubBar({ projects, workspace, onOpen }: { projects: ShellController[]; workspace: WorkspaceId | null; onOpen: (id: WorkspaceId | null) => void }) {
  const counts: Partial<Record<WorkspaceId, AgentCounts>> = { coding: useAgentCounts(projects) };
  const side = (name: "left" | "right") => {
    const two = name === "left" ? WORKSPACES.slice(0, 2) : WORKSPACES.slice(2, 4);
    const alone = two.filter((w) => counts[w.id] || w.id === "recording").length < 2;
    return (
      <div className="hub-side border-t border-edge" data-side={name} data-alone={alone || undefined}>
        {two.map(({ id }, i) => {
          const now = counts[id];
          const far = (name === "left") === (i === 0);
          return (
            <div key={id} className="relative">
              {id === "recording" && <RecordingTab here={workspace === id} line={alone ? "far" : "far over"} onOpen={() => onOpen(id)} />}
              {now && <WorkspaceTab id={id} counts={now} here={workspace === id} line={!far ? "near" : alone ? "far" : "far over"} onOpen={() => onOpen(id)} />}
            </div>
          );
        })}
      </div>
    );
  };
  return (
    <div className="flex h-10 min-w-0">
      {side("left")}
      {/* A press leaves the keyboard where it is, for the way back. */}
      <button onClick={() => onOpen(null)} onMouseDown={(e) => e.preventDefault()} title="Main hub" className="group relative flex h-9 w-32 shrink-0 items-center justify-center">
        <svg aria-hidden viewBox="0 0 128 36" className="absolute inset-0 fill-panel stroke-edge transition-colors group-hover:stroke-accent group-focus-visible:stroke-accent">
          <path d="M0 .5H14L36 35.5H92L114 .5H128" />
        </svg>
        <img src={logoUrl} alt="" className="relative -mt-0.5 h-[26px] w-[26px]" />
      </button>
      {side("right")}
    </div>
  );
}
