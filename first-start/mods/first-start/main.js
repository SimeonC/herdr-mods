// First start: a recap of the latest weekday's and the latest weekend/holiday's
// work, plus the local git, PR, ticket and running-agent state. A zero-size
// layout copy opens it once per computer boot; mod.open opens it any time.

import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, ScrollHandle } from "gpui-base";
import {
  agents, appHome, checking, closeOverlay, exec, hc, knownAgents, nextCommand,
  notify, openOverlay, panes, props, readTextFile, run, setShared, shared,
  spaces, terminals, theme, watchFolder, writeTextFile,
} from "herdr";

// Herdr's tab.new wraps the program in a login shell that stays open, leaving
// a prompt after an agent exits. Start a labelled core terminal instead: Herdr
// shows it as a tab and closes it when the program exits.
const randomId = (prefix) =>
  prefix + Array.from({ length: 32 }, () => Math.floor(Math.random() * 16).toString(16)).join("");

// exec replaces the login shell, so the login profile loads but the terminal
// ends with the agent rather than a shell.
const agentCommand = (argv) => ["fish", "-lic", "exec $argv[2..]", "fish", ...argv];

const CACHE_VERSION = 1;
const MAX_CACHE_BYTES = 900 * 1024;
const BOOT_DELAY = 1400;
// Claude Code hooks keep the session index and cache current as sessions run;
// the dialog just rolls the cached view for today and renders it. The
// background copy refreshes the local work (git, PRs, tickets) when its scan
// in the cache is older than CACHE_MAX_AGE.
const CACHE_MAX_AGE = 5 * 60 * 1000;

const dataDir = () => `${appHome()}/first-start`;
const cachePath = () => `${dataDir()}/cache.json`;
const legacyCachePath = () => `${appHome()}/first-start-cache.json`;
const statePath = () => `${appHome()}/first-start-state.json`;
const configPath = () => `${appHome()}/first-start.json`;
const scriptPath = () => `${appHome()}/mods/first-start/recap.py`;

const own = (el) =>
  el.on_mouse_down("left", (_e, cx) => cx.stop_propagation())
    .on_mouse_down("right", (_e, cx) => cx.stop_propagation());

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

function systemGroups() {
  const groups = new Map();
  for (const term of terminals()) {
    if (term.state !== "live") continue;
    const name = term.labels?.[SYS];
    if (!name) continue;
    const list = groups.get(name) ?? [];
    list.push(term);
    groups.set(name, list);
  }
  for (const list of groups.values()) list.sort((a, b) => (a.created_ms ?? 0) - (b.created_ms ?? 0));
  return groups;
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

function ago(ms) {
  if (!ms) return "";
  const sec = Math.max(0, (Date.now() - ms) / 1000);
  if (sec < 60) return "just now";
  if (sec < 3600) return `${Math.floor(sec / 60)}m ago`;
  if (sec < 86400) return `${Math.floor(sec / 3600)}h ago`;
  if (sec < 86400 * 7) return `${Math.floor(sec / 86400)}d ago`;
  return new Date(ms).toLocaleDateString();
}

const WEEKDAY_SHORT = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTH_SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun",
  "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function localISODate(date = new Date()) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function todayLabel(date = new Date()) {
  return `${WEEKDAY_SHORT[date.getDay()]} ${date.getDate()} ${MONTH_SHORT[date.getMonth()]}`;
}

function projectLabel(cwd) {
  if (!cwd) return "Unknown folder";
  const parts = cwd.split("/").filter(Boolean);
  const dev = parts.indexOf("Development");
  if (dev >= 0) {
    const rest = parts.slice(dev + 1);
    if (rest[0] === ".worktrees") {
      return [rest[1], rest.slice(2).join("/")].filter(Boolean).join(" / ") || cwd;
    }
    return rest.join(" / ") || cwd;
  }
  return parts.slice(-2).join("/") || cwd;
}

async function bootId() {
  try {
    const r = await exec("sysctl", ["-n", "kern.bootsessionuuid"], { timeout: 5000 });
    if (r.code === 0 && (r.stdout ?? "").trim()) return r.stdout.trim();
  } catch {}
  try {
    const text = await readTextFile("/proc/sys/kernel/random/boot_id");
    if (text && text.trim()) return text.trim();
  } catch {}
  try {
    const r = await exec("sysctl", ["-n", "kern.boottime"], { timeout: 5000 });
    if (r.code === 0 && (r.stdout ?? "").trim()) return r.stdout.trim();
  } catch {}
  return null;
}

