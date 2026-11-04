import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import type { Block, ShellController } from "../shell/ShellController";
import { TerminalBlock } from "./TerminalBlock";
import { AgentApprovalBlockView, AgentCommandBlockView, AgentCompactBlockView, AgentTextBlockView, AgentToolBlockView } from "./AgentBlock";
import { ImageRootsContext } from "./LocalImage";
import { addDirsFor } from "../projects/projectConfig";
import { Icon } from "../ui/icons";
import { addPlacePart, launchPlace, type FeedSpot } from "../util/place";
import { spotAt, topOf } from "./feedSpot";

interface Props {
  blocks: Block[];
  controller: ShellController;
  /** A full-screen app (alt-screen) is running — the running block is interactive. */
  altScreen: boolean;
  /** The live terminal currently holds keyboard focus. */
  interacting: boolean;
  /** This tab is the one on screen. Left out (the review feed), the feed's
   *  scroll spot isn't remembered. */
  active?: boolean;
}

/** Treat the viewport as "at bottom" within this many px (stick-to-bottom slack). */
const NEAR_BOTTOM_PX = 60;

/**
 * The scrollable feed of command blocks.
 *
 * Smart scroll (stick-to-bottom): new output follows the bottom ONLY while the
 * user is already there. If they scroll up to read, live output and new blocks
 * no longer yank them down; a floating "↓" button (with a new-message count)
 * lets them jump back when ready.
 */
/** How long the Bottom button's scroll takes, however far it has to go. */
const GLIDE_MS = 220;

