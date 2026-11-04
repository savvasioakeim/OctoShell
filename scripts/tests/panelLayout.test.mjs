import { test } from "node:test";
import assert from "node:assert/strict";
import {
  CHROME_PX,
  EDGE_PX,
  HANDLE_PX,
  OVER_LEAVES_WORK,
  PANEL_FLOOR,
  RAIL_PX,
  WORK_MIN,
  dragWidths,
  foldOvers,
  foldPanel,
  loadPanelState,
  openPanel,
  overlayCoversRail,
  overlayOffset,
  panelLayout,
  pinTitle,
  togglePanel,
  togglePin,
  topOverlay,
} from "../../src/chrome/panelLayout.ts";

const WIDTHS = { projects: 216, orchestrator: 344 };
const WINDOWS = [800, 1080, 1440, 2560];
const COLUMNS = ["projects", "work", "orchestrator"];
const IDS = ["projects", "orchestrator"];
const fresh = (o = {}) => ({
  projects: { open: true, pinned: true },
  orchestrator: { open: true, pinned: true },
  last: null,
  ...o,
});
const shows = (s, w, widths = WIDTHS) => {
  const p = panelLayout(s, w, widths);
  return [p.projects.show, p.orchestrator.show];
};

test("repro: at a smaller window Projects folds and docks back with its own button", () => {
  for (const w of [900, 1000, 1070]) {
    let s = fresh();
    assert.deepEqual(shows(s, w), ["docked", "docked"], "both fit, shrunk");
    s = foldPanel(s, "projects");
    assert.deepEqual(shows(s, w), ["rail", "docked"]);
    s = togglePanel(s, "projects");
    assert.deepEqual(shows(s, w), ["docked", "docked"], "docks back where it was");
  }
});

test("at the minimum window the panel opened last keeps its dock, and opening never refuses", () => {
  let s = fresh();
  assert.deepEqual(shows(s, 800), ["docked", "over"], "no history: Projects keeps it");
  s = foldPanel(s, "projects");
  assert.deepEqual(shows(s, 800), ["rail", "docked"], "fold it and the orchestrator docks");
  s = openPanel(s, "projects");
  assert.deepEqual(shows(s, 800), ["docked", "over"], "opened last, so it takes the dock");
  s = foldPanel(s, "orchestrator");
  assert.deepEqual(shows(s, 800), ["docked", "rail"]);
  s = openPanel(s, "orchestrator");
  assert.deepEqual(shows(s, 800), ["over", "docked"]);
});

test("docked panels shrink to their minimums before anything changes", () => {
  const edge = PANEL_FLOOR.projects + PANEL_FLOOR.orchestrator + WORK_MIN + CHROME_PX;
  const at = panelLayout(fresh(), edge, WIDTHS);
  assert.equal(at.projects.show, "docked");
  assert.equal(at.orchestrator.show, "docked");
  assert.equal(at.projects.width, PANEL_FLOOR.projects);
  assert.equal(at.orchestrator.width, PANEL_FLOOR.orchestrator);
  assert.equal(panelLayout(fresh(), edge - 1, WIDTHS).orchestrator.show, "over");
  const roomy = panelLayout(fresh(), WIDTHS.projects + WIDTHS.orchestrator + WORK_MIN + CHROME_PX, WIDTHS);
  assert.equal(roomy.projects.width, WIDTHS.projects, "no shrink while the saved widths fit");
  assert.equal(roomy.orchestrator.width, WIDTHS.orchestrator);
  assert.equal(roomy.work, WORK_MIN);
});

test("a window that widens docks the panel again by itself, and narrowing gives the same answer back", () => {
  const s = fresh({ last: "orchestrator" });
  const sweep = [];
  for (let w = 800; w <= 1200; w += 7) sweep.push(JSON.stringify(panelLayout(s, w, WIDTHS)));
  const back = [];
  for (let w = 1198; w >= 800; w -= 7) back.push([w, JSON.stringify(panelLayout(s, w, WIDTHS))]);
  for (const [w, json] of back) assert.equal(json, JSON.stringify(panelLayout(s, w, WIDTHS)));
  assert.equal(panelLayout(s, 800, WIDTHS).projects.show, "over");
  assert.equal(panelLayout(s, 1200, WIDTHS).projects.show, "docked");
  assert.equal(new Set(sweep).size > 1, true);
});

test("floating never docks, however wide the window; pinned folded stays a rail", () => {
  const s = fresh({ projects: { open: true, pinned: false } });
  for (const w of WINDOWS) {
    const p = panelLayout(s, w, WIDTHS);
    assert.equal(p.projects.show, "over");
    assert.equal(p.orchestrator.show, "docked", `pinned orchestrator at ${w}`);
  }
  const f = fresh({ projects: { open: false, pinned: true } });
  for (const w of WINDOWS) assert.equal(panelLayout(f, w, WIDTHS).projects.show, "rail");
});