export default class FirstStart extends View {
  init(_props, cx) {
    this.overlayId = props()?.overlay ?? null;
    this.background = !this.overlayId;
    this.closed = false;
    this.data = null;
    this.error = "";
    this.loading = true;
    this.scanning = false;
    this.refreshQueued = false;
    this.scanAt = 0;
    this.appliedAt = 0;
    this.appliedSessionsAt = 0;
    this.filter = "";
    this.showAutomated = shared("first-start.showAutomated") === true;
    this.todayKind = null;
    this.todayBusy = false;
    this.agentRun = ["claude"];
    this.busy = "";
    this.sysConfig = {};
    this.sysState = {};
    this.sysBusy = new Map();
    this.scroll = ScrollHandle.new();
    this.sideScroll = ScrollHandle.new();

    if (this.background) {
      if (checking()) return;
      cx.spawn(async (cx) => { await this.boot(cx); });
      // Keep the cache warm: roll today's view from the hook-maintained index
      // and refresh the local work (git, PRs, tickets) when its scan is old.
      cx.spawn(async (cx) => {
        await this.roll();
        const cache = await this.readCache();
        if (cache?.todayKind) setShared("first-start.todayKind", cache.todayKind);
        await this.refreshIfStale(cx);
        cx.timer.every(60 * 1000, (cx) => {
          cx.spawn(async (cx) => {
            if (this.closed) return;
            await this.ensureToday(cx);
            await this.refreshIfStale(cx);
          });
        });
      });
      cx.spawn(async (cx) => {
        for (;;) {
          const command = await nextCommand();
          if (this.closed) break;
          if (command === "workday" || command === "dayoff") {
            await this.setToday(command, cx);
          }
          cx.notify();
        }
      });
      return;
    }

    this.input = InputState.new({ placeholder: "Filter sessions, checkouts, PRs or tickets…" });
    this.input.on("change", (_e, cx) => {
      this.filter = this.input.value();
      cx.notify();
    });
    this.handle = cx.focus_handle();
    try {
      // A focused text input swallows Escape; a keymap binding is dispatched
      // first, so the footer's "Esc closes" is true while the filter is active.
      cx.bind_keys([
        { keystroke: "escape", action: "first_start_cancel", context: "FirstStart" },
      ]);
    } catch {}
    this.handle.focus();
    this.input.focus();
    cx.timer.after(250, () => this.input.focus());

    if (checking()) return;
    cx.spawn(async (cx) => {
      for (;;) {
        const command = await nextCommand();
        if (this.closed) break;
        if (command === "cancel") this.close();
        else if (command === "workday" || command === "dayoff") {
          await this.setToday(command, cx);
        }
        cx.notify();
      }
    });
    cx.spawn(async (cx) => {
      await this.loadInitial(cx);
      // Adopt cache updates as they land (hook events, background scans).
      for (;;) {
        if (this.closed) return;
        try {
          await watchFolder(dataDir());
        } catch {
          await cx.sleep(2000);
          continue;
        }
        if (this.closed) return;
        await this.reloadCache(cx);
      }
    });
    cx.timer.every(60 * 1000, (cx) => {
      cx.spawn(async (cx) => {
        if (this.closed) return;
        await this.reloadCache(cx);
        const cache = await this.readCache();
        if (!cache) return;
        if (cache.today !== localISODate()) await this.ensureToday(cx);
        else if (!this.cacheFresh(cache, CACHE_MAX_AGE)) await this.refresh(cx, false);
      });
    });
    cx.spawn(async (cx) => {
      await this.scanSystems();
      cx.notify();
    });
    cx.timer.every(2000, (cx) => {
      cx.spawn(async (cx) => {
        if (this.closed) return;
        await this.scanSystems();
        cx.notify();
      });
    });
    cx.spawn(async (cx) => {
      try {
        const list = await knownAgents({});
        const claude = list.find((a) => a.installed
          && (a.key === "claude" || /claude/i.test(a.name ?? "")));
        if (claude?.run?.length) this.agentRun = claude.run;
      } catch {}
      cx.notify();
    });
  }

  /// One background copy per layout: claim this boot, then open the recap.
  async boot(cx) {
    const id = await bootId();
    if (!id) return;
    const raw = await readTextFile(statePath()).catch(() => null);
    let state = null;
    try { state = raw ? JSON.parse(raw) : null; } catch {}
    if (state?.boot === id) return;
    const text = `${JSON.stringify({ boot: id, shownAt: Date.now() })}\n`;
    try {
      // writeTextFile only succeeds if the file still matches `raw`, so two
      // windows on one boot cannot both open the recap.
      await writeTextFile(statePath(), text, raw);
    } catch {
      return;
    }
    await cx.sleep(BOOT_DELAY);
    if (this.closed) return;
    try {
      openOverlay({ mod: "first-start", kind: "dialog", width: 1040, height: 780 });
    } catch {
      await cx.sleep(1500);
      try { openOverlay({ mod: "first-start", kind: "dialog", width: 1040, height: 780 }); } catch {}
    }
  }

  async readCache() {
    for (const path of [cachePath(), legacyCachePath()]) {
      try {
        const raw = await readTextFile(path);
        if (!raw || raw.length > MAX_CACHE_BYTES) continue;
        const data = JSON.parse(raw);
        if (data && data.v === CACHE_VERSION) return data;
      } catch {}
    }
    return null;
  }

  cacheFresh(cache, maxAge = CACHE_MAX_AGE) {
    if (!cache) return false;
    if (cache.today !== localISODate()) return false;
    return Date.now() - (cache.at || 0) <= maxAge;
  }

  applyData(data, cx) {
    this.data = data;
    this.scanAt = data.at || 0;
    this.appliedAt = data.at || 0;
    this.appliedSessionsAt = data.sessionsAt || 0;
    this.loading = false;
    cx.notify();
  }

  async runRecap(args, timeout) {
    let result = null;
    try {
      result = await exec("python3", [scriptPath(), ...args], { timeout });
    } catch (error) {
      if (!/not installed|ENOENT|not found/i.test(String(error?.message ?? error))) throw error;
      result = await exec("python", [scriptPath(), ...args], { timeout });
    }
    return result;
  }

  /// Rebuild today's groups and session list from the hook-maintained index and
  /// the cached local work, without scanning any transcript or git checkout.
  async roll() {
    try { await this.runRecap(["--roll"], 10000); } catch {}
  }

  async ensureToday(cx) {
    const cache = await this.readCache();
    if (cache && cache.today === localISODate()) return cache;
    await this.roll();
    const rolled = await this.readCache();
    if (rolled?.todayKind && shared("first-start.todayKind") !== rolled.todayKind) {
      setShared("first-start.todayKind", rolled.todayKind);
    }
    return rolled;
  }

  async reloadCache(cx) {
    if (this.closed) return;
    const cache = await this.readCache();
    if (!cache) return;
    if ((cache.at || 0) > this.appliedAt || (cache.sessionsAt || 0) > this.appliedSessionsAt) {
      this.applyData(cache, cx);
    }
  }

  /// Render the cached recap at once. Hooks keep the sessions current and a
  /// roll updates today's view; only with no cache at all does the dialog wait
  /// for a full scan.
  async loadInitial(cx) {
    await this.roll();
    const cache = await this.readCache();
    if (cache) {
      this.applyData(cache, cx);
      return;
    }
    if (!this.closed) await this.refresh(cx, true);
  }

  async refreshIfStale(cx) {
    if (this.scanning) {
      this.refreshQueued = true;
      return;
    }
    const cache = await this.readCache();
    if (this.cacheFresh(cache, CACHE_MAX_AGE)) return;
    await this.refresh(cx, false);
  }

  async scan() {
    const result = await this.runRecap([], 120000);
    if (!result || result.code !== 0) {
      const detail = (result?.stderr || result?.stdout || "").trim();
      throw new Error(detail || `recap.py exited ${result?.code ?? "?"}`);
    }
    const text = (result.stdout ?? "").trim();
    if (!text) throw new Error("recap.py returned nothing");
    const data = JSON.parse(text);
    if (!data || data.v !== CACHE_VERSION) throw new Error("unexpected recap format");
    return data;
  }