export function Feed({ blocks, controller, altScreen, interacting, active }: Props) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  // Whether we should keep the viewport pinned to the bottom. A ref (not state)
  // so the live-output ResizeObserver reads it without re-subscribing.
  const stickRef = useRef(true);
  const prevLen = useRef(blocks.length);
  const [atBottom, setAtBottom] = useState(true);
  const [newCount, setNewCount] = useState(0);
  // Where the reader is, for reopening there after a restart: the last scroll
  // position (kept by the scroll handler, which reads it anyway), and the
  // block reopening aligns to while the blocks around it settle.
  const lastTop = useRef(0);
  const anchor = useRef<FeedSpot | null>(null);
  const blocksRef = useRef(blocks);
  blocksRef.current = blocks;
  // The gap between blocks and the padding above the first, measured once
  // the feed is on screen with two blocks.
  const metrics = useRef<{ gap: number; pad: number } | null>(null);
  const measure = useCallback(() => {
    const el = scrollRef.current;
    const kids = contentRef.current?.children;
    if (metrics.current || !el || !kids || kids.length < 2) return;
    const a = kids[0].getBoundingClientRect();
    const b = kids[1].getBoundingClientRect();
    if (!a.height) return; // hidden tab
    metrics.current = { gap: b.top - a.bottom, pad: a.top - el.getBoundingClientRect().top + el.scrollTop };
  }, []);

  // Where a markdown image in this tab may come from: its folder and the extra
  // folders its agent gets. The lookup runs once, when the first image asks.
  const cwd = controller.getCwd();
  const imageRoots = useMemo(() => {
    let p: Promise<string[]> | null = null;
    return {
      cwd,
      roots: () => (p ??= addDirsFor(cwd).then((d) => [cwd, ...d], () => [cwd])),
    };
  }, [cwd]);

  const isNearBottom = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return true;
    return el.scrollHeight - el.scrollTop - el.clientHeight <= NEAR_BOTTOM_PX;
  }, []);

  // Until when scroll events are ours, not the user's. A jump to the bottom
  // mounts the virtualized blocks it lands on, their real heights replace the
  // placeholders' and the scroll height moves under us: the events that fire
  // meanwhile are not the user scrolling away, and must not un-pin us.
  const settlingUntil = useRef(0);
  const SETTLE_MS = 800;

  const scrollToBottom = useCallback((behavior: ScrollBehavior = "auto") => {
    const el = scrollRef.current;
    if (!el) return;
    anchor.current = null;
    settlingUntil.current = Date.now() + SETTLE_MS;
    el.scrollTo({ top: el.scrollHeight, behavior });
    stickRef.current = true;
    setAtBottom(true);
    setNewCount(0);
  }, []);

  /** Put the restored block back at the top of the view, as far into it as
   *  it was. Its neighbours mounting moves it, so this runs again while the
   *  feed settles. */
  const align = useCallback(() => {
    const el = scrollRef.current;
    const a = anchor.current;
    // A tab hidden meanwhile has no layout to align to.
    if (!el || !a || !el.clientHeight) return;
    const node = contentRef.current?.querySelector<HTMLElement>(`[data-bid="${CSS.escape(a.id)}"]`);
    if (!node) return;
    const top = el.scrollTop + node.getBoundingClientRect().top - el.getBoundingClientRect().top + a.offset;
    if (Math.abs(el.scrollTop - top) > 1) el.scrollTop = top;
    lastTop.current = el.scrollTop;
  }, []);

  // The Bottom button's glide: a fixed, short time rather than the browser's
  // smooth scroll, whose length grows with the distance. It aims at the live
  // bottom each frame, and nothing runs once it lands.
  const glide = useRef<number | null>(null);
  useEffect(() => () => { if (glide.current !== null) cancelAnimationFrame(glide.current); }, []);
  const glideToBottom = useCallback(() => {
    const el = scrollRef.current;
    if (!el || matchMedia("(prefers-reduced-motion: reduce)").matches) return scrollToBottom();
    if (glide.current !== null) cancelAnimationFrame(glide.current);
    anchor.current = null;
    const from = el.scrollTop;
    const start = performance.now();
    const step = (now: number) => {
      const t = Math.min(1, (now - start) / GLIDE_MS);
      el.scrollTop = from + (el.scrollHeight - el.clientHeight - from) * (1 - (1 - t) ** 3);
      if (t < 1) {
        glide.current = requestAnimationFrame(step);
      } else {
        glide.current = null;
        scrollToBottom();
      }
    };
    glide.current = requestAnimationFrame(step);
  }, [scrollToBottom]);

  // The user's own scrolling decides whether we keep following the bottom.
  const onScroll = useCallback(() => {
    if (glide.current !== null) return;
    if (anchor.current && Date.now() < settlingUntil.current) {
      align();
      return;
    }
    anchor.current = null;
    lastTop.current = scrollRef.current?.scrollTop ?? 0;
    measure();
    if (Date.now() < settlingUntil.current) {
      // Still ours: keep following until the content below has settled. The
      // window is NOT extended here, so a user who scrolls up during streaming
      // output is let go after it closes.
      const el = scrollRef.current;
      if (el && !isNearBottom()) el.scrollTo({ top: el.scrollHeight });
      return;
    }
    const near = isNearBottom();
    stickRef.current = near;
    setAtBottom(near);
    if (near) setNewCount(0);
  }, [isNearBottom, align, measure]);

  // New blocks: follow if pinned, otherwise bump the "new messages" badge. A
  // message or command you just sent from this tab's input always brings you
  // down to it, as in a chat: scrolled up, its block (and a queued message's
  // Send now) wouldn't even be mounted. Sends from elsewhere (the orchestrator,
  // the phone) leave you where you are.
  useLayoutEffect(() => {
    const added = blocks.length - prevLen.current;
    prevLen.current = blocks.length;
    const yours = added > 0 && controller.takeReveal();
    if (stickRef.current || yours) scrollToBottom();
    else if (added > 0) setNewCount((n) => n + added);
  }, [blocks.length, scrollToBottom, controller]);

  // The first time this tab is on screen with its blocks, reopen it at the
  // block it was left on (System, On launch). A block that is gone, or a feed
  // left at the bottom, keeps today's stick-to-bottom.
  useLayoutEffect(() => {
    const id = controller.sessionId;
    if (!active || blocks.length === 0 || restoredTabs.has(id)) return;
    restoredTabs.add(id);
    const spot = launchPlace().feeds?.[id];
    if (!spot) return;
    measure();
    const { gap, pad } = metrics.current ?? { gap: 12, pad: 8 };
    const top = topOf(blocks.map((b) => b.id), (id) => heightCache.get(id) ?? EST_HEIGHT, spot, gap, pad);
    const el = scrollRef.current;
    if (top === null || !el) return;
    anchor.current = spot;
    stickRef.current = false;
    setAtBottom(false);
    settlingUntil.current = Date.now() + SETTLE_MS;
    el.scrollTop = top;
    align();
  }, [active, blocks, controller, align, measure]);

  // Its spot goes into the place stored at quit: nothing while it was never
  // shown (what launch restored stands), and no spot at the bottom.
  useEffect(
    () =>
      addPlacePart(() => {
        const id = controller.sessionId;
        if (active === undefined || !restoredTabs.has(id)) return {};
        if (stickRef.current) return { feeds: { [id]: undefined } };
        const { gap, pad } = metrics.current ?? { gap: 12, pad: 8 };
        const ids = blocksRef.current.map((b) => b.id);
        return { feeds: { [id]: spotAt(ids, (b) => heightCache.get(b) ?? EST_HEIGHT, lastTop.current, gap, pad) ?? undefined } };
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [controller],
  );

  // Live output grows a block's height without changing blocks.length — observe
  // the content box so a pinned viewport keeps following streaming output, while
  // a user who scrolled up is left undisturbed.
  useEffect(() => {
    const content = contentRef.current;
    if (!content) return;
    const ro = new ResizeObserver(() => {
      if (anchor.current && Date.now() < settlingUntil.current) align();
      else if (stickRef.current) scrollToBottom();
    });
    ro.observe(content);
    return () => ro.disconnect();
  }, [scrollToBottom, align]);

  return (
    <div className="relative flex-1 overflow-hidden">
      <div
        ref={scrollRef}
        onScroll={onScroll}
        className="octo-feed h-full overflow-y-auto px-2.5 py-2"
      >
        <ImageRootsContext.Provider value={imageRoots}>
        <div ref={contentRef} className="space-y-3">
          {blocks.length === 0 && (
            <div className="select-none p-6 text-center text-sm text-muted">
              🐙 OctoShell — type a command below to get started.
            </div>
          )}
          {blocks.map((b, i) => {
            const running =
              ((b.kind === "command" || b.kind === "agentTool") && b.status === "running") ||
              (b.kind === "agentApproval" && b.status === "pending");
            const node =
              b.kind === "agentText" ? (
                <AgentTextBlockView block={b} onSendNow={() => controller.sendNow()} />
              ) : b.kind === "agentApproval" ? (
                <AgentApprovalBlockView
                  block={b}
                  onRespond={(rid, allow, answers) => controller.respondApproval(rid, allow, answers)}
                />
              ) : b.kind === "agentTool" ? (
                <AgentToolBlockView block={b} />
              ) : b.kind === "agentCommand" ? (
                <AgentCommandBlockView block={b} />
              ) : b.kind === "agentCompact" ? (
                <AgentCompactBlockView block={b} />
              ) : (
                <TerminalBlock
                  block={b}
                  interactive={altScreen && b.status === "running"}
                  interacting={interacting && b.status === "running"}
                  onLiveHost={controller.attachLiveHost.bind(controller)}
                  onFocusLive={() => controller.focusLive()}
                  onAskAi={(blk) => controller.onAskAi(blk)}
                />
              );
            // The running block hosts the live xterm — it must always stay
            // mounted. Settled blocks are virtualized: unmounted while off-screen
            // (their height preserved) so memory/DOM stay flat with long history.
            if (running) return <div key={b.id} data-bid={b.id}>{node}</div>;
            return (
              <VirtualBlock key={b.id} id={b.id} root={scrollRef} newest={i >= blocks.length - HIDDEN_MOUNT_TAIL}>
                {node}
              </VirtualBlock>
            );
          })}
        </div>
        </ImageRootsContext.Provider>
      </div>

      {!atBottom && (
        <button
          onClick={glideToBottom}
          title="Go to the bottom"
          className="absolute bottom-3 right-4 z-10 flex items-center gap-1.5 rounded-full border border-edge bg-panel/90 px-3 py-1.5 text-xs text-muted shadow-lg backdrop-blur hover:bg-accent/30 hover:text-white"
        >
          {newCount > 0 && (
            <span className="rounded-full bg-accentfill px-1.5 text-[11px] font-semibold text-onaccent">
              {newCount}
            </span>
          )}
          <span className="inline-flex items-center gap-1"><Icon name="arrow-down" className="h-3 w-3" />{newCount > 0 ? "new" : "Bottom"}</span>
        </button>
      )}
    </div>
  );
}

// Tabs whose feed has had its one restore this run: a feed that mounts again
// (the review view closing) starts at the bottom, as it always did.
const restoredTabs = new Set<string>();

// Remembered rendered heights, keyed by block id, surviving unmount/remount.
// So when a project switch remounts the whole feed, placeholders start at the
// real heights from last time — no scroll jump while blocks lazily mount in.
const heightCache = new Map<string, number>();
// Placeholder height for a block we've never rendered yet (first-ever view).
const EST_HEIGHT = 120;

// Time-sliced mount scheduler. When a whole window of blocks enters view at once
// (a project switch, or a fast scroll), mounting them all in one React commit is
// a single long task (~8ms/block × N) — the freeze. Instead we mount a few per
// animation frame, so the work spreads across frames and the main thread stays
// responsive. The 800px lookahead gives these staggered mounts runway to finish
// before the block is actually on screen.
const MOUNTS_PER_FRAME_DEFAULT = 3;
let mountsPerFrame = MOUNTS_PER_FRAME_DEFAULT;
const mountQueue: Array<() => void> = [];
let pumping = false;

/** Raise the per-frame mount budget during startup preload (the overlay hides
 *  any jank), then drop back to the interactive default. */
export function setMountBudget(n: number): void {
  mountsPerFrame = n > 0 ? n : MOUNTS_PER_FRAME_DEFAULT;
}

/** How many block mounts are still queued — drives the startup progress bar. */
export function pendingMountCount(): number {
  return mountQueue.length;
}

function pumpMounts() {
  pumping = false;
  for (let i = 0; i < mountsPerFrame && mountQueue.length; i++) mountQueue.shift()!();
  if (mountQueue.length) {
    pumping = true;
    requestAnimationFrame(pumpMounts);
  }
}

function scheduleMount(cb: () => void): () => void {
  mountQueue.push(cb);
  if (!pumping) {
    pumping = true;
    requestAnimationFrame(pumpMounts);
  }
  return () => {
    const i = mountQueue.indexOf(cb);
    if (i >= 0) mountQueue.splice(i, 1);
  };
}

/**
 * Virtualization by occlusion: a settled block renders only while it's near the
 * viewport, and UNMOUNTS once scrolled far away — leaving a placeholder of its
 * known height. This keeps the live DOM small (≈ one viewport-worth of blocks)
 * no matter how long the history, so layout/reflow stays cheap. The visible→
 * mounted transition goes through the frame-budgeted scheduler so a burst of
 * blocks never mounts in one long task; the 800px lookahead mounts a block
 * before it scrolls into view.
 */
/** How many of the newest blocks may mount at once while the window is hidden. */
const HIDDEN_MOUNT_TAIL = 8;

function VirtualBlock({
  id,
  root,
  newest,
  children,
}: {
  id: string;
  root: RefObject<HTMLDivElement>;
  /** Among the last few blocks of the feed when it first rendered. */
  newest: boolean;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  // A block that arrives while the window is hidden (covered or minimized)
  // mounts at once: WebKit runs no observer callbacks or frames then, so it would
  // stay a placeholder, out of the DOM, until the window shows again. Nothing
  // paints while hidden, and once it's back the observer unmounts what's off-screen.
  // Only the newest blocks: a whole history restored while hidden stays placeholders.
  const [visible, setVisible] = useState(() => newest && document.visibilityState === "hidden");
  const [mounted, setMounted] = useState(() => newest && document.visibilityState === "hidden");
  const heightRef = useRef(heightCache.get(id) ?? EST_HEIGHT);

  useLayoutEffect(() => {
    if (mounted && ref.current) {
      const h = ref.current.getBoundingClientRect().height;
      if (h > 0) {
        heightRef.current = h;
        heightCache.set(id, h);
      }
    }
  });

  useEffect(() => {
    const el = ref.current;
    const rootEl = root.current;
    if (!el || !rootEl) return;
    const io = new IntersectionObserver(([e]) => setVisible(e.isIntersecting), {
      root: rootEl,
      rootMargin: "800px 0px", // mount well before it enters the viewport
    });
    io.observe(el);
    return () => io.disconnect();
  }, [root]);

  // On-screen (within lookahead): mount via the scheduler. Off-screen: unmount,
  // so the DOM never grows beyond what's near the viewport.
  useEffect(() => {
    if (!visible) {
      setMounted(false);
      return;
    }
    if (mounted) return;
    return scheduleMount(() => setMounted(true));
  }, [visible, mounted]);

  return (
    <div ref={ref} data-bid={id} style={mounted ? undefined : { height: heightRef.current }}>
      {mounted ? children : null}
    </div>
  );
}