test("the title bar's switch only changes pinned, and pinning a panel gives it the dock", () => {
  let s = fresh({ last: "orchestrator" });
  assert.deepEqual(shows(s, 800), ["over", "docked"]);
  s = togglePin(s, "projects");
  assert.equal(s.projects.open, true);
  assert.equal(s.projects.pinned, false);
  assert.deepEqual(shows(s, 800), ["over", "docked"]);
  s = togglePin(s, "projects");
  assert.deepEqual(shows(s, 800), ["docked", "over"], "pinned just now, so it takes the dock");
  const folded = togglePin(fresh({ projects: { open: false, pinned: true } }), "projects");
  assert.equal(folded.projects.open, false, "a folded panel stays folded");
});

test("only one panel floats at a time: opening the second folds the first", () => {
  let s = fresh({ projects: { open: false, pinned: false }, orchestrator: { open: false, pinned: false } });
  s = openPanel(s, "projects");
  s = openPanel(s, "orchestrator");
  assert.equal(s.projects.open, false);
  assert.equal(s.orchestrator.open, true);
  s = openPanel(s, "projects");
  s = togglePin(fresh({ projects: { open: true, pinned: false } }), "orchestrator");
  assert.equal(s.orchestrator.pinned, false);
  assert.equal(s.projects.open, false, "floating the second one by the switch too");
});

test("clicking the work area folds whatever is over it and nothing else", () => {
  const s = fresh({ last: "orchestrator" });
  const after = foldOvers(s, panelLayout(s, 800, WIDTHS));
  assert.equal(after.projects.open, false);
  assert.equal(after.orchestrator.open, true);
  assert.equal(after.last, "orchestrator");
  assert.equal(foldOvers(fresh(), panelLayout(fresh(), 1440, WIDTHS)).projects.open, true);
});

test("the old folded key carries over: open = !folded, pinned = true", () => {
  assert.deepEqual(loadPanelState(null, { projects: true, orchestrator: false }), {
    projects: { open: false, pinned: true },
    orchestrator: { open: true, pinned: true },
    last: null,
  });
  assert.deepEqual(loadPanelState(null, null), fresh());
  assert.deepEqual(loadPanelState(null, { projects: "yes" }), fresh(), "junk is ignored");
  const saved = { projects: { open: false, pinned: false }, orchestrator: { open: true, pinned: true }, last: "projects" };
  assert.deepEqual(loadPanelState(saved, { projects: false }), saved, "the new key wins");
  assert.deepEqual(loadPanelState({ projects: 3, last: "x" }, null), fresh());
});

test("the hover text says what the state does, and says so when the window is the reason", () => {
  const roomy = fresh();
  const p = panelLayout(roomy, 1440, WIDTHS);
  assert.match(pinTitle("Projects", roomy.projects, p.projects), /pinned, so it takes its own space/);
  const narrow = fresh({ last: "orchestrator" });
  assert.match(pinTitle("Projects", narrow.projects, panelLayout(narrow, 800, WIDTHS).projects), /no room/);
  const float = { open: true, pinned: false };
  assert.match(pinTitle("The orchestrator", float, p.orchestrator), /^The orchestrator is floating/);
});

test("an open overlay takes its rail's slot, so the panel doesn't show twice", () => {
  const s = fresh({ projects: { open: true, pinned: false } });
  const p = panelLayout(s, 1440, WIDTHS);
  assert.equal(overlayCoversRail("projects", COLUMNS), true);
  assert.equal(overlayOffset("projects", COLUMNS, p), EDGE_PX);
  const o = fresh({ orchestrator: { open: true, pinned: false } });
  assert.equal(overlayOffset("orchestrator", COLUMNS, panelLayout(o, 1440, WIDTHS)), EDGE_PX);
  // With the orchestrator between Projects and the work panel, covering the slot
  // would cover the orchestrator, so Projects opens past it and keeps its rail.
  const sameSide = ["projects", "orchestrator", "work"];
  assert.equal(overlayCoversRail("projects", sameSide), false);
  assert.equal(overlayOffset("projects", sameSide, p), EDGE_PX + RAIL_PX + HANDLE_PX + p.orchestrator.flow + HANDLE_PX);
  // The inner one still takes its slot, with the outer panel left alone.
  assert.equal(overlayCoversRail("orchestrator", sameSide), true);
  const q = panelLayout(o, 1440, WIDTHS);
  assert.equal(overlayOffset("orchestrator", sameSide, q), EDGE_PX + q.projects.flow + HANDLE_PX);
});

