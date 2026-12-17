// Wrapping top bar: agent sessions in a masonry grid on the left, and every
// other live terminal in a compact column on the right, each scrolling alone.

import { View, div, svg, image } from "gpui-kit";
import { v_flex, h_flex, ScrollHandle, HoverCard, InputState, Input } from "gpui-base";
import {
  agents, terminals, panes, spaces, run, theme, openOverlay, setAgentOrder,
  keys, window as win, exec, notify, checking, layout, shared, focused,
  knownAgents, nextCommand, appHome, readTextFile, writeTextFile, hc, home, setShared,
} from "herdr";

const randomId = (prefix) =>
  prefix + Array.from({ length: 32 }, () => Math.floor(Math.random() * 16).toString(16)).join("");

// exec replaces the login shell, so the login profile loads but the terminal
// ends with the agent rather than a shell.
const agentCommand = (argv) => ["fish", "-lic", "exec $argv[2..]", "fish", ...argv];

const RANK = { blocked: 4, done: 3, working: 2, idle: 1 };

// The card grid: fixed-width cards stacked into columns, each card as tall as
// its content (a linked-parent line and attached sub-session cards add height).
const CARD_W = 232;
const GAP = 6;
const PAD = 6;
const CARD_H = 56;   // project, title and where lines with padding and border
const LINK_H = 16;   // the linked-parent line and its gap
// Sub-sessions an agent started (terminals with no pane of their own) attach
// under its card as small cards: one line each, plus a row per pair of ports.
const SUB_CARD_H = 26;
const SUB_CARD_GAP = 3;
const SUB_PORT_ROW = 21;

// The terminal column: one fixed-width column on the right, one row per
// terminal, and its ports laid out two to a row.
const TERM_W = 300;
// Column padding (8 + 6), its left border, a row's padding (5 + 5) and its
// focused 2px border on both sides.
const TERM_INNER = TERM_W - 8 - 6 - 1 - 10 - 4;
const PORT_GAP = 3;
const PORT_H = 18;
const PORT_CELL_W = Math.floor((TERM_INNER - PORT_GAP) / 2);

const chipLabel = (s) => `${s.command || s.term.program?.name || "server"} :${s.port}`;