  async refresh(cx, showLoading) {
    if (this.scanning) {
      this.refreshQueued = true;
      return;
    }
    this.scanning = true;
    if (showLoading) this.loading = true;
    this.error = "";
    cx.notify();
    try {
      const data = await this.scan();
      this.data = data;
      const kind = data.todayKind ?? null;
      if (shared("first-start.todayKind") !== kind) setShared("first-start.todayKind", kind);
      this.scanAt = data.at || Date.now();
      this.appliedAt = data.at || 0;
      this.appliedSessionsAt = data.sessionsAt || 0;
      this.loading = false;
    } catch (error) {
      this.error = String(error?.message ?? error);
      this.loading = false;
    } finally {
      this.scanning = false;
      cx.notify();
      if (this.refreshQueued) {
        this.refreshQueued = false;
        this.refresh(cx, false);
      }
    }
  }

  close() {
    this.closed = true;
    if (this.overlayId) closeOverlay(this.overlayId);
  }

  async scanSystems() {
    try {
      this.sysConfig = parseJson(await readTextFile(`${appHome()}/systems.json`));
    } catch {
      this.sysConfig = {};
    }
    try {
      this.sysState = parseJson(await readTextFile(`${appHome()}/systems-state.json`));
    } catch {
      this.sysState = {};
    }
  }

  systemList() {
    return systemsOf(this.sysConfig ?? {}, this.sysState ?? {}, systemGroups());
  }

  toggleSystem(name, live, cx) {
    if (this.sysBusy.has(name)) return;
    const action = live ? "stop" : "start";
    this.sysBusy.set(name, live ? "stopping" : "starting");
    cx.notify();
    const home = appHome();
    cx.spawn(async (cx) => {
      let r;
      try {
        r = await exec("env", [`HERDR_APP_HOME=${home}`, `${home}/bin/hsys`, action, name], { timeout: 300000 });
      } catch (error) {
        r = { code: 1, stdout: "", stderr: String(error?.message ?? error) };
      }
      this.sysBusy.delete(name);
      if (r.code !== 0) {
        notify({
          title: `System ${name}`,
          body: (r.stderr || r.stdout || "").trim() || `hsys ${action} failed`,
          level: "error",
        });
      }
      await this.scanSystems();
      cx.notify();
      if (r.code === 0 && action === "start") this.watchSystem(name, cx);
    });
  }

  // hsys start returns as soon as the hidden runner is spawned. Watch progress
  // so the row updates, and rescan the recap once the system is ready so
  // errors such as an unreachable duck-force clear on their own.
  watchSystem(name, cx) {
    cx.spawn(async (cx) => {
      for (let i = 0; i < 360 && !this.closed; i++) {
        await cx.sleep(1000);
        if (this.closed) return;
        await this.scanSystems();
        cx.notify();
        const status = this.systemList().find((s) => s.name === name)?.status ?? "stopped";
        if (status === "running") {
          if (!this.closed) await this.refresh(cx, false);
          return;
        }
        if (status === "failed" || (status === "stopped" && i >= 2)) return;
      }
    });
  }

  liveAgentFor(session) {
    if (!session?.cwd) return null;
    const paneMap = new Map(panes().map((pane) => [pane.pane, pane]));
    const title = (session.title ?? "").toLowerCase().slice(0, 24);
    const candidates = agents().filter((agent) => {
      const pane = paneMap.get(agent.pane);
      return pane && pane.cwd === session.cwd && pane.program?.agent;
    });
    if (!candidates.length) return null;
    candidates.sort((a, b) => {
      const am = title && (a.title ?? "").toLowerCase().includes(title) ? 0 : 1;
      const bm = title && (b.title ?? "").toLowerCase().includes(title) ? 0 : 1;
      return am - bm || (b.seq ?? 0) - (a.seq ?? 0);
    });
    return candidates[0];
  }

  /// The space made for this checkout, if any. Match the space's own folder, not
  /// every tab's cwd: a long-lived workspace space can hold tabs from many
  /// checkouts, and a resumed session must not join it just because one old tab
  /// happened to sit in the same folder. The deepest matching folder wins, so a
  /// space for the checkout beats one for a folder above it.
  spaceFor(path) {
    const target = (path || "").replace(/\/+$/, "");
    if (!target) return null;
    let best = null;
    for (const space of spaces()) {
      const folder = (space.folder || "").replace(/\/+$/, "");
      if (!folder || (target !== folder && !target.startsWith(folder + "/"))) continue;
      if (!best || folder.length > best.folder.length) best = { space, folder };
    }
    return best?.space ?? null;
  }

  continueSession(session, cx) {
    cx.spawn(async (cx) => {
      await this.resumeSession(session, cx);
    });
  }

  async resumeSession(session, cx) {
    if (!session || this.busy) return;
    const live = this.liveAgentFor(session);
    if (live) {
      run("space.select", { id: live.space });
      run("pane.focus", { pane: live.pane });
      return;
    }
    if (!session.cwd || !session.cwdExists) {
      notify({
        title: "Session folder is gone",
        body: session.cwd || "The transcript has no folder.",
        level: "warning",
      });
      return;
    }
    this.busy = session.id;
    cx.notify();
    try {
      const space = this.spaceFor(session.cwd);
      const spaceId = space?.id ?? randomId("sp");
      const tabId = randomId("tb");
      const tabName = (session.title || "Session").slice(0, 40);
      const spaceName = projectLabel(session.cwd).split(" / ").pop() || "Session";
      const argv = agentCommand([...this.agentRun, "--resume", session.id]);
      const r = await hc([
        "run", "--bg", "--no-parent", "--keep", "--cwd", session.cwd,
        "--label", `herdr.space=${spaceId}`, "--label", `herdr.tab=${tabId}`,
        "--", ...argv,
      ]);
      if (r.code !== 0) {
        throw new Error((r.stderr || r.stdout || "").trim() || "Could not start the session.");
      }
      // Adoption is asynchronous; name the space and tab once Herdr has them.
      let shown = false;
      for (let i = 0; i < 10 && !shown; i++) {
        if (i) await cx.sleep(100);
        shown = Boolean(spaces().find((s) => s.id === spaceId)?.tabs.some((t) => t.id === tabId));
      }
      if (shown) {
        if (!space) run("space.rename", { id: spaceId, name: spaceName.slice(0, 40) });
        run("tab.rename", { id: tabId, name: tabName });
        run("space.select", { id: spaceId });
        run("tab.select", { id: tabId });
      }
    } catch (error) {
      notify({
        title: "Could not continue session",
        body: String(error?.message ?? error),
        level: "error",
      });
    } finally {
      this.busy = "";
      if (!this.closed) cx.notify();
    }
  }

