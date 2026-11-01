import type { AgentStep } from "../agents/providers";
import { useAdapt } from "../util/usePalette";
import { MARK_CONTRAST, TEXT_CONTRAST } from "../util/theme";
import { Icon } from "../ui/icons";

// Neon endpoints for the trace: purple (#A855F7) → blue (#38BDF8). The route is
// one gradient from the first to the last node, and a node takes the colour the
// gradient has where it sits, so the line shifts smoothly from purple (just
// started) to blue (nearly done) however many steps there are.
//
// The interpolation is numeric, so neither a CSS variable nor the light-mode
// hue flip can reach it; the result goes through `adapt` instead. The unlit
// colour is just the border colour, so it can be the variable.
const TRACE_FROM = [168, 85, 247];
const TRACE_TO = [56, 189, 248];
const TRACE_PENDING = "var(--color-edge)"; // unlit segment/node
function traceHex(t: number): string {
  const c = TRACE_FROM.map((from, i) => Math.round(from + (TRACE_TO[i] - from) * t));
  return `#${c.map((n) => n.toString(16).padStart(2, "0")).join("")}`;
}

/**
 * Task progress as a PCB trace: one node per planned step (the agent's task list),
 * on one trace. Node states shade purple → blue along the route:
 * completed `●` (solid, lit), the focal step `◉` (larger, brighter), and pending
 * `○` (hollow ring, dim). Hidden when there are no steps.
 *
 * `busy` drives the pulse, and it has to, because "a step is marked in_progress"
 * and "the agent is working" are not the same thing in either direction. An agent
 * that finishes a step and then waits — on CI, on an approval — leaves every step
 * either completed or pending, so keying the pulse off `in_progress` alone made
 * the bar go still exactly when the reviewer most needed to know it was alive.
 * The reverse happens too: a stopped agent leaves its last step in_progress
 * forever, and that pulsed on regardless.
 *
 * So the focal node is the step in progress, or, when none is, the step the agent
 * is about to reach — the same index the title already names. It pulses only
 * while the agent is actually busy, and a focal step that has not started yet
 * stays hollow, because it is where we are waiting, not what is done.
 */
export function TraceProgress({ steps, busy }: { steps: AgentStep[] | null; busy: boolean }) {
  const adapt = useAdapt();
  const traceColor = (t: number) => adapt(traceHex(t), MARK_CONTRAST);
  // The title and the count are words, so they get the ratio text needs.
  const textColor = (t: number) => adapt(traceHex(t), TEXT_CONTRAST);
  if (!steps || steps.length === 0) return null;
  const total = steps.length;
  const completed = steps.filter((s) => s.status === "completed").length;
  const pct = Math.round((completed / total) * 100);
  const fracAt = (i: number) => (total > 1 ? i / (total - 1) : 0);

  // The always-on title above the bar: the step in progress, else (all done) the
  // last step, else the next pending one. Changes as the active task advances.
  const activeIdx = steps.findIndex((s) => s.status === "in_progress");
  const allDone = completed === total;
  const curIdx = activeIdx >= 0 ? activeIdx : allDone ? total - 1 : Math.min(completed, total - 1);
  const curText = steps[curIdx]?.text?.trim() || `Step ${curIdx + 1}`;
  // The node that carries the eye. Once everything is done nothing is focal —
  // the check in the title says it instead.
  const focusIdx = allDone ? -1 : curIdx;

  // One gradient for the whole route, sampled every tenth so `adapt` can keep
  // each part readable on a light theme, and lit up to the last node that has
  // started; the rest of the line stays the border colour.
  const stops = Array.from({ length: 11 }, (_, k) => `${traceColor(k / 10)} ${k * 10}%`).join(", ");
  let lastLit = -1;
  steps.forEach((s, i) => { if (s.status !== "pending") lastLit = i; });
  const litFrac = lastLit > 0 ? fracAt(lastLit) : 0;
  // Node centres sit on the line's ends and evenly between them. The line is
  // inset by half the focal node (6px) so the end nodes fit inside the bar.
  const at = (t: number) => `calc(6px + (100% - 12px) * ${t})`;

  return (
    <div className="flex min-w-0 flex-col gap-1">
      {/* Current task title — always visible, centered, tinted to its trace color. */}
      <div
        className="truncate text-center text-[11px] font-medium leading-none"
        style={{ color: textColor(fracAt(curIdx)) }}
        title={curText}
      >
        {allDone && <Icon name="circle-check" className="mr-1 inline-block h-3 w-3 align-[-0.15em]" />}
        {curText}
      </div>
      <div className="flex min-w-0 items-center gap-2 text-[11px]">
        <div className="relative h-3 min-w-0 flex-1">
          <span className="absolute inset-x-1.5 top-1/2 h-px -translate-y-1/2" style={{ background: TRACE_PENDING }} />
          <span
            className="absolute inset-x-1.5 top-1/2 h-px -translate-y-1/2 transition-[clip-path] duration-300"
            style={{ backgroundImage: `linear-gradient(90deg, ${stops})`, clipPath: `inset(0 ${(1 - litFrac) * 100}% 0 0)` }}
          />
          {steps.map((s, i) => {
            const col = traceColor(fracAt(i));
            const focal = i === focusIdx;
            const started = s.status === "in_progress";
            const done = s.status === "completed";
            return (
              <span
                key={i}
                className={`absolute top-1/2 -translate-x-1/2 -translate-y-1/2 rounded-full transition-[background-color,border-color,box-shadow] ${
                  focal ? "h-3 w-3" : "h-2 w-2"
                } ${focal && busy ? "animate-pulse" : ""}`}
                style={{
                  left: at(fracAt(i)),
                  ...(focal && started
                    ? { background: col, boxShadow: `0 0 12px 3px ${col}` } // ◉ running
                    : focal
                    ? // Focal but not started: the agent is waiting to reach it.
                      // Hollow, so it never reads as work already done. The card
                      // fill hides the line under the ring.
                      { background: "var(--color-card)", border: `1.5px solid ${col}`, boxShadow: `0 0 10px 1px ${col}` }
                    : done
                    ? { background: col, boxShadow: `0 0 6px ${col}` } // ● solid + glow
                    : { background: "var(--color-card)", border: `1.5px solid ${TRACE_PENDING}` }), // ○ hollow
                }}
              />
            );
          })}
        </div>
        <span className="shrink-0 tabular-nums" style={{ color: textColor(completed / total) }}>
          {completed}/{total} steps · {pct}%
        </span>
      </div>
    </div>
  );
}