function push(map, key, value) {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

// Masonry placement: each card goes into the currently shortest column
// (leftmost on a tie), so cards keep their order and leave no gap beside a tall
// one.
function placeGrid(cards, cols) {
  const heights = Array(cols).fill(0);
  return cards.map((card) => {
    let col = 0;
    for (let c = 1; c < cols; c++) if (heights[c] < heights[col]) col = c;
    const top = heights[col];
    heights[col] = top + card.h + GAP;
    return { ...card, top, col };
  });
}

// The repo a checkout belongs to: the segment after `.worktrees/` or
// `Development/`, else the folder's own name. Space names are usually branches,
// so this is the group an agent is working in.
function repoOf(path) {
  const p = (path ?? "").replace(/\/+$/, "");
  if (!p) return null;
  const worktree = /\/\.?worktrees\/([^/]+)\//.exec(p);
  if (worktree) return worktree[1];
  const dev = /\/Development\/([^/]+)/.exec(p);
  if (dev) return dev[1];
  return p.split("/").pop() || null;
}

// The folder itself, for the terminal column's one-line label.
function folderNameOf(path) {
  const p = (path ?? "").replace(/\/+$/, "");
  return p ? p.split("/").pop() || null : null;
}

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

// The bar is the last root child when the window is inverted (terminals on top).
function isInverted(tree) {
  const children = tree?.children;
  if (!Array.isArray(children) || !children.length) return false;
  const index = children.findIndex((child) => child.id === "agentbar");
  return index > 0 && index === children.length - 1;
}

// The markdown-preview mod's zero-height controller block, wherever the layout
// puts it. Without it the button opens the overlay directly.
function hasMarkdownController(node) {
  if (!node || typeof node !== "object") return false;
  const content = node.content;
  if (content?.mod === "markdown-preview" && content?.props?.controller) return true;
  for (const child of node.children ?? []) {
    if (hasMarkdownController(child)) return true;
  }
  return false;
}

function togglePanel() {
  const panel = find(layout(), "panel");
  if (panel?.hidden) {
    run("layout.select", { stack: "panel-body", child: "files" });
    run("layout.show", { id: "panel" });
  } else {
    run("layout.hide", { id: "panel" });
  }
}

// A control in the draggable bar: the press is its own, not the window's.
const own = (el) =>
  el.on_mouse_down("left", (_e, cx) => cx.stop_propagation())
    .on_mouse_down("right", (_e, cx) => cx.stop_propagation());

// Drops what an agent puts before its title: a status glyph or spinner and the
// separator after it, and Codex's blinking "[ ! ] " mark. Keeps a leading
// bracket, quote or emoji that is part of the title.
function clean(s) {
  return (s ?? "")
    .replace(/^(?:\[ [!.] \] |[✋⏳]️?(?=\s)|(?!(?:\p{Emoji}️|[#*]⃣))[^\p{L}\p{N}\p{Ps}\p{Pi}\p{Emoji_Presentation}])+/u, "")
    .trim();
}

function icon(p, size, color) {
  if (!p?.icon) return null;
  return p.tint
    ? svg(p.icon).size(size).flex_none().text_color(color)
    : image(p.icon).w(size).h(size).flex_none();
}

// The heavy-queue state (written by `hq`): one entry per queued command. Build
// a map of terminal address -> { state, position, cores }. Waiting position is
// the 1-based rank within the waiting list by seq. A terminal with more than one
// entry shows its active one, else its earliest-waiting one. Also carries what
// the header badge and its hover card need: the full task list and totals.
const emptyQueue = () => ({
  byTerminal: new Map(), loaded: false, tasks: [],
  active: 0, activeCores: 0, waiting: 0, budget: null,
});

function parseQueue(raw) {
  const q = emptyQueue();
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    return q;
  }
  const entries = Array.isArray(data?.entries) ? data.entries : [];
  const waiting = entries
    .filter((e) => e.state === "waiting")
    .sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
  const pos = new Map(waiting.map((e, i) => [e.id, i + 1]));
  for (const e of entries) {
    if (!e.terminal) continue;
    const info = e.state === "active"
      ? { state: "active", cores: e.cores }
      : { state: "waiting", position: pos.get(e.id), cores: e.cores };
    const prev = q.byTerminal.get(e.terminal);
    const better = !prev
      || (info.state === "active" && prev.state !== "active")
      || (info.state === "waiting" && prev.state === "waiting"
          && (info.position ?? Infinity) < (prev.position ?? Infinity));
    if (better) q.byTerminal.set(e.terminal, info);
  }
  const budget = Number(data?.budget);
  q.loaded = true;
  q.tasks = entries.map((e) => ({
    id: e.id,
    terminal: e.terminal ?? null,
    state: e.state,
    cores: Number(e.cores) || 0,
    label: e.label || "",
    position: e.state === "waiting" ? (pos.get(e.id) ?? null) : null,
  }));
  q.active = q.tasks.filter((e) => e.state === "active").length;
  q.activeCores = q.tasks.reduce((n, e) => n + (e.state === "active" ? e.cores : 0), 0);
  q.waiting = waiting.length;
  q.budget = Number.isFinite(budget) && budget > 0 ? budget : null;
  return q;
}

// A circle badge for one waiting task, in the pending colour (`working`, the
// gold the heavy queue uses): a filled circle with the waiting position in the
// background colour.
function queueBadge(t, position) {
  const color = t.working;
  return div().size(14).flex_none().rounded(7).bg(color)
    .flex().items_center().justify_center()
    .child(div().text_size(9).font_semibold().line_height(9).text_color(t.background)
      .child(String(position)));
}

function statusGlyph(t, status) {
  if (status === "working") return svg("mods/agent-bar/spinner.svg").size(13).flex_none().text_color(t.working).spin(900);
  if (status === "blocked") return div().size(8).flex_none().rounded(4).bg(t.blocked);
  if (status === "done") return div().size(8).flex_none().rounded(4).bg(t.done);
  return div().size(8).flex_none().rounded(4).border(1.5).border_color(t.idle ?? t.dim);
}

// A card or row's queue glyphs: a running task keeps the normal status glyph,
// then every waiting task shows its own position. Showing all of them (not just
// the earliest) is what makes a lone "#4" on another card readable: #1-#3 are
// visible on the card that owns them.
function queueGlyphs(t, status, entries) {
  const waiting = (entries ?? [])
    .filter((e) => e.state === "waiting" && e.position != null)
    .sort((a, b) => a.position - b.position);
  const active = (entries ?? []).some((e) => e.state === "active");
  return h_flex().gap(3).items_center()
    .when(active || waiting.length === 0, (el) => el.child(statusGlyph(t, status)))
    .children(waiting.map((e) => queueBadge(t, e.position)));
}

// The queue state for a card/row tooltip, or "" when off-queue.
function queueTooltip(entries) {
  if (!entries?.length) return "";
  const parts = entries.map((e) => {
    const cores = `${e.cores} core${e.cores === 1 ? "" : "s"}`;
    return e.state === "active"
      ? `running (${cores})`
      : e.position != null ? `#${e.position} (${cores})` : `waiting (${cores})`;
  });
  return `\nQueue: ${parts.join(" · ")}`;
}

function portOf(addr) {
  const m = /:(\d+)$/.exec(addr ?? "");
  return m ? Number(m[1]) : null;
}

// Prefer the URL the program put in its title (Vite, Next, Rails), else the port.
function urlFor(term, port) {
  const m = /https?:\/\/[^\s"'<>]+/.exec(term.title ?? "");
  if (m && m[0].includes(`:${port}`)) return m[0].replace(/[),.;]+$/, "");
  return `http://localhost:${port}`;
}

// Listening TCP ports, mapped back to the Herdr terminal that owns the process.
// A server started in a shell is a grandchild of the terminal's pid, so walk up.
async function scanServers() {
  const live = terminals().filter((t) => t.state === "live");
  if (!live.length) return new Map();

  let lsof;
  try {
    lsof = await exec("lsof", ["-nP", "-iTCP", "-sTCP:LISTEN", "-F", "pcn"], { timeout: 5000 });
  } catch {
    return new Map();
  }
  if (lsof.code !== 0 && !lsof.stdout) return new Map();

  let ps = { stdout: "" };
  try {
    ps = await exec("ps", ["-axo", "pid=,ppid="], { timeout: 5000 });
  } catch {}

  const listeners = new Map();
  let pid = null;
  for (const line of (lsof.stdout ?? "").split("\n")) {
    if (!line) continue;
    const tag = line[0], val = line.slice(1);
    if (tag === "p") {
      pid = Number(val);
      if (Number.isFinite(pid) && !listeners.has(pid)) listeners.set(pid, { command: "", ports: new Set() });
    } else if (tag === "c" && pid) {
      listeners.get(pid).command = val;
    } else if (tag === "n" && pid) {
      const port = portOf(val);
      if (port) listeners.get(pid).ports.add(port);
    }
  }

  const ppid = new Map();
  for (const line of (ps.stdout ?? "").split("\n")) {
    const [a, b] = line.trim().split(/\s+/).map(Number);
    if (Number.isFinite(a) && Number.isFinite(b)) ppid.set(a, b);
  }

  const byPid = new Map();
  for (const t of live) {
    if (t.pid) byPid.set(t.pid, t);
    if (t.foreground?.pid) byPid.set(t.foreground.pid, t);
  }

  const result = new Map();
  for (const [lpid, info] of listeners) {
    let p = lpid, hops = 0;
    while (p && p > 1 && hops++ < 16) {
      const t = byPid.get(p);
      if (t) {
        // An agent's own control port (Claude Code's IPC listener) is not a server.
        if (t.program?.agent && lpid === t.foreground?.pid) break;
        const entry = result.get(t.address) ?? { terminal: t, ports: new Map() };
        for (const port of info.ports) if (!entry.ports.has(port)) entry.ports.set(port, info.command);
        result.set(t.address, entry);
        break;
      }
      p = ppid.get(p);
    }
  }
  return result;
}

// The key as actually bound, so the hint never lies.
function shortcut(action) {
  const b = keys().find((k) => k.section === "global" && k.action === action);
  if (!b?.keys?.trim()) return "";
  const mac = win()?.platform === "macos";
  const names = mac
    ? { cmd: "⌘", ctrl: "⌃", alt: "⌥", shift: "⇧", fn: "fn" }
    : { cmd: "Super", ctrl: "Ctrl", alt: "Alt", shift: "Shift", fn: "Fn" };
  return b.keys.trim().split(/\s+/).map((stroke) => {
    const parts = stroke.split("-");
    let key = parts.pop();
    if (key === "") { key = "-"; parts.pop(); }
    const held = parts.map((m) => names[m.toLowerCase()] ?? m);
    if (/^[A-Z]$/.test(key)) held.push(mac ? "⇧" : "Shift");
    const label = key.length === 1 ? key.toUpperCase() : key[0].toUpperCase() + key.slice(1).toLowerCase();
    return held.join(mac ? "" : "+") + label;
  }).join(" ");
}

// Systems (the `hsys` CLI in the `systems` item): stored chains from
// systems.json, plus any live label group, each with a derived state.
const SYS = "herdr.system";
const isRunner = (x) => x.labels?.["herdr.system.role"] === "runner";

function parseJson(raw) {
  try {
    const data = JSON.parse(raw ?? "");
    return data && typeof data === "object" && !Array.isArray(data) ? data : {};
  } catch {
    return {};
  }
}

function parseOrder(raw) {
  try {
    const data = JSON.parse(raw ?? "");
    return Array.isArray(data) ? data.filter((x) => typeof x === "string") : [];
  } catch {
    return [];
  }
}

// A stable sorter: names keep the positions recorded in the saved order; names
// not in it yet (new stored systems, new ad-hoc groups) go after them in name
// order. Adding or deleting an ad-hoc system never moves the others.
function orderSystems(list, order) {
  const rank = new Map(order.map((name, i) => [name, i]));
  return [...list].sort((a, b) => {
    const ra = rank.get(a.name);
    const rb = rank.get(b.name);
    if (ra !== undefined && rb !== undefined) return ra - rb;
    if (ra !== undefined) return -1;
    if (rb !== undefined) return 1;
    return a.name.localeCompare(b.name);
  });
}

// Keep the slots of systems that are absent right now (a stopped ad-hoc group
// or a stored system being edited) while applying the new visible order.
function mergeOrder(previous, visible) {
  const shown = new Set(visible);
  const out = [];
  const used = new Set();
  let i = 0;
  for (const name of previous) {
    if (shown.has(name)) {
      while (i < visible.length && used.has(visible[i])) i++;
      if (i < visible.length) {
        out.push(visible[i]);
        used.add(visible[i]);
        i++;
      }
    } else if (!out.includes(name)) {
      out.push(name);
    }
  }
  for (const name of visible) {
    if (!used.has(name)) {
      out.push(name);
      used.add(name);
    }
  }
  return out;
}

function systemsOf(config, state, groups) {
  const names = [...new Set([...Object.keys(config), ...groups.keys()])].sort();
  return names.map((name) => {
    const live = groups.get(name) ?? [];
    const runner = live.find(isRunner) ?? null;
    const members = live.filter((x) => !isRunner(x));
    const st = state[name] ?? {};
    let status = "stopped";
    if (st.state === "stopping" && live.length) status = "stopping";
    else if (st.state === "starting" && runner) status = "starting";
    else if (st.state === "failed") status = "failed";
    else if (members.length) status = "running";
    return {
      name, status, runner, members,
      defined: Boolean(config[name]),
      steps: Array.isArray(config[name]?.steps) ? config[name].steps.length : null,
      ready: st.ready ?? 0,
      total: st.total ?? null,
      waiting: Array.isArray(st.waiting) ? st.waiting : [],
      failed: st.failed ?? null,
    };
  });
}

export default class AgentBar extends View {
  init(_props, cx) {
    this.servers = new Map();
    this.queue = emptyQueue();   // terminal address -> { state, position, cores }, plus totals
    this.sysConfig = {};         // systems.json
    this.sysState = {};          // systems-state.json, written by hsys
    this.sysBusy = new Map();    // system name -> "starting" | "stopping" | "saving" while hsys runs
    this.sysRenaming = null;     // the stopped system whose name is being edited
    this.sysRenameInput = null;  // InputState for that name
    this.sysConfirmDelete = null; // the stopped system awaiting a second click on Delete
    this.sysDangerHover = null;  // id of the red button under the pointer
    this.sysOrder = [];          // systems-order.json: names in the user's order
    this.sysOrderPending = 0;    // order writes in flight, so a scan cannot undo a drop
    this.sysDrag = null;         // { name, order } while a card is dragged
    this.sysScroll = ScrollHandle.new();
    this.scanning = false;
    this.scroll = ScrollHandle.new();     // the card area's width, for the grid
    this.termScroll = ScrollHandle.new(); // the terminal column scrolls alone
    if (checking()) return;
    this.scan(cx);
    cx.timer.every(4000, (cx) => this.scan(cx));
    // The first frame has no viewport yet; redraw once it has one.
    cx.timer.after(120, (cx) => cx.notify());
    // The Claude button needs the agent's own argv and icon.
    cx.spawn(async (cx) => {
      try {
        const list = await knownAgents({});
        this.agent = list.find((a) => a.key === "claude" && a.installed) ?? null;
        cx.notify();
      } catch {}
    });
    cx.spawn(async (cx) => {
      for (;;) {
        const command = await nextCommand();
        if (command === "newClaude") this.newClaude(cx);
        if (command === "toggleColumn") {
          setShared("agent-bar.column", shared("agent-bar.column") === "systems" ? "terminals" : "systems");
        }
        cx.notify();
      }
    });
  }

  /// A new Claude session in the focused folder: a labelled core terminal, so
  /// Herdr shows it as a tab and closes it when Claude exits. `tab.new` would
  /// wrap the agent in a login shell that stays open at a prompt.
  newClaude(cx) {
    const space = spaces().find((s) => s.active);
    const name = this.agent?.name ?? "Claude";
    const spaceId = space?.id ?? randomId("sp");
    const tabId = randomId("tb");
    const folder = focused()?.cwd;
    const args = [
      "run", "--bg", "--no-parent", "--keep",
      "--label", `herdr.space=${spaceId}`,
      "--label", `herdr.tab=${tabId}`,
    ];
    if (folder) args.push("--cwd", folder);
    args.push("--", ...agentCommand(this.agent?.run ?? ["claude"]));
    cx.spawn(async (cx) => {
      const r = await hc(args);
      if (r.code !== 0) {
        notify({
          title: "Could not start Claude",
          body: (r.stderr || r.stdout || "").trim() || "hc run failed",
          level: "error",
        });
        return;
      }
      // Adoption is asynchronous; name the tab once Herdr has it.
      let shown = false;
      for (let i = 0; i < 10 && !shown; i++) {
        if (i) await cx.sleep(100);
        shown = Boolean(spaces().find((s) => s.id === spaceId)?.tabs.some((t) => t.id === tabId));
      }
      if (shown) {
        // Adoption does not take focus, so show the new session ourselves.
        run("space.select", { id: spaceId });
        run("tab.select", { id: tabId });
        run("tab.rename", { id: tabId, name });
      }
    });
  }

  scan(cx) {
    if (this.scanning) return;
    const w = win();
    if (w && !w.visible) return;
    this.scanning = true;
    cx.spawn(async (cx) => {
      try {
        this.servers = await scanServers();
      } catch {
        this.servers = new Map();
      }
      try {
        const raw = await readTextFile(`${home()}/.heavy-queue/state.json`);
        this.queue = raw ? parseQueue(raw) : emptyQueue();
      } catch {
        this.queue = emptyQueue();   // no queue state yet: no badges
      }
      try {
        this.sysConfig = parseJson(await readTextFile(`${appHome()}/systems.json`));
        this.sysState = parseJson(await readTextFile(`${appHome()}/systems-state.json`));
      } catch {
        this.sysConfig = {};
        this.sysState = {};
      }
      try {
        const order = parseOrder(await readTextFile(`${appHome()}/systems-order.json`));
        if (!this.sysOrderPending && !this.sysDrag) this.sysOrder = order;
      } catch {
        if (!this.sysOrderPending && !this.sysDrag) this.sysOrder = [];
      }
      this.scanning = false;
      cx.notify();
    });
  }

  focusTerminal(s) {
    if (s.pane) run("pane.focus", { pane: s.pane });
    else run("terminal.peek", { terminal: s.term.address });
  }

  openLink(url) {
    exec("open", [url], { timeout: 5000 })
      .catch(() => notify({ title: "Could not open link", body: url, level: "error" }));
  }

  // Run hsys from this app's home (the dev window uses its own systems.json),
  // then rescan so the column shows the result.
  hsys(cx, name, busy, args, done) {
    if (this.sysBusy.has(name)) return;
    this.sysBusy.set(name, busy);
    cx.notify();
    const home = appHome();
    cx.spawn(async (cx) => {
      let r;
      try {
        r = await exec("env", [`HERDR_APP_HOME=${home}`, `${home}/bin/hsys`, ...args], { timeout: 300000 });
      } catch (error) {
        r = { code: 1, stdout: "", stderr: String(error?.message ?? error) };
      }
      this.sysBusy.delete(name);
      if (r.code !== 0) {
        notify({
          title: `System ${name}`,
          body: (r.stderr || r.stdout || "").trim() || `hsys ${args[0]} failed`,
          level: "error",
        });
      } else if (args[0] === "save") {
        notify({ title: `Saved ${name}`, body: `Stored in ${home}/systems.json. Edit it to adjust the ready checks.` });
      }
      this.scan(cx);
      cx.notify();
      done?.(r.code === 0);
    });
  }

  // Rename and delete edit systems.json, so they only apply to a stored system
  // that is stopped: its terminals carry the old name in their labels.
  startSysRename(name, cx) {
    this.sysConfirmDelete = null;
    this.sysRenameInput?.release();
    this.sysRenaming = name;
    const input = InputState.new({ value: name, placeholder: "system name" });
    input.on("submit", (_e, cx) => this.commitSysRename(cx));
    this.sysRenameInput = input;
    cx.notify();
    input.focus();
  }

  commitSysRename(cx) {
    const from = this.sysRenaming;
    const input = this.sysRenameInput;
    if (!from || !input) return;
    const to = input.value().trim();
    if (!to || to === from) {
      this.cancelSysRename(cx);
      return;
    }
    this.hsys(cx, from, "renaming", ["rename", from, to], (ok) => {
      if (ok) this.cancelSysRename(cx);
      else input.focus();
    });
  }

  cancelSysRename(cx) {
    this.sysRenameInput?.release();
    this.sysRenameInput = null;
    this.sysRenaming = null;
    cx.notify();
  }

  deleteSys(name, cx) {
    this.sysConfirmDelete = null;
    this.hsys(cx, name, "deleting", ["delete", name]);
  }

  // Record this terminal's tab for the preview, then let its controller open or
  // close the window. Falls back to mod.open where the layout has no controller.
  async openMarkdownPreview(focus) {
    const f = focus ?? focused();
    const request = {
      terminal: f?.terminal ?? null,
      tab: f?.tab ?? null,
      folder: f?.cwd ?? null,
      focus: true,
      at: Date.now() / 1000,
    };
    const path = `${appHome()}/markdown-preview-request.json`;
    let previous = null;
    try {
      previous = await readTextFile(path);
    } catch {}
    try {
      await writeTextFile(path, JSON.stringify(request), previous);
    } catch (error) {
      notify({
        title: "Markdown review",
        body: `Could not write the request: ${error?.message ?? error}`,
        level: "error",
      });
      return;
    }
    if (hasMarkdownController(layout())) run("markdown-preview.toggle");
    else run("mod.open", { name: "markdown-preview" });
  }

  // Open Kaleidoscope's live changeset watch on this folder, the same URL the
  // `kwatch` fish alias uses, so the app follows the agent's edits as they land.
  async openKaleidoscope(path) {
    if (!path) {
      notify({ title: "Kaleidoscope", body: "No folder is focused.", level: "warning" });
      return;
    }
    try {
      const result = await exec("open", ["--background", `kaleidoscope://changeset?path=${path}`], { timeout: 10000 });
      if (result.code !== 0) throw new Error((result.stderr || result.stdout || "").trim());
    } catch (error) {
      notify({ title: "Could not open Kaleidoscope", body: String(error?.message ?? error), level: "error" });
    }
  }

  // A port in the terminal column's fixed two-column grid: the label truncates
  // with an ellipsis, the ↗ still opens the URL. `width` lets a card's narrower
  // sub-session port grid reuse the same cell.
  portCell(t, s, width = PORT_CELL_W) {
    return own(h_flex())
      .id(`tc-${s.term.address}-${s.port}`)
      .w(width)
      .flex_none()
      .h(PORT_H)
      .pl(3)
      .pr(2)
      .gap(2)
      .rounded(3)
      .bg(t.raised)
      .items_center()
      .cursor_pointer()
      .hover((el) => el.bg(t.hover))
      .tooltip(`${s.url}\nClick to focus the terminal; ↗ opens the link`)
      .on_click((_e, cx) => { cx.stop_propagation(); this.focusTerminal(s); })
      .child(svg("mods/agent-bar/server.svg").size(9).flex_none().text_color(t.dim))
      .child(div().flex_1().min_w(0).truncate().line_height(1.4).text_size(9.5).text_color(t.muted).child(chipLabel(s)))
      .child(
        own(div())
          .id(`tc-open-${s.term.address}-${s.port}`)
          .px(1)
          .rounded(2)
          .text_color(t.dim)
          .cursor_pointer()
          .hover((el) => el.bg(t.selected).text_color(t.foreground))
          .tooltip(s.url)
          .on_click((_e, cx) => { cx.stop_propagation(); this.openLink(s.url); })
          .child(div().text_size(10).child("↗")),
      );
  }

  // Dragging a system card re-orders the column live as the pointer enters
  // another card; releasing merges the visible order with the saved one and
  // writes systems-order.json.
  startSysDrag(name, names, cx) {
    if (this.sysRenaming === name) return;
    cx.stop_propagation();
    this.sysDrag = { name, order: mergeOrder(this.sysOrder, names) };
    cx.notify();
  }

  sysDragHover(name, hovered, names, cx) {
    const drag = this.sysDrag;
    if (!hovered || !drag || drag.name === name) return;
    for (const n of names) if (!drag.order.includes(n)) drag.order.push(n);
    const from = drag.order.indexOf(drag.name);
    const to = drag.order.indexOf(name);
    if (from < 0 || to < 0 || from === to) return;
    drag.order.splice(from, 1);
    drag.order.splice(to, 0, drag.name);
    cx.notify();
  }

  endSysDrag(cx) {
    const drag = this.sysDrag;
    if (!drag) return;
    this.sysDrag = null;
    this.sysOrder = drag.order;
    this.saveSysOrder(drag.order);
    cx.notify();
  }

  async saveSysOrder(order) {
    this.sysOrderPending++;
    const path = `${appHome()}/systems-order.json`;
    try {
      let previous = null;
      try {
        previous = await readTextFile(path);
      } catch {}
      await writeTextFile(path, JSON.stringify(order, null, 2), previous);
    } catch {}
    this.sysOrderPending--;
  }

  render(cx) {
    const t = theme();
    const todayKind = shared("first-start.todayKind");
    const w = win() ?? {};
    const focus = focused();
    const qinfo = this.queue ?? emptyQueue();
    const queueFor = (addr) => (addr ? qinfo.tasks.filter((e) => e.terminal === addr) : []);
    const all = agents();
    const terms = terminals();
    const paneMap = new Map(panes().filter((p) => p.terminal).map((p) => [p.terminal, p.pane]));
    const paneCwd = new Map(panes().map((p) => [p.pane, p.cwd]));
    const spaceFolder = new Map(spaces().map((s) => [s.id, s.folder]));
    const byAddr = new Map(terms.map((x) => [x.address, x]));
    const live = new Map(terms.filter((x) => x.state === "live").map((x) => [x.address, x]));
    const agentAddrs = new Set(all.map((a) => a.address));
    const agentByAddr = new Map(all.map((a) => [a.address, a]));

    // Agents are the grid's cards. A sub-session (a terminal an agent started
    // without a pane of its own) attaches under its agent's card; every other
    // live terminal goes to the right column. `cardAddrs` still names the
    // terminals that can own a link.
    const cardAddrs = new Set(agentAddrs);
    const shells = [];
    const transient = [];
    const liveAncestor = (addr) => {
      let p = byAddr.get(addr)?.parent, hops = 0;
      while (p && hops++ < 12) {
        if (byAddr.get(p)) return true;
        p = byAddr.get(p)?.parent;
      }
      return false;
    };
    // The nearest agent above a terminal: the card its sub-session attaches to.
    const agentAncestor = (addr) => {
      let p = byAddr.get(addr)?.parent, hops = 0;
      while (p && hops++ < 12) {
        if (agentAddrs.has(p)) return p;
        p = byAddr.get(p)?.parent;
      }
      return null;
    };
    // System terminals show only under the Systems tab, grouped by system.
    const sysGroups = new Map();
    for (const x of terms) {
      if (x.state === "live" && x.labels?.[SYS]) push(sysGroups, x.labels[SYS], x);
    }
    for (const list of sysGroups.values()) list.sort((a, b) => (a.created_ms ?? 0) - (b.created_ms ?? 0));
    const subsByAgent = new Map();
    for (const x of terms) {
      if (x.state !== "live" || agentAddrs.has(x.address) || x.labels?.[SYS]) continue;
      const popped = paneMap.has(x.address) || Boolean(x.labels?.["herdr.space"]);
      if (!popped) {
        const owner = agentAncestor(x.address);
        if (owner) {
          push(subsByAgent, owner, x);
          continue;
        }
      }
      if (popped || !liveAncestor(x.address)) {
        cardAddrs.add(x.address);
        shells.push(x);
      } else {
        transient.push(x);
      }
    }
    // Sub-sessions of `root` in tree order, each with its depth and whether it
    // is its parent's last child (for the tree connector on its card).
    const subsOf = (root) => {
      const list = subsByAgent.get(root) ?? [];
      if (!list.length) return [];
      const mine = new Set(list.map((x) => x.address));
      const kids = new Map();
      for (const x of list) {
        const p = x.parent;
        push(kids, p === root || mine.has(p) ? p : root, x);
      }
      const out = [];
      const seen = new Set();
      const walk = (addr, depth) => {
        const children = (kids.get(addr) ?? []).filter((x) => !seen.has(x.address));
        children.forEach((x, i) => {
          seen.add(x.address);
          const last = i === children.length - 1;
          out.push({ x, depth, last });
          walk(x.address, depth + 1);
        });
      };
      walk(root, 0);
      return out;
    };
    const parentCard = (addr) => {
      let p = byAddr.get(addr)?.parent, hops = 0;
      while (p && hops++ < 12) {
        if (cardAddrs.has(p)) return p;
        p = byAddr.get(p)?.parent;
      }
      return null;
    };
    const nameOf = (addr) => {
      const a = agentByAddr.get(addr);
      if (a) return clean(a.title) || (/^\d+$/.test(a.tab_name ?? "") ? "" : a.tab_name) || a.program?.name || a.address;
      const x = byAddr.get(addr);
      return clean(x?.title) || x?.name || x?.foreground?.command || x?.program?.name || addr;
    };

    // Ports belong to the terminal that listens: a terminal's row in the column
    // shows them, and a sub-session's attached card does.
    const attached = new Map();
    for (const [addr, entry] of this.servers) {
      const term = live.get(addr);
      if (!term || agentAddrs.has(addr)) continue;
      const pane = paneMap.get(addr) ?? null;
      const servers = [...entry.ports].map(([port, command]) => ({
        term, pane, port, command, url: urlFor(term, port),
      }));
      if (servers.length) attached.set(addr, servers);
    }

    const sorted = [...all].sort((x, y) =>
      (y.pinned ? 1 : 0) - (x.pinned ? 1 : 0) ||
      (RANK[y.status] ?? 0) - (RANK[x.status] ?? 0) ||
      (y.seq ?? 0) - (x.seq ?? 0));
    setAgentOrder(sorted.map((a) => a.address));

    // Cards in display order: roots first, each popped-out child directly after
    // its parent so the link sits beside it. Only agents live in the grid now.
    const order = sorted.map((a) => a.address);
    const parentOf = new Map(order.map((addr) => [addr, parentCard(addr)]));
    const kids = new Map();
    for (const addr of order) {
      const p = parentOf.get(addr);
      if (p && p !== addr) push(kids, p, addr);
    }
    const seen = new Set();
    const flat = [];
    const walk = (addr) => {
      if (seen.has(addr)) return;
      seen.add(addr);
      flat.push(addr);
      for (const child of kids.get(addr) ?? []) walk(child);
    };
    for (const addr of order) if (!parentOf.get(addr)) walk(addr);
    for (const addr of order) walk(addr);

    const sysButton = (id, label, tip, onClick, strong) => own(div())
      .id(id)
      .flex_none()
      .px(6)
      .h(18)
      .rounded(4)
      .flex()
      .items_center()
      .bg(strong ? t.solid : t.raised)
      .text_size(10)
      .font_medium()
      .text_color(strong ? t.solid_foreground : t.muted)
      .cursor_pointer()
      .hover((el) => el.bg(strong ? t.accent : t.hover))
      .tooltip(tip)
      .on_click((_e, cx) => { cx.stop_propagation(); onClick(cx); })
      .child(label);

    // The same control, but red: used for delete, and for the click that confirms it.
    // The hovered state is kept on the view because an svg does not take the
    // colour a `hover` style gives its parent; its icon is tinted explicitly.
    const sysDangerButton = (id, label, tip, onClick, iconPath = null) => {
      const hot = this.sysDangerHover === id;
      const el = own(div())
        .id(id)
        .flex_none()
        .px(6)
        .h(18)
        .gap(3)
        .rounded(4)
        .flex()
        .items_center()
        .bg(hot ? t.blocked : `${t.blocked}26`)
        .text_size(10)
        .font_medium()
        .text_color(hot ? t.solid_foreground : t.blocked)
        .cursor_pointer()
        .on_hover((hovered, cx) => {
          if (hovered === (this.sysDangerHover === id)) return;
          this.sysDangerHover = hovered ? id : null;
          cx.notify();
        })
        .tooltip(tip)
        .on_click((_e, cx) => { cx.stop_propagation(); onClick(cx); });
      return iconPath
        ? el.child(svg(iconPath).size(11).flex_none().text_color(hot ? t.solid_foreground : t.blocked)).child(label)
        : el.child(label);
    };

    // Ports in a fixed two-column grid: a short one keeps its half, a long one
    // truncates rather than pushing the grid around.
    const portGrid = (servers) =>
      h_flex().flex_wrap().gap(PORT_GAP)
        .children(servers.map((s) => this.portCell(t, s)));

    // One row per non-agent terminal: status, icon, project, then its ports.
    // A system member also gets its own restart chip on the row.
    const terminalRow = (term, override = null, restart = null) => {
      const pane = paneMap.get(term.address) ?? null;
      const servers = attached.get(term.address) ?? [];
      const entries = queueFor(term.address);
      const info = tabInfo.get(term.labels?.["herdr.tab"] ?? term.tab);
      const path = paneCwd.get(pane) ?? info?.space?.folder ?? term.labels?.["herdr.system.cwd"] ?? null;
      const folder = folderNameOf(path) ?? nameOf(term.address);
      // A worktree folder is the branch, so name the repo too; the tooltip has
      // the full path.
      const project = repoOf(path);
      const label = override ?? (project && project !== folder ? `${project} · ${folder}` : folder);
      const pic = icon(term.program, 13, t.muted);
      const link = parentCard(term.address);
      const isFocused = Boolean(focus
        && ((pane && focus.pane === pane) || focus.terminal === term.address));
      return own(v_flex())
        .id(`ab-term-${term.address}`)
        .w_full()
        .flex_none()
        .p(5)
        .gap(3)
        .rounded(7)
        .border(isFocused ? 2 : 1)
        .border_color(isFocused ? t.accent : t.border)
        .bg(isFocused ? `${t.accent}2e` : t.surface)
        .cursor_pointer()
        .hover((el) => el.bg(isFocused ? `${t.accent}3d` : t.hover))
        .tooltip(`${term.labels?.["herdr.system.cmd"] ? `${term.labels["herdr.system.cmd"]}\n` : ""}${path ?? folder}${link ? `\nunder ${nameOf(link)}` : ""}${term.status ? `\n${term.status}` : ""}${queueTooltip(entries)}`)
        .on_click(() => pane
          ? run("pane.focus", { pane })
          : run("terminal.peek", { terminal: term.address }))
        .on_mouse_down("right", () => openOverlay({
          mod: "menu", kind: "popup", width: 200,
          props: { tab: "pane", target: { pane, terminal: term.address } },
        }))
        .child(
          h_flex().w_full().gap(5).items_center()
            .when(entries.length > 0, (el) => el.child(queueGlyphs(t, term.status, entries)))
            .when(entries.length === 0 && Boolean(term.status), (el) => el.child(statusGlyph(t, term.status)))
            .when(entries.length === 0 && !term.status, (el) => el.child(
              div().size(8).flex_none().rounded(4).border(1.5).border_color(t.idle ?? t.dim),
            ))
            .when(Boolean(pic), (el) => el.child(pic))
            .when(!pic, (el) => el.child(svg("mods/agent-bar/terminal.svg").size(13).flex_none().text_color(t.muted)))
            .child(div().flex_1().min_w(0).truncate().line_height(1.4).text_size(11.5).font_medium()
              .text_color(isFocused ? t.foreground : t.muted).child(label))
            .when(Boolean(restart), (el) => el.child(
              sysButton(restart.id, "↻", restart.tip, (cx) => restart.run(cx), false))),
        )
        .when(servers.length > 0, (el) => el.child(portGrid(servers)));
    };

    // A sub-session's card, attached under its agent's card: status, icon, name
    // and any ports it listens on. Clicking focuses it when it has a pane, else
    // peeks at it; nested sub-sessions are indented and carry a tree connector.
    const subCard = (x, depth, last) => {
      const pane = paneMap.get(x.address) ?? null;
      const servers = attached.get(x.address) ?? [];
      const entries = queueFor(x.address);
      const name = x.name || x.template || x.program?.name || x.address;
      const pic = icon(x.program, 12, t.muted);
      // A sub-session without a pane reports raw words; error is blocked, and
      // done is not its own news (it reports to its parent), so it reads idle.
      const status = x.status === "error" ? "blocked" : x.status === "done" ? "idle" : x.status;
      const isFocused = Boolean(focus
        && ((pane && focus.pane === pane) || focus.terminal === x.address));
      const path = x.cwd ?? null;
      // Two port cells across the card's inner width, after the depth indent.
      const portW = Math.floor((CARD_W - 4 - 12 - 2 - 10 - depth * 8 - PORT_GAP) / 2);
      let el = own(v_flex())
        .id(`ab-sub-${x.address}`)
        .w_full()
        .flex_none()
        .pl(5 + depth * 8)
        .pr(5)
        .py(4)
        .gap(3)
        .rounded(6)
        .border(1)
        .border_color(isFocused ? t.accent : t.border)
        .bg(isFocused ? `${t.accent}2e` : t.raised)
        .cursor_pointer()
        .hover((hover) => hover.bg(isFocused ? `${t.accent}3d` : t.hover))
        .tooltip(`${name}${path ? `\n${path}` : ""}${status ? `\n${status}` : ""}${queueTooltip(entries)}`)
        .on_click((_e, cx) => {
          cx.stop_propagation();
          if (pane) run("pane.focus", { pane });
          else run("terminal.peek", { terminal: x.address });
        })
        .on_mouse_down("right", (_e, cx) => {
          cx.stop_propagation();
          openOverlay({
            mod: "menu", kind: "popup", width: 200,
            props: { tab: "pane", target: { pane, terminal: x.address } },
          });
        })
        .child(
          h_flex().w_full().gap(4).items_center()
            .child(div().flex_none().text_size(9.5).text_color(t.dim).child(last ? "└─" : "├─"))
            .when(entries.length > 0, (child) => child.child(queueGlyphs(t, status, entries)))
            .when(entries.length === 0 && Boolean(status), (child) => child.child(statusGlyph(t, status)))
            .when(entries.length === 0 && !status, (child) => child.child(
              div().size(7).flex_none().rounded(4).border(1.2).border_color(t.dim),
            ))
            .when(Boolean(pic), (child) => child.child(pic))
            .when(!pic, (child) => child.child(svg("mods/agent-bar/terminal.svg").size(12).flex_none().text_color(t.muted)))
            .child(div().flex_1().min_w(0).truncate().line_height(1.4).text_size(11).font_medium()
              .text_color(isFocused || status === "working" ? t.foreground : t.muted).child(name))
            .when(status === "blocked", (child) => child.child(
              div().px(4).h(14).rounded(3).bg(t.blocked + "26").text_size(9).font_semibold()
                .text_color(t.blocked).flex().items_center().child("Needs you"),
            )),
        );
      if (servers.length > 0) {
        el = el.child(
          h_flex().flex_wrap().gap(PORT_GAP)
            .children(servers.map((s) => this.portCell(t, s, portW))),
        );
      }
      return el;
    };

    // The height of an attached sub-session card, with its ports.
    const subCardH = (x) => {
      const servers = attached.get(x.address) ?? [];
      const rows = Math.ceil(servers.length / 2);
      return SUB_CARD_H + (rows ? rows * SUB_PORT_ROW : 0);
    };
    // The height an agent card needs: its own content plus any attached cards.
    const cardH = (link, subs) => CARD_H
      + (link ? LINK_H : 0)
      + (subs.length
        ? 1 + subs.reduce((n, s) => n + subCardH(s.x), 0) + (subs.length - 1) * SUB_CARD_GAP
        : 0);

    const needs = all.filter((a) => a.status === "blocked").length;
    const cleanup = shared("branch-cleanup") ?? {};
    const cleanupTotal = Number(cleanup.total) || 0;
    const cleaning = shared("branch-cleanup.cleaning") ?? {};
    const cleaningCount = Number(cleaning.count) || 0;

    const card = (a) => {
      const name = nameOf(a.address);
      const entries = queueFor(a.address);
      const machine = a.address.includes("/") ? a.address.split("/")[0] : null;
      const pic = icon(a.program, 15, t.foreground);
      const tab = a.tab_name && !/^\d+$/.test(a.tab_name) ? a.tab_name : null;
      const where = [a.space_name, tab].filter(Boolean).join(" · ");
      // The project sits in tiny text above the title: a space is usually named
      // after a branch, so it cannot say which checkout the agent works in.
      const project = repoOf(paneCwd.get(a.pane) ?? spaceFolder.get(a.space));
      const link = parentOf.get(a.address) ?? null;
      const siblings = link ? (kids.get(link) ?? []) : [];
      const lastSibling = siblings[siblings.length - 1] === a.address;
      const subs = subsOf(a.address);
      const h = cardH(link, subs);
      let el = own(v_flex())
        .id(`ab-${a.address}`)
        .w(CARD_W)
        .flex_none()
        .px(6)
        .pt(2)
        .pb(3)
        .gap(1)
        .rounded(9)
        .border(a.focused ? 2 : 1)
        .border_color(a.focused ? t.accent : t.border)
        .bg(a.focused ? `${t.accent}2e` : t.surface)
        .cursor_pointer()
        .hover((el) => el.bg(a.focused ? `${t.accent}3d` : t.hover))
        .tooltip(`${name}${project ? `\n${project}` : ""}\n${where}${machine ? ` · ${machine}` : ""}${link ? `\nunder ${nameOf(link)}` : ""}${queueTooltip(entries)}`)
        .on_click(() => run("pane.focus", { pane: a.pane }))
        .on_mouse_down("right", () => openOverlay({
          mod: "menu", kind: "popup", width: 200,
          props: { tab: "pane", target: { pane: a.pane, terminal: a.address } },
        }))
        // The default line height does not scale with the app's zoom, so a card's
        // text clips at the bottom when zoomed in; an explicit multiplier scales.
        .child(
          div().min_w(0).truncate().line_height(1.4).text_size(9).text_color(t.dim)
            .child(project ?? ""),
        )
        .when(Boolean(link), (el) => el.child(
          div().h(15).min_w(0).truncate().line_height(1.4).text_size(9.5).text_color(t.muted)
            .child(`${lastSibling ? "└─" : "├─"} ${nameOf(link)}`),
        ))
        .child(
          h_flex().gap(6).items_center()
            .child(queueGlyphs(t, a.status, entries))
            .when(Boolean(pic), (el) => el.child(pic))
            .child(div().flex_1().min_w(0).truncate().line_height(1.4).text_size(12.5).font_medium()
              .text_color(a.status === "idle" && !a.focused ? t.muted : t.foreground).child(name))
            .when(a.pinned, (el) => el.child(svg("mods/agent-bar/pin.svg").size(11).flex_none().text_color(t.dim))),
        )
        .child(
          h_flex().gap(4).items_center()
            .child(div().flex_1().min_w(0).truncate().line_height(1.4).text_size(10.5).text_color(t.dim).child(where))
            .when(Boolean(machine), (el) => el.child(div().text_size(9.5).text_color(t.dim).child(machine)))
            .when(a.status === "blocked", (el) => el.child(
              div().px(4).h(14).rounded(3).bg(t.blocked + "26").text_size(9.5).font_semibold()
                .text_color(t.blocked).flex().items_center().child("Needs you"),
            )),
        );
      if (subs.length) {
        let attachedCards = v_flex().w_full().flex_none().gap(SUB_CARD_GAP);
        for (const sub of subs) attachedCards = attachedCards.child(subCard(sub.x, sub.depth, sub.last));
        el = el.child(attachedCards);
      }
      return { el, h };
    };

    const tabInfo = new Map();
    for (const s of spaces()) for (const tab of s.tabs) tabInfo.set(tab.id, { space: s, tab });

    const iconButton = (id, name, onClick, tip) =>
      own(div())
        .id(id)
        .p(5)
        .rounded(6)
        .text_color(t.dim)
        .cursor_pointer()
        .hover((el) => el.bg(t.hover).text_color(t.foreground))
        .tooltip(tip)
        .on_click(onClick)
        .child(svg(`mods/agent-bar/${name}.svg`).size(14));

    const here = focused()?.cwd ?? null;
    const hereName = here ? here.replace(/\/+$/, "").split("/").pop() : null;
    const termHint = shortcut("space.new");
    const openTerminal = own(h_flex())
      .id("ab-terminal")
      .h(26)
      .pl(7)
      .pr(9)
      .gap(5)
      .rounded(6)
      .bg(t.raised)
      .items_center()
      .cursor_pointer()
      .hover((el) => el.bg(t.hover))
      .tooltip(here ? `New terminal in ${here}` : "New terminal")
      .on_click(() => run("space.new"))
      .child(svg("mods/agent-bar/terminal.svg").size(12).flex_none().text_color(t.muted))
      .child(div().max_w(220).truncate().text_size(11.5).text_color(t.muted)
        .child(hereName ? `Open Terminal in ${hereName}` : "Open Terminal"))
      .when(Boolean(termHint), (el) => el.child(div().text_size(9.5).text_color(t.dim).child(termHint)));

    const hint = shortcut("mod.open:new-task");
    const newTask = own(h_flex())
      .id("ab-new-task")
      .h(26)
      .pl(7)
      .pr(9)
      .gap(5)
      .rounded(6)
      .bg(t.solid)
      .items_center()
      .cursor_pointer()
      .hover((el) => el.bg(t.accent))
      .tooltip("New task")
      .on_click(() => openOverlay({ mod: "new-task", kind: "dialog", width: 880, height: 720 }))
      .child(svg("mods/agent-bar/plus.svg").size(11).flex_none().text_color(t.solid_foreground))
      .child(div().text_size(11.5).font_medium().text_color(t.solid_foreground).child("New Task"))
      .when(Boolean(hint), (el) => el.child(div().text_size(9.5).text_color(t.solid_foreground).child(hint)));

    const claudeHint = shortcut("agent-bar.newClaude");
    const claudeIcon = icon(this.agent, 12, t.muted);
    const newClaude = own(h_flex())
      .id("ab-claude")
      .h(26)
      .pl(7)
      .pr(9)
      .gap(5)
      .rounded(6)
      .bg(t.raised)
      .items_center()
      .cursor_pointer()
      .hover((el) => el.bg(t.hover))
      .tooltip(here ? `New Claude session in ${here}` : "New Claude session")
      .on_click((_e, cx) => this.newClaude(cx))
      .when(Boolean(claudeIcon), (el) => el.child(claudeIcon))
      .when(!claudeIcon, (el) => el.child(svg("mods/agent-bar/plus.svg").size(11).flex_none().text_color(t.muted)))
      .child(div().text_size(11.5).text_color(t.muted).child("New Claude Session"))
      .when(Boolean(claudeHint), (el) => el.child(div().text_size(9.5).text_color(t.dim).child(claudeHint)));

    const markdownButton = own(h_flex())
      .id("ab-markdown")
      .h(24)
      .pl(6)
      .pr(8)
      .gap(4)
      .rounded(6)
      .bg(t.raised)
      .items_center()
      .cursor_pointer()
      .hover((el) => el.bg(t.hover))
      .tooltip("Review the changed Markdown in this tab")
      .on_click(() => void this.openMarkdownPreview(focus))
      .child(svg("mods/agent-bar/markdown.svg").size(12).flex_none().text_color(t.muted))
      .child(div().text_size(10.5).text_color(t.muted).child("Markdown"));

    // Kaleidoscope's live diff of the focused folder; the icon is the app's own,
    // so it stays full colour rather than taking the theme tint.
    const kaleidoscopeButton = own(div())
      .id("ab-kaleidoscope")
      .size(24)
      .rounded(6)
      .bg(t.raised)
      .flex().items_center().justify_center()
      .cursor_pointer()
      .hover((el) => el.bg(t.hover))
      .tooltip(here ? `Watch ${here} in Kaleidoscope` : "Watch this folder in Kaleidoscope")
      .on_click((_e, cx) => { cx.stop_propagation(); void this.openKaleidoscope(here); })
      .child(image("mods/agent-bar/kaleidoscope.png").w(14).h(14).flex_none());

    const dayoff = todayKind === "dayoff";
    // Day off is green; status `done` is blue in themes like Herdr 98.
    const green = t.ansi2 ?? t.done;
    const dayButton = own(h_flex())
      .id("ab-day")
      .h(24)
      .pl(6)
      .pr(8)
      .gap(4)
      .rounded(6)
      .bg(dayoff ? `${green}1f` : t.raised)
      .items_center()
      .cursor_pointer()
      .hover((el) => el.bg(dayoff ? `${green}2e` : t.hover))
      .tooltip(dayoff ? "Day off · open the recap" : "Workday · open the recap")
      .on_click(() => run("mod.open", { name: "first-start" }))
      .child(svg(`mods/agent-bar/${dayoff ? "dayoff" : "workday"}.svg`).size(12).flex_none()
        .text_color(dayoff ? green : t.muted))
      .child(div().text_size(10.5)
        .text_color(dayoff ? t.foreground : t.muted).child(dayoff ? "Day off" : "Workday"));

    // The queue badge's hover card: CPU budget, then every task and the cores
    // it asks for, with waiting tasks in their queue order.
    const queueRow = (e) => h_flex()
      .gap(5)
      .items_center()
      .child(div().w(18).flex_none().text_size(9.5)
        .text_color(e.state === "active" ? t.working : t.dim)
        .child(e.state === "active" ? "●" : `#${e.position ?? "?"}`))
      .child(div().min_w(0).flex_1().truncate().text_size(10).text_color(t.foreground)
        .child(e.label || "?"))
      .child(div().flex_none().text_size(9.5).text_color(t.working).child(`${e.cores}c`))
      .when(Boolean(e.terminal), (row) => row.child(
        div().flex_none().max_w(80).truncate().text_size(9.5).text_color(t.dim).child(nameOf(e.terminal))));
    const queueSection = (title, rows) => v_flex()
      .gap(2)
      .child(div().text_size(9).font_semibold().text_color(t.muted).child(title))
      .children(rows);
    const queueCard = () => v_flex()
      .w(300)
      .p(10)
      .gap(7)
      .rounded(8)
      .border(1)
      .border_color(t.border)
      .bg(t.surface)
      .child(v_flex()
        .gap(1)
        .child(div().text_size(11).font_semibold().text_color(t.foreground).child("Heavy queue"))
        .child(div().text_size(10).text_color(t.dim).child([
          qinfo.budget != null ? `${qinfo.budget} cores` : null,
          `${qinfo.activeCores} in use`,
          qinfo.budget != null ? `${Math.max(0, qinfo.budget - qinfo.activeCores)} free` : null,
        ].filter(Boolean).join(" · "))))
      .when(qinfo.active > 0, (el) => el.child(queueSection(
        `Running · ${qinfo.active}`,
        qinfo.tasks.filter((e) => e.state === "active").map(queueRow))))
      .when(qinfo.waiting > 0, (el) => {
        const rows = qinfo.tasks
          .filter((e) => e.state === "waiting")
          .sort((a, b) => (a.position ?? 0) - (b.position ?? 0));
        const cores = rows.reduce((n, e) => n + e.cores, 0);
        return el.child(queueSection(`Waiting · ${rows.length} · ${cores} cores`, rows.map(queueRow)));
      });

    const inverted = isInverted(layout());
    const invertHint = shortcut("tasks-pane.toggleInvert");
    const collapseHint = shortcut("tasks-pane.toggleCollapse");
    const withHint = (text, hint) => (hint ? `${text} (${hint})` : text);

    const header = h_flex()
      .h(34)
      .px(8)
      .gap(7)
      .items_center()
      .when(w.platform === "macos" && w.titlebar === "none" && !w.fullscreen, (el) => el.pl(72))
      .child(newTask)
      .child(newClaude)
      .child(openTerminal)
      .child(div().flex_1())
      .when(cleaningCount > 0, (el) => el.child(
        own(h_flex())
          .id("ab-cleaning")
          .h(24)
          .pl(7)
          .pr(8)
          .gap(5)
          .rounded(6)
          .bg(`${t.working}1f`)
          .items_center()
          .tooltip("Cleanup running in the background")
          .child(svg("mods/agent-bar/spinner.svg").size(11).flex_none().text_color(t.working).spin(900))
          .child(div().text_size(10.5).font_semibold().text_color(t.working).child(`Cleaning ${cleaningCount}…`)),
      ))
      .when(cleaningCount === 0 && cleanupTotal > 0, (el) => el.child(
        own(h_flex())
          .id("ab-cleanup")
          .h(24)
          .pl(7)
          .pr(8)
          .gap(5)
          .rounded(6)
          .bg(`${t.accent}1f`)
          .items_center()
          .cursor_pointer()
          .hover((e) => e.bg(`${t.accent}33`))
          .tooltip(`${cleanup.review ?? 0} to review (${cleanup.ready ?? 0} ready, ${cleanup.risky ?? 0} need a look) · ${cleanup.auto ?? 0} auto-clean · click to review`)
          .on_click(() => run("mod.open", { name: "branch-cleanup" }))
          .child(svg("mods/branch-cleanup/git-branch.svg").size(11).flex_none().text_color(t.accent))
          .child(div().text_size(10.5).font_semibold().text_color(t.accent).child(`${cleanupTotal} to clean`)),
      ))
      .when(needs > 0, (el) => el.child(
        div().px(6).h(20).rounded(5).bg(t.blocked + "26").text_size(10.5).font_semibold()
          .text_color(t.blocked).flex().items_center().child(`${needs} needs you`),
      ))
      .child(h_flex()
        .gap(3)
        .items_center()
        .tooltip(`${all.length} agent session${all.length === 1 ? "" : "s"}`)
        .child(div().text_size(10.5).text_color(t.dim).child(String(all.length)))
        .child(icon(this.agent, 12, t.muted)
          ?? svg("mods/agent-bar/plus.svg").size(11).flex_none().text_color(t.dim)))
      .when(shells.length + transient.length > 0, (el) => {
        const n = shells.length + transient.length;
        return el.child(h_flex()
          .gap(3)
          .items_center()
          .tooltip(`${n} terminal${n === 1 ? "" : "s"}`)
          .child(div().text_size(10.5).text_color(t.dim).child(String(n)))
          .child(svg("mods/agent-bar/terminal.svg").size(12).flex_none().text_color(t.muted)));
      })
      .when(qinfo.loaded, (el) => el.child(
        HoverCard.new("ab-queue")
          .open_delay(200)
          .anchor("bottom_left")
          .trigger(h_flex()
            .gap(3)
            .items_center()
            .child(div().text_size(10.5).text_color(t.dim).child(String(qinfo.tasks.length)))
            .child(svg("mods/agent-bar/queue.svg").size(12).flex_none().text_color(t.working)))
          .content(queueCard()),
      ))
      .child(dayButton)
      .child(markdownButton)
      .child(kaleidoscopeButton)
      .child(iconButton("ab-flip", "swap-vertical", () => run("tasks-pane.toggleInvert"),
        withHint(inverted ? "Move the bar to the top" : "Move the bar to the bottom", invertHint)))
      .child(iconButton("ab-collapse", "collapse", () => run("tasks-pane.toggleCollapse"),
        withHint("Expand terminal area", collapseHint)))
      .child(iconButton("ab-files", "files", togglePanel, "Files"))
      .child(iconButton("ab-palette", "command", () => run("app.palette"), "Commands"))
      .child(iconButton("ab-plus", "plus", () => openOverlay({ mod: "new-menu", kind: "popup", width: 250, height: 512 }), "New tab or agent"));

    // The grid holds agent sessions only; every other terminal is in the column.
    const items = flat.map((addr) => card(agentByAddr.get(addr)));
    // The column follows space and tab order, so rows stay put as ports appear.
    const spaceIndex = new Map(spaces().map((s, i) => [s.id, i]));
    const termRank = (addr) => {
      const term = byAddr.get(addr);
      const info = tabInfo.get(term?.labels?.["herdr.tab"] ?? term?.tab);
      if (!info) return [1e6, 1e6];
      return [spaceIndex.get(info.space.id) ?? 1e6, info.space.tabs.findIndex((tb) => tb.id === info.tab.id)];
    };
    const terminalAddrs = [...new Set([...shells, ...transient].map((x) => x.address))]
      .sort((a, b) => termRank(a)[0] - termRank(b)[0] || termRank(a)[1] - termRank(b)[1]);
    // The scroll area's width is the last frame's; before the first one, assume
    // four columns and correct on the next redraw.
    const viewW = this.scroll.viewport_size().width;
    const avail = Math.max(CARD_W, (viewW || 1120) - PAD * 2);
    const cols = Math.max(1, Math.floor((avail + GAP) / (CARD_W + GAP)));
    const placed = placeGrid(items, cols);
    const gridH = placed.length
      ? Math.max(...placed.map((p) => p.top + p.h)) : 0;

    // The right column's tabs: Systems (running/total) and Terminals.
    const systemList = orderSystems(
      systemsOf(this.sysConfig ?? {}, this.sysState ?? {}, sysGroups),
      this.sysDrag?.order ?? this.sysOrder,
    );
    const systemNames = systemList.map((s) => s.name);
    const sysRunning = systemList.filter((s) => s.status !== "stopped").length;
    const column = shared("agent-bar.column") === "systems" ? "systems" : "terminals";
    const columnTab = (key, label, count) => {
      const on = column === key;
      return own(h_flex())
        .id(`ab-col-${key}`)
        .flex_1()
        .h(22)
        .gap(5)
        .rounded(5)
        .items_center()
        .justify_center()
        .when(on, (el) => el.bg(t.raised))
        .cursor_pointer()
        .hover((el) => el.bg(on ? t.raised : t.hover))
        .on_click(() => setShared("agent-bar.column", key))
        .child(div().text_size(10.5).font_medium().text_color(on ? t.foreground : t.muted).child(label))
        .child(div().text_size(9.5).text_color(on ? t.muted : t.dim).child(count));
    };
    const columnTabs = h_flex()
      .flex_none()
      .mt(2)
      .mb(GAP)
      .p(2)
      .gap(2)
      .rounded(7)
      .bg(t.surface)
      .border(1)
      .border_color(t.border)
      .child(columnTab("systems", "Systems", `${sysRunning}/${systemList.length}`))
      .child(columnTab("terminals", "Terminals", String(terminalAddrs.length)));

    const pill = (text, color) => div()
      .flex_none()
      .max_w(150)
      .truncate()
      .px(5)
      .h(16)
      .rounded(4)
      .bg(`${color}26`)
      .text_size(9.5)
      .font_semibold()
      .line_height(1.6)
      .text_color(color)
      .child(text);

    const systemCard = (sys) => {
      const busy = this.sysBusy.get(sys.name) ?? null;
      const status = busy ?? sys.status;
      const [text, color] = busy === "saving" ? ["saving…", t.working]
        : busy === "restarting" ? ["restarting…", t.working]
        : busy === "renaming" ? ["renaming…", t.working]
        : busy === "deleting" ? ["deleting…", t.working]
        : status === "starting" ? [
          `starting ${sys.ready}/${sys.total ?? sys.steps ?? "?"}${sys.waiting.length ? ` · ${sys.waiting.join(", ")}` : ""}`,
          t.working]
        : status === "stopping" ? ["stopping…", t.working]
        : status === "failed" ? [`failed: ${sys.failed ?? "?"}`, t.blocked]
        : status === "running" ? ["running", t.done]
        : ["stopped", t.dim];
      const live = status !== "stopped";
      const showRunner = sys.runner && (sys.status === "starting" || sys.status === "failed");
      const rows = [
        ...(showRunner ? [terminalRow(sys.runner, "runner")] : []),
        // Each member row carries its own restart chip, so one locked-up
        // process can be re-run without restarting the whole system.
        ...sys.members.map((m) => {
          const stepId = m.labels?.["herdr.system.step"] ?? null;
          const restart = stepId && !busy ? {
            id: `ab-sys-step-${sys.name}-${stepId}`,
            tip: `Restart ${sys.name}/${stepId} only`,
            run: (cx) => this.hsys(cx, sys.name, "restarting", ["restart", sys.name, "--step", stepId]),
          } : null;
          return terminalRow(m, stepId, restart);
        }),
      ];
      const tip = sys.defined
        ? `${sys.name}: ${sys.steps ?? "?"} step${sys.steps === 1 ? "" : "s"} in systems.json`
        : `${sys.name}: started by an agent (ad hoc). Save stores it as a chain.`;
      const canSave = !sys.defined && !busy;
      const canRestart = !busy && live;
      const canToggle = !busy && (sys.defined || live);
      // Rename and Delete only make sense for a stored, stopped system: they
      // edit systems.json, and a live step's labels still carry the old name.
      const canManage = status === "stopped" && !busy && sys.defined;
      const renaming = canManage && this.sysRenaming === sys.name && Boolean(this.sysRenameInput);
      const confirming = canManage && this.sysConfirmDelete === sys.name;
      // Build the card and append its rows with `.child`: children added after a
      // `.when` chain are dropped, so `.children` cannot follow the action row.
      const dragging = this.sysDrag?.name === sys.name;
      let card = v_flex()
        .id(`ab-sys-${sys.name}`)
        .flex_none()
        .p(5)
        .gap(4)
        .rounded(7)
        .border(1)
        .border_color(dragging ? t.accent : status === "failed" ? `${t.blocked}80` : t.border)
        .bg(t.surface)
        .when(dragging, (el) => el.opacity(0.72))
        .cursor_grab()
        .on_mouse_down("left", (_e, cx) => this.startSysDrag(sys.name, systemNames, cx))
        .on_hover((hovered, cx) => this.sysDragHover(sys.name, hovered, systemNames, cx))
        .child(
          h_flex().w_full().gap(5).items_center()
            .tooltip(sys.failed && status === "failed" ? `${tip}\n${sys.failed}` : `${tip}\nDrag to reorder`)
            .when(!renaming, (el) => el.child(
              svg("mods/agent-bar/grip.svg").size(11).flex_none().text_color(t.dim)))
            .when(status === "starting" || status === "stopping" || Boolean(busy),
              (el) => el.child(svg("mods/agent-bar/spinner.svg").size(11).flex_none().text_color(t.working).spin(900)))
            .when(!(status === "starting" || status === "stopping" || Boolean(busy)),
              (el) => el.child(div().size(8).flex_none().rounded(4)
                .when(live, (d) => d.bg(color))
                .when(!live, (d) => d.border(1.5).border_color(t.idle ?? t.dim))))
            .child(renaming
              ? Input.new(this.sysRenameInput)
                .flex_1()
                .min_w(0)
                .h(18)
                .text_size(11.5)
                .text_color(t.foreground)
                .on_key_down((e, cx) => { if (e.key === "escape") this.cancelSysRename(cx); })
              : div().flex_1().min_w(0).truncate().line_height(1.4).text_size(11.5).font_medium()
                .text_color(live ? t.foreground : t.muted)
                .child(sys.defined ? sys.name : `${sys.name} · ad hoc`))
            .child(pill(text, color)),
        );
      // Actions on their own row: Delete and Rename sit on the left, Start on
      // the right, so the primary action is always in the same place.
      if (renaming) {
        card = card.child(
          h_flex().gap(4).items_center()
            .child(sysButton(`ab-sys-rename-save-${sys.name}`, "Rename", "Save the new name to systems.json",
              (cx) => this.commitSysRename(cx), true))
            .child(sysButton(`ab-sys-rename-cancel-${sys.name}`, "Cancel", "Keep the old name",
              (cx) => this.cancelSysRename(cx), false)));
      } else if (confirming) {
        card = card.child(
          h_flex().gap(4).items_center()
            .child(div().min_w(0).truncate().text_size(9.5).text_color(t.dim)
              .child(`Delete ${sys.name}?`))
            .child(sysDangerButton(`ab-sys-delete-ok-${sys.name}`, "Delete",
              "Remove this system from systems.json", (cx) => this.deleteSys(sys.name, cx)))
            .child(sysButton(`ab-sys-delete-cancel-${sys.name}`, "Cancel", "Keep this system",
              (cx) => { this.sysConfirmDelete = null; cx.notify(); }, false)));
      } else if (canSave || canRestart || canToggle || canManage) {
        let left = h_flex().gap(4).items_center();
        if (canManage) {
          left = left.child(
            sysDangerButton(`ab-sys-delete-${sys.name}`, "delete", "Delete this stored system",
              (cx) => { this.sysConfirmDelete = sys.name; cx.notify(); }, "mods/agent-bar/trash.svg"));
          left = left.child(
            sysButton(`ab-sys-rename-${sys.name}`, "Rename", "Rename this stored system",
              (cx) => this.startSysRename(sys.name, cx), false));
        }
        if (canSave) left = left.child(
          sysButton(`ab-sys-save-${sys.name}`, "Save", "Store these terminals in systems.json as a chain",
            (cx) => this.hsys(cx, sys.name, "saving", ["save", sys.name]), false));
        if (canRestart) left = left.child(
          sysButton(`ab-sys-restart-${sys.name}`, "Restart", "Stop every terminal, then start this system again",
            (cx) => this.hsys(cx, sys.name, "restarting", ["restart", sys.name]), false));
        let actions = h_flex().w_full().gap(4).items_center().child(left).child(div().flex_1());
        if (canToggle) actions = actions.child(
          sysButton(`ab-sys-toggle-${sys.name}`, live ? "Stop" : "Start",
            live ? "Stop every terminal in this system, newest first" : "Run this system's chain in a hidden runner",
            (cx) => this.hsys(cx, sys.name, live ? "stopping" : "starting", [live ? "stop" : "start", sys.name]),
            !live));
        card = card.child(actions);
      }
      for (const row of rows) card = card.child(row);
      return card;
    };

    return v_flex()
      .size_full()
      .bg(t.chrome)
      .when(inverted, (el) => el.border_t(1))
      .when(!inverted, (el) => el.border_b(1))
      .border_color(t.border)
      .child(header)
      .child(
        h_flex()
          .w_full()
          .flex_1()
          .min_h(0)
          .items_stretch()
          .child(
            div()
              .flex_1()
              .min_w(0)
              .min_h(0)
              .px(PAD)
              .pb(6)
              .overflow_y_scrollbar()
              .track_scroll(this.scroll)
              .when(items.length === 0, (el) => el.child(
                div().p(10).text_size(11.5).text_color(t.dim).child("No agents yet — start one with + or New Task."),
              ))
              .when(placed.length > 0, (el) => el.child(
                div()
                  .relative()
                  .w_full()
                  .h(gridH)
                  .children(placed.map((p) => p.el
                    .absolute()
                    .left(p.col * (CARD_W + GAP))
                    .top(p.top)
                    .h(p.h))),
              )),
          )
          .child(
            v_flex()
              .w(TERM_W)
              .flex_none()
              .h_full()
              .min_h(0)
              .pl(8)
              .pr(6)
              .pb(6)
              .border_l(1)
              .border_color(t.border)
              .child(columnTabs)
              .when(column === "systems", (el) => el.child(
                v_flex()
                  .flex_1()
                  .min_h(0)
                  .gap(GAP)
                  .overflow_y_scrollbar()
                  .track_scroll(this.sysScroll)
                  .on_window_mouse_up("left", (_e, cx) => this.endSysDrag(cx))
                  .when(systemList.length === 0, (el) => el.child(
                    div().p(8).text_size(10.5).text_color(t.dim)
                      .child("No systems. Add one to systems.json, or start one with hsys run <system> -- <cmd>."),
                  ))
                  .children(systemList.map(systemCard)),
              ))
              .when(column !== "systems", (el) => el.child(
                v_flex()
                  .flex_1()
                  .min_h(0)
                  .gap(GAP)
                  .overflow_y_scrollbar()
                  .track_scroll(this.termScroll)
                  .when(terminalAddrs.length === 0, (el) => el.child(
                    div().p(8).text_size(10.5).text_color(t.dim).child("No terminals."),
                  ))
                  .children(terminalAddrs.map((addr) => terminalRow(byAddr.get(addr)))),
              )),
          ),
      );
  }
}