  openFolder(path) {
    if (!path) return;
    run("tab.new", { folder: path, focus: true });
    this.close();
  }

  async openUrl(url) {
    if (!url) return;
    try {
      let result = await exec("open", [url], { timeout: 10000 });
      if (result.code !== 0) result = await exec("xdg-open", [url], { timeout: 10000 });
      if (result.code !== 0) throw new Error((result.stderr || result.stdout || "").trim());
    } catch (error) {
      notify({ title: "Could not open link", body: String(error?.message ?? error), level: "error" });
    }
  }

  async openTicket(identifier) {
    if (!identifier) return;
    try {
      const result = await exec("duck-force", ["open", identifier], { timeout: 15000 });
      if (result.code !== 0) throw new Error((result.stderr || result.stdout || "").trim());
    } catch (error) {
      notify({ title: "Could not open ticket", body: String(error?.message ?? error), level: "error" });
    }
  }

  async openHolidays() {
    const path = configPath();
    try {
      const raw = await readTextFile(path);
      if (raw === null) {
        const text = `${JSON.stringify({
          lookbackDays: 60,
          maxSessions: 80,
          extraHolidays: [],
          workdays: [],
        }, null, 2)}\n`;
        await writeTextFile(path, text, null);
      }
      let result = await exec("open", ["-t", path], { timeout: 10000 });
      if (result.code !== 0) result = await exec("xdg-open", [path], { timeout: 10000 });
      if (result.code !== 0) throw new Error((result.stderr || result.stdout || "").trim());
    } catch (error) {
      notify({ title: "Could not open the holiday config", body: String(error?.message ?? error), level: "error" });
    }
  }

  setToday(kind, cx) {
    cx.spawn(async (cx) => {
      await this.saveToday(kind, cx);
    });
  }

  async saveToday(kind, cx) {
    if (this.todayBusy) return;
    const current = this.todayKind ?? this.data?.todayKind ?? null;
    if (current === kind) return;
    this.todayBusy = true;
    this.todayKind = kind;
    setShared("first-start.todayKind", kind);
    cx.notify();
    try {
      const path = configPath();
      const day = localISODate();
      let raw = await readTextFile(path);
      let config = {};
      try { config = raw ? JSON.parse(raw) : {}; } catch { config = {}; }
      if (!config || typeof config !== "object" || Array.isArray(config)) config = {};
      const workdays = new Set(Array.isArray(config.workdays) ? config.workdays : []);
      const extra = new Set(Array.isArray(config.extraHolidays) ? config.extraHolidays : []);
      if (kind === "workday") {
        extra.delete(day);
        workdays.add(day);
      } else {
        workdays.delete(day);
        extra.add(day);
      }
      config.workdays = [...workdays].sort();
      config.extraHolidays = [...extra].sort();
      const text = `${JSON.stringify(config, null, 2)}\n`;
      try {
        await writeTextFile(path, text, raw);
      } catch {
        raw = await readTextFile(path).catch(() => null);
        await writeTextFile(path, text, raw);
      }
      // writeTextFile reports failures, but confirm the date is really there
      // so a stale snapshot cannot leave the buttons showing an unsaved state.
      const saved = await readTextFile(path);
      let check = null;
      try { check = saved ? JSON.parse(saved) : null; } catch {}
      const list = kind === "workday" ? check?.workdays : check?.extraHolidays;
      if (!Array.isArray(list) || !list.includes(day)) {
        throw new Error("The override did not persist to first-start.json");
      }
      await this.refresh(cx, false);
    } catch (error) {
      this.todayKind = null;
      setShared("first-start.todayKind", this.data?.todayKind ?? null);
      notify({
        title: "Could not save today's override",
        body: String(error?.message ?? error),
        level: "error",
      });
      cx.notify();
    } finally {
      this.todayBusy = false;
    }
  }

  runningWork(paneMap, allAgents, allPanes) {
    const rows = [];
    const agentPanes = new Set();
    for (const agent of allAgents) {
      agentPanes.add(agent.pane);
      const pane = paneMap.get(agent.pane);
      rows.push({
        kind: "agent",
        status: agent.status,
        title: agent.pane_name || agent.title || agent.program?.name || "Agent",
        place: [agent.space_name, agent.tab_name].filter(Boolean).join(" / "),
        cwd: pane?.cwd ?? null,
        pane: agent.pane,
        seq: agent.seq ?? 0,
      });
    }
    for (const pane of allPanes) {
      if (!pane.terminal || agentPanes.has(pane.pane) || !pane.cwd) continue;
      if (pane.program?.shell) continue;
      rows.push({
        kind: "terminal",
        status: pane.status ?? "idle",
        title: pane.name || pane.title || pane.program?.name || "Terminal",
        place: pane.program?.name ?? "",
        cwd: pane.cwd,
        pane: pane.pane,
        seq: 0,
      });
    }
    rows.sort((a, b) => (a.kind === "agent" ? 0 : 1) - (b.kind === "agent" ? 0 : 1)
      || (b.seq ?? 0) - (a.seq ?? 0));
    return rows;
  }