test("a drag stops where the work panel would go under its floor, and sets what is on screen", () => {
  const roomy = fresh();
  const grown = dragWidths(roomy, 1440, WIDTHS, "projects", 5000);
  assert.equal(panelLayout(roomy, 1440, grown).work, WORK_MIN);
  const small = dragWidths(roomy, 1440, WIDTHS, "projects", -5000);
  assert.equal(small.projects, 160, "Savvas's drag bound");
  // Shrunk by a narrow window, a drag starts from the width on screen.
  const drawn = panelLayout(roomy, 1000, WIDTHS);
  const d = dragWidths(roomy, 1000, WIDTHS, "projects", -10);
  assert.equal(d.projects, drawn.projects.width - 10);
  assert.equal(d.orchestrator, drawn.orchestrator.width);
  // Over the work area it's bounded by the overlay's own cap.
  const float = fresh({ projects: { open: true, pinned: false } });
  const f = dragWidths(float, 1440, WIDTHS, "projects", 5000);
  assert.equal(panelLayout(float, 1440, f).projects.width, f.projects);
  assert.equal(f.projects <= panelLayout(float, 1440, WIDTHS).work, true);
  // A rail has nothing to drag.
  const rail = fresh({ projects: { open: false, pinned: true } });
  assert.deepEqual(dragWidths(rail, 1440, WIDTHS, "projects", 30), WIDTHS);
});

// Every order of up to five actions, at every window size and two sets of widths.
const ACTIONS = [
  ...IDS.map((id) => ({ name: `toggle ${id}`, run: (s) => togglePanel(s, id) })),
  ...IDS.map((id) => ({ name: `pin ${id}`, run: (s) => togglePin(s, id) })),
];
function* orders(depth) {
  if (depth === 0) { yield []; return; }
  for (const rest of orders(depth - 1)) for (const a of ACTIONS) yield [...rest, a];
}

test("every open, fold and pin order holds the rules at every window size", () => {
  const seen = new Map();
  for (const widths of [WIDTHS, { projects: 720, orchestrator: 1200 }]) {
    for (const start of [fresh(), fresh({ projects: { open: false, pinned: true } })]) {
      for (const order of orders(5)) {
        let s = start;
        for (const a of order) {
          const was = s;
          s = a.run(s);
          for (const w of WINDOWS) {
            const label = `${order.map((x) => x.name).join(", ")} at ${w}`;
            const p = panelLayout(s, w, widths);
            for (const id of IDS) {
              assert.equal(p[id].show === "rail", !s[id].open, `${label}: rail exactly when folded`);
              if (!s[id].pinned) assert.notEqual(p[id].show, "docked", `${label}: floating never docks`);
              if (p[id].show === "docked") assert.equal(s[id].pinned, true);
              if (p[id].show === "docked") assert.equal(p[id].width >= PANEL_FLOOR[id], true, `${label}: floor`);
              assert.equal(p[id].flow, p[id].show === "docked" ? p[id].width : RAIL_PX);
              if (p[id].show === "over") {
                const offset = overlayOffset(id, COLUMNS, p);
                assert.equal(p[id].width + OVER_LEAVES_WORK <= p.work, true, `${label}: overlay leaves work to click`);
                assert.equal(offset + p[id].width < w, true, `${label}: overlay inside the window`);
              }
              if (was[id].open !== s[id].open && s[id].open) assert.notEqual(p[id].show, "rail", `${label}: open shows`);
            }
            assert.equal(p.work >= WORK_MIN, true, `${label}: work floor`);
            assert.equal(p.work + p.projects.flow + p.orchestrator.flow + CHROME_PX, w, `${label}: the columns fill the window`);
            assert.equal(
              [p.projects.show, p.orchestrator.show].filter((x) => x === "over").length <= 1,
              true,
              `${label}: one overlay at a time`,
            );
            // Same inputs, same layout, whichever order got here.
            const key = `${JSON.stringify(s)}|${w}|${widths.projects}`;
            const json = JSON.stringify(p);
            if (seen.has(key)) assert.equal(seen.get(key), json, label);
            else seen.set(key, json);
          }
        }
      }
    }
  }
});

test("topOverlay names the panel Escape closes", () => {
  const s = fresh({ last: "orchestrator" });
  assert.equal(topOverlay(s, panelLayout(s, 800, WIDTHS)), "projects");
  assert.equal(topOverlay(s, panelLayout(s, 1440, WIDTHS)), null);
});
