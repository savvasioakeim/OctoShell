import { useEffect, useRef, useState } from "react";
import type { ShellController } from "../shell/ShellController";
import { settingsStore } from "../settings/settingsStore";
import { fmtDuration } from "../util/duration";
import { AWAY_MS, awayTabs, type AwayTab, type AwayTurn } from "./away";

interface Tab {
  id: string;
  name: string;
  controller: ShellController;
}

/** Turns shown for each tab. Older ones become a count. */
const SHOWN = 3;

let since: number | null = null;
/** For the test bridge: as if the window had been left this long ago. */
export function leftAgo(ms: number): void {
  since = Date.now() - ms;
}

/** "While you were away": shown when the window comes back into focus after a
 *  long time, if an agent ended a turn or waits for you. It takes no focus, so
 *  you can go straight on typing. */
export function AwayCard({ tabs, onOpen }: { tabs: () => Tab[]; onOpen: (id: string) => void }) {
  const [card, setCard] = useState<{ away: number; tabs: AwayTab[] } | null>(null);
  const tabsRef = useRef(tabs);
  tabsRef.current = tabs;

  useEffect(() => {
    const left = () => { since ??= Date.now(); };
    const back = () => {
      const from = since;
      since = null;
      if (from === null || Date.now() - from < AWAY_MS) return;
      if (!settingsStore.getSnapshot().notifications.awayCard) return;
      const news = awayTabs(
        tabsRef.current().map((t) => {
          const s = t.controller.getSnapshot();
          return { id: t.id, name: t.name, blocks: s.blocks, running: s.agentBusy };
        }),
        from,
      );
      if (news.length) setCard({ away: Date.now() - from, tabs: news });
    };
    window.addEventListener("blur", left);
    window.addEventListener("focus", back);
    return () => {
      window.removeEventListener("blur", left);
      window.removeEventListener("focus", back);
    };
  }, []);

  useEffect(() => {
    if (!card) return;
    const onKey = (e: KeyboardEvent) => {
      // A menu that is open, or a program in the terminal, has it first.
      if (e.key !== "Escape" || e.defaultPrevented) return;
      if (e.target instanceof Element && e.target.closest(".xterm")) return;
      setCard(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [card]);

  if (!card) return null;
  return (
    <section
      aria-label="While you were away"
      className="absolute left-1/2 top-3 z-30 flex max-h-[60%] w-[min(560px,calc(100%-2rem))] -translate-x-1/2 flex-col overflow-hidden rounded-xl border border-edge bg-card shadow-2xl"
    >
      <div className="flex items-center gap-2 border-b border-edge px-4 py-2">
        <h2 className="text-sm font-semibold text-gray-100">While you were away</h2>
        <span className="text-xs text-muted">{card.away < 3_600_000 ? `${Math.round(card.away / 60_000)} min` : fmtDuration(card.away)}</span>
        <button
          onClick={() => setCard(null)}
          className="ml-auto rounded-sm px-2 py-0.5 text-xs text-muted hover:bg-edge hover:text-gray-100"
        >
          Dismiss
        </button>
      </div>
      <div className="space-y-3 overflow-y-auto px-4 py-3 text-xs leading-relaxed">
        {card.tabs.map((t) => (
          <TabNews key={t.id} tab={t} onOpen={() => { onOpen(t.id); setCard(null); }} />
        ))}
      </div>
    </section>
  );
}

function TabNews({ tab, onOpen }: { tab: AwayTab; onOpen: () => void }) {
  const older = tab.turns.length - SHOWN;
  return (
    <div>
      <button onClick={onOpen} title={`Open ${tab.name}`} className="rounded-sm font-semibold text-gray-100 hover:text-accent">
        {tab.name}
      </button>
      {tab.running && !tab.waiting.length && <span className="ml-2 text-muted">still working</span>}
      <ul className="mt-0.5 space-y-0.5 border-l border-edge pl-3">
        {tab.waiting.map((tool, i) => (
          <li key={i} className="text-amber-300">Waits for your approval to use {tool}</li>
        ))}
        {older > 0 && <li className="text-muted">{older} earlier {older === 1 ? "turn" : "turns"}</li>}
        {tab.turns.slice(-SHOWN).map((t) => <TurnNews key={t.id} turn={t} />)}
      </ul>
    </div>
  );
}

const WORD = { finished: "Finished", failed: "Failed", stopped: "Stopped" };

function TurnNews({ turn }: { turn: AwayTurn }) {
  return (
    <li className="break-words text-gray-300">
      <span className={turn.how === "failed" ? "text-red-300" : "text-muted"}>
        {WORD[turn.how]} {new Date(turn.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false })}
      </span>{" "}
      {turn.said}
    </li>
  );
}