  render() {
    if (this.background) return div();
    const t = theme();
    const allPanes = panes();
    const allAgents = agents();
    const paneMap = new Map(allPanes.map((pane) => [pane.pane, pane]));
    const liveByCwd = new Map();
    for (const agent of allAgents) {
      const pane = paneMap.get(agent.pane);
      if (!pane?.cwd || !pane.program?.agent) continue;
      const list = liveByCwd.get(pane.cwd) ?? [];
      list.push(agent);
      liveByCwd.set(pane.cwd, list);
    }
    const liveFor = (session) => {
      const list = session?.cwd ? liveByCwd.get(session.cwd) : null;
      if (!list?.length) return null;
      const title = (session.title ?? "").toLowerCase().slice(0, 24);
      return [...list].sort((a, b) => {
        const am = title && (a.title ?? "").toLowerCase().includes(title) ? 0 : 1;
        const bm = title && (b.title ?? "").toLowerCase().includes(title) ? 0 : 1;
        return am - bm || (b.seq ?? 0) - (a.seq ?? 0);
      })[0];
    };
    const q = this.filter.trim().toLowerCase();
    const data = this.data;
    const errors = data?.errors ?? [];
    const allGroups = data?.groupsAll ?? data?.groups ?? [];
    const groups = this.showAutomated ? allGroups : (data?.groups ?? []);
    const todayKind = this.todayKind ?? data?.todayKind ?? null;
    const todayHoliday = data?.todayHoliday ?? null;
    const viewKind = todayKind === "dayoff" ? "weekend" : "weekday";
    const viewLabel = viewKind === "weekend" ? "Day off" : "Workday";
    const group = groups.find((item) => item.kind === viewKind) ?? null;
    const allGroup = allGroups.find((item) => item.kind === viewKind) ?? null;
    const subChatCount = allGroup
      ? allGroup.sessions.filter((session) => session.automated).length
      : 0;
    const sessionMatches = (session) => !q || [
      session.title, session.cwd, session.branch, session.firstPrompt, session.lastPrompt,
    ].join(" ").toLowerCase().includes(q);
    const visibleCount = group
      ? group.sessions.filter(sessionMatches).length
      : 0;
    const projects = (data?.projects ?? []).filter((project) => !q
      || [project.repo, project.name, project.branch, project.path]
        .join(" ").toLowerCase().includes(q));
    const prs = (data?.prs ?? []).filter((pr) => !q
      || [pr.title, pr.repo, `#${pr.number}`].join(" ").toLowerCase().includes(q));
    const tickets = (data?.tickets ?? []).filter((ticket) => !q
      || [ticket.identifier, ticket.title, ticket.status].join(" ").toLowerCase().includes(q));
    const running = this.runningWork(paneMap, allAgents, allPanes).filter((row) => !q
      || [row.title, row.place, row.cwd].join(" ").toLowerCase().includes(q));
    const dirty = (data?.projects ?? []).filter((project) => project.dirty > 0).length;
    const systems = this.systemList().filter((sys) => !q || sys.name.toLowerCase().includes(q));
    const sysRunning = systems.filter((sys) => sys.status !== "stopped").length;

    const badge = (text, color) =>
      div().flex_none().px(5).h(16).rounded(4).bg(`${color ?? t.dim}26`).text_size(9.5)
        .font_semibold().text_color(color ?? t.dim).flex().items_center().child(text);

    const button = (id, label, onClick, { primary = false, disabled = false } = {}) =>
      own(div())
        .id(id).h(26).px(10).rounded(6)
        .bg(primary ? t.solid : t.raised)
        .text_color(primary ? t.solid_foreground : t.foreground)
        .flex().items_center().cursor_pointer()
        .when(disabled, (el) => el.opacity(0.45))
        .when(!disabled, (el) => el.hover((e) => e.bg(primary ? t.accent : t.hover)))
        .on_click((_e, cx) => { if (!disabled) onClick(cx); })
        .child(label);

    const textButton = (id, label, onClick) =>
      own(div())
        .id(id).h(24).px(9).rounded(6).bg(t.raised).text_size(11).text_color(t.muted)
        .flex().items_center().cursor_pointer()
        .hover((el) => el.bg(t.hover).text_color(t.foreground))
        .on_click((_e, cx) => onClick(cx))
        .child(label);

    const iconButton = (id, icon, tip, onClick) =>
      own(div())
        .id(id).size(26).rounded(6).flex().items_center().justify_center()
        .text_color(t.dim).cursor_pointer()
        .hover((el) => el.bg(t.hover).text_color(t.foreground))
        .tooltip(tip)
        .on_click((_e, cx) => onClick(cx))
        .child(svg(`mods/first-start/${icon}.svg`).size(14).flex_none());

    const dayCard = (kind, label, subtitle, icon, tip) => {
      const active = todayKind === kind;
      const dayoff = kind === "dayoff";
      // Both active cards use the agent bar button's lighter style: the layout
      // accent for Workday, green for Day off.
      const accent = dayoff ? (t.ansi2 ?? t.done) : t.accent;
      return own(h_flex())
        .id(`fs-today-${kind}`)
        .flex_1().h(64).px(16).gap(12).rounded(10)
        .bg(active ? `${accent}1f` : t.raised)
        .border_1().border_color(active ? accent : t.border)
        .items_center().cursor_pointer()
        .when(!active, (el) => el.hover((e) => e.bg(t.hover)))
        .tooltip(tip)
        .on_click((_e, cx) => this.setToday(kind, cx))
        .child(svg(`mods/first-start/${icon}.svg`).size(24).flex_none()
          .text_color(active ? accent : t.muted))
        .child(
          v_flex().flex_1().min_w(0).gap(1)
            .child(div().text_size(14).font_semibold()
              .text_color(t.foreground).child(label))
            .child(div().truncate().text_size(10.5)
              .text_color(t.dim).child(subtitle)),
        );
    };

    const sectionHeader = (title, subtitle, badges = []) =>
      h_flex().h(34).px(14).gap(8).items_center()
        .child(div().text_size(10.5).font_semibold().text_color(t.dim).child(title.toUpperCase()))
        .when(Boolean(subtitle), (el) => el.child(div().text_size(11).text_color(t.muted).child(subtitle)))
        .when(badges.length > 0, (el) => el.children(badges.map((text) => badge(text, t.accent))))
        .child(div().flex_1());

    const sessionCard = (session) => {
      const live = liveFor(session);
      const busy = this.busy === session.id;
      const liveColor = live
        ? (live.status === "blocked" ? t.blocked
          : live.status === "working" ? t.working
            : live.status === "done" ? t.done : t.dim)
        : t.dim;
      const model = session.modelLabel
        ? (session.modelLabel.length > 24
          ? `${session.modelLabel.slice(0, 23)}…`
          : session.modelLabel)
        : null;
      return own(h_flex()).flex_none()
        .id(`fs-session-${session.id}`)
        .mx(8).my(2).px(14).py(10).gap(10).rounded(8)
        .bg(t.surface).border_1().border_color(t.border)
        .items_center().cursor_pointer()
        .hover((el) => el.bg(t.hover))
        .tooltip(live ? "Focus this live session" : "Resume this session")
        .on_click((_e, cx) => this.continueSession(session, cx))
        .child(
          v_flex().flex_1().min_w(0).gap(3)
            .child(
              h_flex().gap(7).items_center()
                .when(Boolean(live), (el) => el.child(badge("live", liveColor)))
                .child(div().truncate().text_size(12.5).font_semibold()
                  .text_color(t.foreground).child(session.title || session.id))
                .when(Boolean(session.branch), (el) => el.child(badge(session.branch, t.muted)))
                .when(Boolean(model), (el) => el.child(
                  div().flex_none()
                    .tooltip(session.models?.length > 1
                      ? `Models: ${session.models.join(", ")}`
                      : (session.model ?? session.modelLabel))
                    .child(badge(model, t.accent))))
                .child(div().flex_1())
                .child(div().flex_none().text_size(10).text_color(t.dim).child(ago(session.lastAt))),
            )
            .child(
              h_flex().gap(6).items_center()
                .child(svg("mods/first-start/folder.svg").size(11).flex_none().text_color(t.dim))
                .child(div().flex_1().min_w(0).truncate().text_size(10.5).text_color(t.muted)
                  .child(projectLabel(session.cwd)))
                .child(div().flex_none().text_size(10).text_color(t.dim)
                  .child(`${session.prompts ?? 0} prompt${session.prompts === 1 ? "" : "s"}`))
                .when(Boolean(session.automated), (el) => el.child(badge("auto", t.dim)))
                .when(Boolean(session.tags?.includes("quantizer")),
                  (el) => el.child(badge("quantizer", t.muted))),
            )
            .when(Boolean(session.lastPrompt), (el) => el.child(
              div().truncate().text_size(10.5).text_color(t.dim).child(session.lastPrompt),
            )),
        )
        .child(
          h_flex().flex_none().gap(8).items_center()
            .when(busy, (el) => el
              .child(svg("mods/first-start/spinner.svg").size(14).spin(900).text_color(t.accent))
              .child(div().text_size(10.5).text_color(t.dim).child("Starting…")))
            .child(iconButton(`fs-folder-${session.id}`, "folder", "Open its folder",
              () => this.openFolder(session.cwd))),
        );
    };

    const groupView = (group) => {
      const sessions = group.sessions.filter(sessionMatches);
      return v_flex().gap(0).children(sessions.map(sessionCard));
    };

    const projectCard = (project) => own(h_flex()).flex_none()
      .id(`fs-project-${project.path}`)
      .mx(8).my(2).px(10).py(8).gap(9).rounded(7)
      .bg(t.surface).border_1().border_color(t.border).items_center()
      .hover((el) => el.bg(t.hover))
      .child(svg("mods/first-start/git-branch.svg").size(14).flex_none().text_color(t.muted))
      .child(
        v_flex().flex_1().min_w(0).gap(2)
          .child(
            h_flex().gap(6).items_center()
              .child(div().truncate().text_size(11.5).font_medium().text_color(t.foreground)
                .child(project.repo || project.name))
              .when(project.dirty > 0, (el) => el.child(badge(`${project.dirty} dirty`, t.blocked)))
              .when(Boolean(project.isWorktree), (el) => el.child(badge("worktree", t.muted))),
          )
          .child(
            h_flex().gap(6).items_center()
              .child(div().truncate().text_size(10).text_color(t.muted)
                .child(project.branch || "detached"))
              .when(project.ahead > 0, (el) => el.child(badge(`↑${project.ahead}`, t.working)))
              .when(project.behind > 0, (el) => el.child(badge(`↓${project.behind}`, t.working))),
          )
          .when(Boolean(project.lastCommit), (el) => el.child(
            div().truncate().text_size(10).text_color(t.dim)
              .child(`${project.lastCommit.subject} · ${ago(project.lastCommit.at)}`),
          )),
      )
      .child(iconButton(`fs-project-open-${project.path}`, "folder", project.path,
        () => this.openFolder(project.path)));

    const prRow = (pr) => own(h_flex()).flex_none()
      .id(`fs-pr-${pr.repo}-${pr.number}`)
      .mx(8).my(2).px(10).py(7).gap(8).rounded(7)
      .bg(t.surface).border_1().border_color(t.border).items_center()
      .hover((el) => el.bg(t.hover))
      .on_click(() => void this.openUrl(pr.url))
      .child(svg("mods/first-start/git-branch.svg").size(12).flex_none().text_color(t.muted))
      .child(
        v_flex().flex_1().min_w(0).gap(1)
          .child(
            h_flex().gap(6).items_center()
              .child(div().truncate().text_size(11).text_color(t.foreground).child(pr.title))
              .when(Boolean(pr.draft), (el) => el.child(badge("draft", t.dim))),
          )
          .child(div().truncate().text_size(10).text_color(t.dim)
            .child(`${pr.repo}#${pr.number} · ${pr.role} · ${ago(pr.updatedAt)}`)),
      );

    const ticketRow = (ticket) => own(h_flex()).flex_none()
      .id(`fs-ticket-${ticket.identifier}`)
      .mx(8).my(2).px(10).py(7).gap(8).rounded(7)
      .bg(t.surface).border_1().border_color(t.border).items_center()
      .hover((el) => el.bg(t.hover))
      .on_click(() => void this.openTicket(ticket.identifier))
      .child(svg("mods/first-start/terminal.svg").size(12).flex_none().text_color(t.muted))
      .child(
        v_flex().flex_1().min_w(0).gap(1)
          .child(
            h_flex().gap(6).items_center()
              .child(div().truncate().text_size(11).text_color(t.foreground).child(ticket.title))
              .when(Boolean(ticket.attention), (el) => el.child(badge("needs you", t.blocked)))
              .when(Boolean(ticket.mine), (el) => el.child(badge("mine", t.accent))),
          )
          .child(div().truncate().text_size(10).text_color(t.dim)
            .child(`${ticket.identifier} · ${ticket.status}${ticket.priority ? ` · ${ticket.priority}` : ""} · ${ago(ticket.updatedAt)}`)),
      );

    const runningRow = (row) => own(h_flex()).flex_none()
      .id(`fs-running-${row.pane}`)
      .mx(8).my(2).px(10).py(7).gap(8).rounded(7)
      .bg(t.surface).border_1().border_color(t.border).items_center()
      .hover((el) => el.bg(t.hover))
      .on_click(() => { run("pane.focus", { pane: row.pane }); this.close(); })
      .child(div().size(8).flex_none().rounded(4)
        .bg(row.status === "blocked" ? t.blocked
          : row.status === "working" ? t.working
            : row.status === "done" ? t.done : t.dim))
      .child(
        v_flex().flex_1().min_w(0).gap(1)
          .child(div().truncate().text_size(11).text_color(t.foreground).child(row.title))
          .child(div().truncate().text_size(10).text_color(t.dim)
            .child([row.place, row.cwd ? projectLabel(row.cwd) : null].filter(Boolean).join(" · "))),
      );

    const systemRow = (sys) => {
      const busy = this.sysBusy.get(sys.name) ?? null;
      const status = busy ?? sys.status;
      const live = sys.status !== "stopped";
      const [text, color] = status === "starting"
        ? [`starting ${sys.ready}/${sys.total ?? sys.steps ?? "?"}${sys.waiting.length ? ` · ${sys.waiting.join(", ")}` : ""}`, t.working]
        : status === "stopping" ? ["stopping…", t.working]
        : status === "failed" ? ["failed", t.blocked]
        : status === "running" ? ["running", t.done]
        : ["stopped", t.dim];
      const working = status === "starting" || status === "stopping";
      const canToggle = !busy && (sys.defined || live);
      const steps = sys.defined
        ? `${sys.steps ?? "?"} step${sys.steps === 1 ? "" : "s"}`
        : "ad hoc";
      const tip = sys.failed && status === "failed"
        ? `${sys.name}: ${steps}\n${sys.failed}`
        : `${sys.name}: ${steps}`;
      return own(h_flex()).flex_none()
        .id(`fs-system-${sys.name}`)
        .mx(8).my(2).px(10).py(7).gap(8).rounded(7)
        .bg(t.surface)
        .border_1().border_color(status === "failed" ? `${t.blocked}80` : t.border)
        .items_center()
        .tooltip(tip)
        .child(working
          ? svg("mods/first-start/spinner.svg").size(12).flex_none().spin(900).text_color(t.working)
          : div().size(8).flex_none().rounded(4).bg(live ? color : t.border))
        .child(
          v_flex().flex_1().min_w(0).gap(1)
            .child(
              h_flex().gap(6).items_center()
                .child(div().truncate().text_size(11.5).font_medium()
                  .text_color(live ? t.foreground : t.muted).child(sys.name))
                .child(badge(text, color)),
            )
            .child(div().truncate().text_size(10).text_color(t.dim).child(steps)),
        )
        .when(canToggle, (el) => el.child(
          textButton(`fs-system-toggle-${sys.name}`, live ? "Stop" : "Start",
            (cx) => this.toggleSystem(sys.name, live, cx)),
        ));
    };

    const holidayText = group?.holidays?.length ? ` · ${group.holidays.join(", ")}` : "";
    const subtitle = this.error
      ? this.error
      : data
        ? group
          ? `${viewLabel} recap · ${group.subtitle}${holidayText} · scanned ${ago(this.scanAt)}`
          : `${viewLabel} recap · no sessions · scanned ${ago(this.scanAt)}`
        : "Reading your sessions…";

    const emptyTitle = q
      ? "No sessions match the filter."
      : subChatCount > 0
        ? "No main-work sessions in this view; the sub-chats are hidden."
        : viewKind === "weekend"
          ? "No weekend/holiday sessions in the lookback window."
          : "No sessions on the last working day before today.";
    const emptyHint = q
      ? "Clear the filter to see the whole view."
      : subChatCount > 0
        ? "Use the Sub-chats button above to show them."
        : "The lookback and holiday overrides are in first-start.json.";

    const header = h_flex()
      .h(58).px(16).gap(12).items_center()
      .border_b(1).border_color(t.border)
      .child(svg("mods/first-start/clock.svg").size(20).flex_none().text_color(t.accent))
      .child(
        v_flex().flex_1().min_w(0).gap(1)
          .child(div().text_size(16).font_semibold().text_color(t.foreground).child("Welcome back"))
          .child(div().truncate().text_size(11)
            .text_color(this.error ? t.blocked : t.dim).child(subtitle)),
      )
      .child(
        h_flex().flex_none().gap(3)
          .child(iconButton("fs-refresh", "refresh", "Rescan", (cx) => {
            cx.spawn(async (cx) => { await this.refresh(cx, true); });
          }))
          .child(iconButton("fs-close", "x", "Close", () => this.close())),
      );

    const dayRow = h_flex()
      .h(88).px(16).gap(10).items_center()
      .border_b(1).border_color(t.border)
      .child(
        v_flex().flex_none().w(128).gap(1)
          .child(div().text_size(9.5).font_semibold().text_color(t.dim).child("TODAY"))
          .child(div().text_size(13).font_medium().text_color(t.foreground).child(todayLabel())),
      )
      .child(dayCard("workday", "Workday", "A normal working day", "workday",
        "Treat today as a workday"))
      .child(dayCard("dayoff", "Day off",
        todayHoliday ? `Today is ${todayHoliday}` : "Weekend, holiday or time off",
        "dayoff", "Treat today as a day off"));

    const stats = [
      `${visibleCount} sessions`,
      `${data?.projects?.length ?? 0} checkouts`,
      dirty ? `${dirty} dirty` : null,
      `${data?.prs?.length ?? 0} PRs`,
      `${data?.tickets?.length ?? 0} tickets`,
    ].filter(Boolean);

    const subChatToggle = own(div())
      .id("fs-subchats")
      .h(22).px(8).rounded(6)
      .bg(this.showAutomated ? t.accent : t.raised)
      .text_color(this.showAutomated ? t.accent_foreground : t.muted)
      .text_size(10.5).font_semibold()
      .flex().items_center().cursor_pointer()
      .tooltip("Sessions started by skills and Herdr commands")
      .on_click((_e, cx) => {
        this.showAutomated = !this.showAutomated;
        setShared("first-start.showAutomated", this.showAutomated);
        cx.notify();
      })
      .child(this.showAutomated ? "Hide sub-chats" : `Sub-chats ${subChatCount}`);

    const searchRow = h_flex()
      .h(42).px(16).gap(8).items_center()
      .border_b(1).border_color(t.border)
      .child(
        h_flex().flex_1().h(30).px(10).gap(8).items_center().rounded(8)
          .border_1().border_color(t.input).bg(t.background)
          .child(svg("mods/first-start/search.svg").size(14).flex_none().text_color(t.dim))
          .child(Input.new(this.input).flex_1().h_full().text_size(12).text_color(t.foreground)),
      )
      .when(subChatCount > 0 || this.showAutomated, (el) => el.child(subChatToggle))
      .children(stats.map((text) => badge(text, t.muted)));

    const moreRow = (count) => count > 0
      ? div().flex_none().px(16).pb(7).text_size(10).text_color(t.dim).child(`+${count} more`)
      : div().flex_none();

    const stand = data
      ? v_flex().gap(4).pt(4)
        .child(sectionHeader("Where things stand",
          `${projects.length} checkouts · ${prs.length} PRs · ${tickets.length} tickets · ${running.length} running`))
        .when(errors.length > 0, (el) => {
          const duckForce = this.systemList().find((sys) => sys.name === "duck-force");
          const offerDuck = errors.some((e) => /duck-force/i.test(String(e)))
            && duckForce?.defined && duckForce.status === "stopped" && !this.sysBusy.has("duck-force");
          return el.child(
            h_flex().mx(8).px(10).py(6).gap(8).rounded(7).bg(`${t.blocked}1a`).items_center()
              .child(div().flex_1().min_w(0).text_size(10.5).text_color(t.blocked)
                .child(errors.join("  ·  ")))
              .when(offerDuck, (inner) => inner.child(
                textButton("fs-start-duck-force", "Start duck-force",
                  (cx) => this.toggleSystem("duck-force", false, cx)),
              )),
          );
        })
        .child(sectionHeader("Running now", `${running.length}`))
        .when(running.length === 0, (el) => el.child(
          div().px(16).pb(8).text_size(11).text_color(t.dim).child("Nothing live."),
        ))
        .children(running.slice(0, 8).map(runningRow))
        .child(moreRow(running.length - 8))
        .child(sectionHeader("Systems", `${sysRunning}/${systems.length} running`))
        .when(systems.length === 0, (el) => el.child(
          div().px(16).pb(8).text_size(11).text_color(t.dim).child("None in systems.json."),
        ))
        .children(systems.map(systemRow))
        .child(sectionHeader("Tickets", `${tickets.length}`))
        .when(tickets.length === 0, (el) => el.child(
          div().px(16).pb(8).text_size(11).text_color(t.dim).child("None."),
        ))
        .children(tickets.slice(0, 8).map(ticketRow))
        .child(moreRow(tickets.length - 8))
        .child(sectionHeader("Checkouts", `${projects.length}`))
        .when(projects.length === 0, (el) => el.child(
          div().px(16).pb(8).text_size(11).text_color(t.dim).child("None."),
        ))
        .children(projects.slice(0, 8).map(projectCard))
        .child(moreRow(projects.length - 8))
        .child(sectionHeader("Open PRs", `${prs.length}`))
        .when(prs.length === 0, (el) => el.child(
          div().px(16).pb(8).text_size(11).text_color(t.dim).child("None."),
        ))
        .children(prs.slice(0, 8).map(prRow))
        .child(moreRow(prs.length - 8))
      : null;

    const sessionsPane = v_flex()
      .id("fs-sessions")
      .flex_1().min_w(0).min_h(0).py(4)
      .overflow_y_scrollbar()
      .track_scroll(this.scroll)
      .when(this.error && !data, (el) => el.child(
        v_flex().p(28).gap(8).items_center()
          .child(div().text_size(12).text_color(t.blocked).child(this.error))
          .child(button("fs-retry", "Retry", (cx) => {
            cx.spawn(async (cx) => { await this.refresh(cx, true); });
          }, { primary: true })),
      ))
      .when(Boolean(data), (el) => el
        .when(group && visibleCount > 0, (inner) => inner.child(groupView(group)))
        .when(visibleCount === 0, (inner) => inner.child(
          v_flex().p(28).gap(4).items_center()
            .child(div().text_size(12.5).text_color(t.muted).child(emptyTitle))
            .child(div().text_size(10.5).text_color(t.dim).child(emptyHint)),
        ))
        .child(div().h(14)));

    const standPane = v_flex()
      .id("fs-stand")
      .w(410).flex_none().min_h(0).pr(6)
      .overflow_y_scrollbar()
      .track_scroll(this.sideScroll)
      .when(Boolean(data), (el) => el.child(stand).child(div().h(14)));

    const body = this.loading && !data
      ? v_flex().flex_1().items_center().justify_center().gap(10)
        .child(svg("mods/first-start/spinner.svg").size(22).spin(900).text_color(t.accent))
        .child(div().text_size(12).text_color(t.dim).child("Reading your last sessions…"))
      : h_flex().flex_1().min_h(0)
        .child(sessionsPane)
        .child(div().w(1).flex_none().bg(t.border))
        .child(standPane);

    const footer = h_flex()
      .h(30).px(14).gap(8).items_center()
      .border_t(1).border_color(t.border)
      .child(div().flex_1().min_w(0).truncate().text_size(10).text_color(t.dim)
        .child(data
          ? `${this.scanAt ? `Scanned ${ago(this.scanAt)}` : `Sessions updated ${ago(data.sessionsAt || 0) || "just now"}`} · ${data.lookbackDays} day lookback · Japan holidays + manual overrides`
          : ""))
      .child(textButton("fs-edit-dates", "Edit dates…", () => this.openHolidays()))
      .child(div().text_size(10).text_color(t.dim).child("Esc closes"));

    return v_flex().size_full().bg(t.surface).rounded(10).key_context("FirstStart")
      .child(header).child(dayRow).child(searchRow).child(body).child(footer);
  }
}
