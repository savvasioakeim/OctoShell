// Runs inside the page an agent tests, in a world of its own: the page can't see it. It says
// what is on the page in few words and finds where to click. Loaded as text (page.ts).
(() => {
  if (globalThis.octo) return;
  const byRef = new Map();
  const refs = new WeakMap();
  let count = 0;
  let changed = Date.now();
  let pointer = null;
  let ring = null;
  let drawn = null;
  /** What changed last, for a camera that should not miss it. */
  let touched = [];
  new MutationObserver((all) => {
    const own = all.filter((m) => ![...m.addedNodes, ...m.removedNodes].includes(pointer));
    if (!own.length) return;
    changed = Date.now();
    for (const m of own) for (const n of m.addedNodes.length ? m.addedNodes : [m.target]) touched.push({ at: changed, el: n.nodeType === 1 ? n : n.parentElement });
    if (touched.length > 400) touched = touched.slice(-200);
  }).observe(document, { subtree: true, childList: true, attributes: true, characterData: true });

  const refOf = (el) => {
    if (!refs.has(el)) { refs.set(el, `e${++count}`); byRef.set(`e${count}`, new WeakRef(el)); }
    return refs.get(el);
  };
  const short = (s, n = 90) => { s = (s ?? "").replace(/\s+/g, " ").trim(); return s.length > n ? `${s.slice(0, n)}…` : s; };
  const seen = (el) => el.checkVisibility({ visibilityProperty: true }) && (el.getClientRects().length > 0 || getComputedStyle(el).display === "contents");
  const parentOf = (el) => el.assignedSlot ?? el.parentElement ?? el.getRootNode().host ?? null;

  const ROLES = { A: "link", BUTTON: "button", SELECT: "select", TEXTAREA: "field", SUMMARY: "button" };
  const ACTIVE = /^(button|link|checkbox|radio|switch|tab|menuitem|menuitemcheckbox|menuitemradio|option|combobox|textbox|searchbox|slider|spinbutton|treeitem|gridcell)$/;
  /** What it is for a user, or "" for something that only shows. */
  function kind(el) {
    const role = el.getAttribute("role");
    if (role && ACTIVE.test(role)) return role;
    if (el.tagName === "INPUT") return { checkbox: "checkbox", radio: "radio", range: "slider", button: "button", submit: "button", reset: "button", image: "button", hidden: "", file: "file field" }[el.type] ?? "field";
    if (el.tagName === "A" && !el.hasAttribute("href")) return "";
    if (ROLES[el.tagName]) return ROLES[el.tagName];
    if (el.isContentEditable && !el.parentElement?.isContentEditable) return "field";
    if (el.onclick || el.hasAttribute("onclick") || (el.hasAttribute("tabindex") && el.tabIndex >= 0)) return "clickable";
    // What a framework listens to shows only in its pointer.
    if (getComputedStyle(el).cursor === "pointer" && el.parentElement && getComputedStyle(el.parentElement).cursor !== "pointer" && !el.closest("label")) return "clickable";
    return "";
  }
  function nameOf(el) {
    const by = el.getAttribute("aria-labelledby")?.split(/\s+/).map((id) => el.getRootNode().getElementById?.(id)?.textContent).join(" ");
    const typed = /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName);
    return short(by || el.getAttribute("aria-label") || (typed ? [...(el.labels ?? [])].map((l) => l.innerText).join(" ") || el.placeholder || (/^(submit|button|reset)$/.test(el.type) ? el.value : "") || el.name : el.innerText) || el.title || el.querySelector("img[alt]")?.alt || el.querySelector("title")?.textContent);
  }
  function describe(el, what) {
    const is = [];
    if (el.disabled || el.getAttribute("aria-disabled") === "true") is.push("disabled");
    if (el.checked || el.getAttribute("aria-checked") === "true") is.push("checked");
    if (el.getAttribute("aria-selected") === "true") is.push("selected");
    if (el.hasAttribute("aria-expanded")) is.push(el.getAttribute("aria-expanded") === "true" ? "open" : "closed");
    if (el.getAttribute("aria-invalid") === "true" || (el.matches(":user-invalid") && el.validationMessage)) is.push(`invalid${el.validationMessage ? `: ${short(el.validationMessage)}` : ""}`);
    if (el === el.getRootNode().activeElement) is.push("focused");
    if (el.tagName === "SELECT") is.push(`"${short(el.selectedOptions[0]?.text)}" of ${short([...el.options].slice(0, 12).map((o) => o.text).join(", "), 200)}${el.options.length > 12 ? ", …" : ""}`);
    else if (/field|box|slider|spin/.test(what) && what !== "checkbox") {
      const value = el.isContentEditable ? el.innerText : el.value;
      if (value) is.push(`= "${el.type === "password" ? "•".repeat(value.length) : short(value)}"`);
    }
    return `[${refOf(el)} ${what} "${nameOf(el)}"${is.length ? ` ${is.join(", ")}` : ""}]`;
  }

  /** The visible page, a line for each block. */
  function lines() {
    const out = [];
    let line = "";
    const flush = () => { const l = line.replace(/\s+/g, " ").trim(); if (l && l !== "-") out.push(l); line = ""; };
    const walk = (node) => {
      if (node.nodeType === 3) { line += node.data; return; }
      if (node.nodeType !== 1 || /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE|HEAD)$/.test(node.tagName)) return;
      if (!seen(node)) return;
      const css = getComputedStyle(node).display;
      const block = !/^(inline|contents|ruby)/.test(css);
      if (block && css !== "table-cell") flush();
      const what = kind(node);
      if (what) {
        line += ` ${describe(node, what)} `;
        // A card that can be clicked can have its own buttons.
        if (!/^(clickable|gridcell|treeitem)$/.test(what) || !node.querySelector("a[href],button,input,select,textarea,[role]")) { if (block && css !== "table-cell") flush(); return; }
        flush();
      }
      if (/^H[1-6]$/.test(node.tagName)) line += "# ";
      if (node.tagName === "LI") line += "- ";
      if (node.tagName === "IMG" && node.alt) line += ` (picture: ${short(node.alt)}) `;
      if (node.tagName === "CANVAS" || node.tagName === "VIDEO") line += ` (${node.tagName.toLowerCase()}) `;
      if (node.tagName === "DIALOG" || /^(dialog|alertdialog|alert|status)$/.test(node.getAttribute("role") ?? "")) line += `(${node.getAttribute("role") ?? "dialog"}) `;
      if (node.tagName === "IFRAME") {
        const inside = node.contentDocument;
        line += `(frame${inside ? "" : ` of ${node.src.slice(0, 80)}, which can't be read`}) `;
        flush();
        if (inside?.body) walk(inside.body);
      }
      const children = node.shadowRoot ? node.shadowRoot.childNodes : node.tagName === "SLOT" && node.assignedNodes().length ? node.assignedNodes() : node.childNodes;
      for (const c of children) walk(c);
      if (css === "table-cell") line += " | ";
      else if (block) flush();
    };
    if (document.body) walk(document.body);
    flush();
    return out;
  }

  const all = function* (root = document) {
    for (const el of root.querySelectorAll("*")) {
      yield el;
      if (el === pointer) continue;
      if (el.shadowRoot) yield* all(el.shadowRoot);
      if (el.tagName === "IFRAME" && el.contentDocument) yield* all(el.contentDocument);
    }
  };

  /** By ref, or by the words on it. */
  function find({ ref, text }) {
    if (ref) {
      const el = byRef.get(ref)?.deref();
      if (!el?.isConnected) throw new Error(`${ref} is not on the page any more. Read it again.`);
      return el;
    }
    if (!text) throw new Error("say what: a ref, or the text on it");
    const wanted = short(text, 1e4).toLowerCase();
    const can = [...all()].filter((el) => seen(el));
    const named = can.filter((el) => kind(el)).map((el) => ({ el, name: nameOf(el).toLowerCase() }));
    let hits = named.filter((n) => n.name === wanted);
    if (!hits.length) hits = named.filter((n) => n.name.includes(wanted));
    if (!hits.length) {
      const any = can.filter((el) => short(el.innerText, 1e4).toLowerCase() === wanted);
      hits = any.filter((el) => !any.some((o) => o !== el && el.contains(o))).map((el) => ({ el }));
    }
    if (!hits.length) throw new Error(`nothing visible says "${text}"`);
    if (hits.length > 1) throw new Error(`${hits.length} things say "${text}": ${hits.slice(0, 6).map((h) => describe(h.el, kind(h.el) || "text")).join(" ")}. Use a ref.`);
    return hits[0].el;
  }

  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  /** Its place in the window, frames counted in. */
  function place(el) {
    const r = el.getBoundingClientRect();
    let [x, y] = [r.x, r.y];
    for (let w = el.ownerDocument.defaultView; w !== globalThis && w?.frameElement; w = w.parent) {
      const f = w.frameElement.getBoundingClientRect();
      x += f.x + w.frameElement.clientLeft;
      y += f.y + w.frameElement.clientTop;
    }
    return { x, y, width: r.width, height: r.height };
  }

  /** Where to click it, once it stands still and nothing covers it, as for a person. */
  async function target(what) {
    let el, why = "";
    for (const end = Date.now() + 4000; Date.now() < end; await wait(80)) {
      try { el = find(what); } catch (e) { why = e.message; if (/things say/.test(why)) break; continue; }
      if (el.disabled || el.getAttribute("aria-disabled") === "true") { why = `${describe(el, kind(el) || "it")} is disabled`; continue; }
      const a = place(el);
      if (a.y < 0 || a.x < 0 || a.y + a.height > innerHeight || a.x + a.width > innerWidth) el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
      const b = place(el);
      await wait(50);
      const c = place(el);
      if (b.x !== c.x || b.y !== c.y) { why = "it keeps moving"; continue; }
      if (!c.width || !c.height) { why = "it has no size"; continue; }
      const [x, y] = [c.x + c.width / 2, c.y + c.height / 2];
      const own = el.getBoundingClientRect();
      let top = el.ownerDocument.elementFromPoint(own.x + own.width / 2, own.y + own.height / 2);
      while (top?.shadowRoot) { const deeper = top.shadowRoot.elementFromPoint(own.x + own.width / 2, own.y + own.height / 2); if (!deeper || deeper === top) break; top = deeper; }
      let up = top;
      while (up && up !== el) up = parentOf(up);
      const label = top?.closest?.("label");
      if (!up && !el.contains(top) && !(label && label.control === el)) { why = `${top ? describe(top, kind(top) || top.tagName.toLowerCase()) : "something"} covers it`; continue; }
      // Of words, only where they are: what holds them is often as wide as the page.
      let words;
      if (!kind(el)) {
        const range = el.ownerDocument.createRange();
        range.selectNodeContents(el);
        const r = range.getBoundingClientRect();
        if (r.width && r.height) words = { x: c.x + r.x - own.x, y: c.y + r.y - own.y, width: r.width, height: r.height };
      }
      return { x, y, box: c, words, ref: refOf(el), name: describe(el, kind(el) || "text") };
    }
    throw new Error(why);
  }

  /** What `jump` scrolls, scrolled at the pace of a hand. */
  async function rolled(jump, from) {
    const boxes = [];
    for (let el = from; el; el = parentOf(el)) boxes.push([el, el.scrollLeft, el.scrollTop]);
    jump();
    const ways = boxes.map(([el, x, y]) => ({ el, x, y, dx: el.scrollLeft - x, dy: el.scrollTop - y })).filter((w) => w.dx || w.dy);
    if (!ways.length) return;
    const ms = Math.min(800, 350 + Math.max(...ways.map((w) => Math.abs(w.dx) + Math.abs(w.dy))) * 0.4);
    const to = (part) => { for (const w of ways) w.el.scrollTo({ left: w.x + w.dx * part, top: w.y + w.dy * part, behavior: "instant" }); };
    to(0);
    await new Promise((ok) => {
      const began = performance.now();
      const frame = (now) => {
        const t = Math.min(1, Math.max(0, (now - began) / ms));
        to(t * t * (3 - 2 * t));
        if (t < 1) requestAnimationFrame(frame);
        else ok();
      };
      requestAnimationFrame(frame);
    });
  }

  /** The mouse as the user sees it, also in videos: above all, and in nobody's way. */
  function drawMouse() {
    pointer = document.createElement("octo-mouse");
    pointer.setAttribute("aria-hidden", "true");
    pointer.popover = "manual";
    const css = { all: "initial", position: "fixed", inset: "0 auto auto 0", width: "0", height: "0", margin: "0", padding: "0", border: "0", overflow: "visible", "pointer-events": "none", "z-index": "2147483647", display: "block" };
    for (const [k, v] of Object.entries(css)) pointer.style.setProperty(k, v, "important");
    const svg = (name, attributes, parent) => {
      const el = document.createElementNS("http://www.w3.org/2000/svg", name);
      for (const [k, v] of Object.entries(attributes)) el.setAttribute(k, v);
      return parent.appendChild(el);
    };
    const root = drawn = svg("svg", { width: 60, height: 60, viewBox: "-30 -30 60 60" }, pointer.attachShadow({ mode: "closed" }));
    Object.assign(root.style, { position: "absolute", left: "-30px", top: "-30px", pointerEvents: "none" });
    ring = svg("circle", { r: 16, fill: "#7c5cff55", stroke: "#7c5cff", "stroke-width": 2, opacity: 0 }, root);
    svg("path", { d: "M0 0V19L4.6 14.8L7.6 21.6L11 20.1L8.1 13.5H14.2Z", fill: "#111", stroke: "#fff", "stroke-width": 1.6, "stroke-linejoin": "round" }, root);
  }

  globalThis.octo = {
    mouse(x, y, first, pressed) {
      if (!pointer) drawMouse();
      if (!pointer.isConnected) document.documentElement.append(pointer);
      // Again on top of a dialog that opened since.
      if (first && pointer.matches(":popover-open")) pointer.hidePopover();
      if (!pointer.matches(":popover-open")) pointer.showPopover();
      pointer.style.setProperty("translate", `${x}px ${y}px`, "important");
      if (pressed) ring.animate([{ opacity: 1, transform: "scale(.3)" }, { opacity: 0, transform: "scale(1)" }], 450);
    },
    lines,
    element: find,
    target,
    page: () => ({ title: document.title, url: location.href, width: innerWidth, height: innerHeight, scrolled: Math.round(scrollY), long: Math.round(document.documentElement.scrollHeight) }),
    /** The part of the page that changed since then, if any of it can be seen. */
    changedSince(at) {
      let box = null;
      for (const { el } of touched.filter((t) => t.at >= at && t.el?.isConnected && t.el !== document.body && t.el !== document.documentElement && t.el.closest("body") && seen(t.el))) {
        const r = el.getBoundingClientRect();
        const [l, t, right, b] = [Math.max(0, r.left), Math.max(0, r.top), Math.min(innerWidth, r.right), Math.min(innerHeight, r.bottom)];
        if (right <= l || b <= t) continue;
        box = box ? [Math.min(box[0], l), Math.min(box[1], t), Math.max(box[2], right), Math.max(box[3], b)] : [l, t, right, b];
      }
      return box && { x: box[0], y: box[1], width: box[2] - box[0], height: box[3] - box[1] };
    },
    /** Whether one has to scroll to it, and with `go` do so as a person would. */
    async far(what, go) {
      const el = find(what);
      const r = el.getBoundingClientRect();
      if (r.top >= 60 && r.bottom <= innerHeight - 60 && r.left >= 0 && r.right <= innerWidth) return false;
      if (!go) return true;
      await rolled(() => el.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" }), el);
      return true;
    },
    /** The mouse on its way, drawn by the browser itself: no frame is missed. */
    travel(x0, y0, x1, y1, ms) {
      this.mouse(x1, y1, true);
      // The pointer itself takes no animation, as its own style comes before all others.
      drawn.animate(Array.from({ length: 31 }, (_, i) => { const t = i / 30, p = 1 - t * t * (3 - 2 * t); return { translate: `${(x0 - x1) * p}px ${(y0 - y1) * p}px` }; }), { duration: ms });
    },
    quietFor: () => Date.now() - changed,
    says: (text) => (document.body?.innerText ?? "").toLowerCase().includes(text.toLowerCase()),
    clear(what) {
      const el = find(what);
      el.focus();
      if (el.select) el.select();
      else getSelection().selectAllChildren(el);
    },
    choose(what, option) {
      const el = find(what);
      if (el.tagName !== "SELECT") throw new Error("that is not a select: click it and then its option");
      const o = [...el.options].find((x) => x.text.trim() === option || x.value === option);
      if (!o) throw new Error(`it has no "${option}", only: ${short([...el.options].map((x) => x.text).join(", "), 400)}`);
      el.value = o.value;
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
      return describe(el, "select");
    },
    scroll(to, slow) {
      const go = () => scrollTo({ top: to === "top" ? 0 : document.documentElement.scrollHeight, behavior: "instant" });
      return slow ? rolled(go, document.documentElement) : go();
    },
    async show(what) {
      const el = find(what);
      el.scrollIntoView({ block: "center", behavior: "instant" });
      await wait(100);
      return { box: place(el) };
    },
  };
})();
