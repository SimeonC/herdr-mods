// A rendered review of the changed Markdown files in a Git checkout. Opened as
// a floating window over the session; one window at a time, pinned to the
// Herdr tab that owns it. Comments are collected across files and sent back to
// the Claude session in that tab with `hc send`.
//
// Two kinds of copy run this module:
//   controller: a zero-height block in the layout. It follows the focused tab
//               and opens/closes the window as that tab's state says.
//   window:     the overlay copy the controller opens. It renders the focused
//               tab's files and comments and follows tab switches itself.

import { View, div } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, ScrollHandle, TextView } from "gpui-base";
import {
  appHome, checking, closeOverlay, exec, focused, hc, nextCommand, openOverlay,
  panes, props, readTextFile, run, settings, setShared, shared, terminals, theme, window,
} from "herdr";

const MOD = "markdown-preview";
const STATE_KEY = "markdown-preview.tabs";
const OPEN_KEY = "markdown-preview.open";
const SIZE_KEY = "markdown-preview.size";
// Default share of the app window, and the smallest size a drag can reach.
const WINDOW_WIDTH = 0.94;
const WINDOW_HEIGHT = 0.9;
const MIN_WIDTH = 620;
const MIN_HEIGHT = 360;
const GRIP = 6;
const SCAN_MS = 5000;
const FOCUS_MS = 700;

const requestFile = () => `${appHome()}/markdown-preview-request.json`;

function loadTabs() {
  const value = shared(STATE_KEY);
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

function tabState(tabs, tab) {
  const value = tab && tabs ? tabs[tab] : null;
  return value && typeof value === "object"
    ? value
    : { open: false, folder: null, terminal: null, selected: null, comments: [] };
}

function saveTabs(tabs) {
  setShared(STATE_KEY, tabs);
}

function joinPath(base, path) {
  return `${String(base).replace(/\/+$/, "")}/${path}`;
}

function basename(path) {
  const clean = String(path ?? "").replace(/\/+$/, "");
  return clean.split("/").pop() || clean;
}

function lineAt(source, offset) {
  let line = 1;
  const end = Math.max(0, Math.min(source.length, offset));
  for (let i = 0; i < end; i++) if (source[i] === "\n") line += 1;
  return line;
}

function lineLabel(value) {
  const start = value?.lineStart ?? 1;
  const end = value?.lineEnd ?? start;
  return start === end ? `L${start}` : `L${start}–${end}`;
}

function truncate(text, limit) {
  const value = String(text ?? "");
  return value.length > limit ? `${value.slice(0, Math.max(0, limit - 1))}…` : value;
}

function oneLine(text) {
  return String(text ?? "").replace(/\s+/g, " ").trim();
}

// Appends an alpha channel only to a plain six-digit hex color; a theme that
// already carries one keeps its own.
function alpha(color, value) {
  return /^#[0-9a-fA-F]{6}$/.test(color ?? "") ? `${color}${value}` : (color ?? "#888888");
}

function statusLabel(xy) {
  if (xy === "??") return "new";
  if (xy.includes("R")) return "R";
  if (xy.includes("A")) return "A";
  if (xy.includes("U")) return "!";
  if (xy.includes("M")) return "M";
  return xy.trim() || "?";
}

// Element state in gpui is keyed by id: a fixed id lets a scroll offset or text
// layout from one file (or a previous mount) leak into the next. Key the
// document elements by their content so a new file starts fresh.
function hashText(text) {
  let hash = 2166136261;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

// Offsets where the document can be cut without breaking a Markdown block: the
// start of a block that follows a blank line, outside fenced code, and not
// indented (an indented block belongs to the list item or quote above it).
function blockEnds(source) {
  const ends = [];
  let fence = null;
  let blank = false;
  let offset = 0;
  for (const line of source.split("\n")) {
    const trimmed = line.trim();
    const marker = /^(```+|~~~+)/.exec(trimmed)?.[1];
    if (fence) {
      if (marker && marker[0] === fence[0] && marker.length >= fence.length) fence = null;
    } else if (trimmed === "") {
      blank = true;
    } else {
      if (blank && offset > 0 && !/^\s/.test(line)) ends.push(offset);
      blank = false;
      if (marker) fence = marker;
    }
    offset += line.length + 1;
  }
  return ends;
}

// The cut after the block holding `offset`.
function blockAfter(ends, offset, length) {
  for (const end of ends) if (end > offset) return end;
  return length;
}

function sameFiles(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i].path !== b[i].path || a[i].xy !== b[i].xy) return false;
  }
  return true;
}

function terminalLabel(address) {
  if (!address) return "no terminal";
  const row = terminals().find((entry) => entry.address === address);
  return `${row?.agent || row?.name || "terminal"} · ${address}`;
}

async function readRequest() {
  try {
    const text = await readTextFile(requestFile());
    return text ? JSON.parse(text) : null;
  } catch {
    return null;
  }
}

// A request older than five minutes is from an earlier invocation. The palette
// and `mod.open` paths then follow the focused tab instead.
function fresh(request) {
  if (!request || typeof request !== "object") return null;
  if (typeof request.at === "number" && Date.now() / 1000 - request.at > 300) return null;
  return request;
}

// Markdown files changed in the last commit on the current branch (HEAD),
// compared with its first parent; the root commit lists every added file.
async function lastCommitMarkdown(root) {
  const result = await exec(
    "git",
    [
      "-c",
      "core.quotePath=false",
      "show",
      "--format=",
      "--name-status",
      "-z",
      "--first-parent",
      "--root",
      "HEAD",
    ],
    { cwd: root },
  );
  if (result.code !== 0) {
    const message = (result.stderr || "git show failed").trim().split("\n")[0];
    // A repository without commits has no last commit; that is an empty list.
    if (/does not have any commits|unknown revision|bad revision/i.test(message)) {
      return { files: [], error: null };
    }
    return { files: [], error: message };
  }

  const parts = result.stdout.split("\0");
  const files = [];
  for (let i = 0; i < parts.length; i++) {
    const status = parts[i];
    if (!status) continue;
    let path = parts[i + 1] ?? "";
    i += 1;
    // A rename or copy is followed by its new path.
    if (status[0] === "R" || status[0] === "C") {
      path = parts[i + 1] ?? path;
      i += 1;
    }
    if (!/\.(md|markdown)$/i.test(path)) continue;
    if (status.includes("D")) continue;
    files.push({ path, xy: status, status: statusLabel(status) });
  }
  files.sort((a, b) => a.path.localeCompare(b.path));
  return { files, error: null };
}

// Markdown files to review in the repository that holds `folder`: staged and
// unstaged changes (modifications, additions, renames and untracked files),
// falling back to the Markdown files changed or added in the last commit when
// the working tree has none. Deleted files are left out.
async function changedMarkdown(folder) {
  if (!folder) return { files: [], root: null, origin: null, error: "No folder to scan." };

  let root = folder;
  try {
    const top = await exec("git", ["rev-parse", "--show-toplevel"], { cwd: folder });
    if (top.code !== 0 || !top.stdout.trim()) {
      return {
        files: [],
        root: null,
        origin: null,
        error: (top.stderr || "Not a Git repository").trim().split("\n")[0],
      };
    }
    root = top.stdout.trim();
  } catch (error) {
    return { files: [], root: null, origin: null, error: error?.message ?? String(error) };
  }

  try {
    const result = await exec(
      "git",
      ["-c", "core.quotePath=false", "status", "--porcelain=v1", "-z", "--untracked-files=all"],
      { cwd: root },
    );
    if (result.code !== 0) {
      return {
        files: [],
        root,
        origin: null,
        error: (result.stderr || "git status failed").trim().split("\n")[0],
      };
    }

    const parts = result.stdout.split("\0");
    const files = [];
    for (let i = 0; i < parts.length; i++) {
      const entry = parts[i];
      if (!entry || entry.length < 4) continue;
      const xy = entry.slice(0, 2);
      const path = entry.slice(3);
      // A rename or copy carries its old path in the next NUL-separated part.
      if (xy[0] === "R" || xy[0] === "C") i += 1;
      if (!/\.(md|markdown)$/i.test(path)) continue;
      if (xy.includes("D")) continue;
      if (xy !== "??" && !/[MARCU]/.test(xy)) continue;
      files.push({ path, xy, status: statusLabel(xy) });
    }
    files.sort((a, b) => a.path.localeCompare(b.path));
    if (files.length > 0) return { files, root, origin: "working", error: null };

    const last = await lastCommitMarkdown(root);
    return { files: last.files, root, origin: "commit", error: last.error };
  } catch (error) {
    return { files: [], root, origin: null, error: error?.message ?? String(error) };
  }
}

// The open window registers how it takes the keyboard back; a press on any
// control does that, so keys never fall through to the terminal underneath.
let claimKeyboard = () => {};

const own = (element) =>
  element.on_mouse_down("left", (_event, cx) => {
    cx.stop_propagation();
    claimKeyboard();
  });

// For containers holding a text input: stop the press (it must not drag the
// window) without taking the keyboard from the input it just focused.
const keep = (element) =>
  element.on_mouse_down("left", (_event, cx) => cx.stop_propagation());

function badge(text, color) {
  return div()
    .flex_none()
    .px(5)
    .py(1)
    .rounded(4)
    .bg(alpha(color, "1a"))
    .text_size(9.5)
    .font_medium()
    .text_color(color)
    .child(text);
}

function textButton(t, id, label, onClick, options = {}) {
  const { primary = false, disabled = false, hint = null } = options;
  return own(
    h_flex()
      .id(id)
      .flex_none()
      .h(28)
      .px(10)
      .items_center()
      .rounded(7)
      .border_1()
      .border_color(primary ? t.solid : t.input)
      .bg(primary ? t.solid : t.raised)
      .text_color(primary ? t.solid_foreground : t.foreground)
      .text_size(11)
      .font_medium()
      .cursor_pointer()
      .when(disabled, (element) => element.opacity(0.45))
      .when(!disabled, (element) => element.hover((style) => style.opacity(0.88)))
      .on_click((_event, cx) => {
        if (!disabled) onClick(cx);
      }),
  )
    .gap(6)
    .child(label)
    .when(Boolean(hint), (element) =>
      element.child(div().text_size(9.5).opacity(0.6).child(hint)),
    );
}

export default class MarkdownPreview extends View {
  init(_props, cx) {
    this.isController = Boolean(props()?.controller);

    if (this.isController) {
      this.lastTab = null;
      if (checking()) return;
      this.lastTab = focused()?.tab ?? null;

      cx.spawn(async (cx) => {
        for (;;) {
          await cx.sleep(400);
          await this.tick(cx);
        }
      });

      cx.spawn(async (cx) => {
        for (;;) {
          const command = await nextCommand();
          if (command === "open") await this.openFromRequest(cx);
          else if (command === "toggle") await this.toggleFromFocus(cx);
          else if (command === "close") this.closeWindow();
          else if (command === "refresh") await this.tick(cx, true);
        }
      });
      return;
    }

    this.managed = Boolean(props()?.managed);
    this.overlayId = props()?.overlay ?? null;
    this.tab = props()?.tab ?? null;
    this.folder = null;
    this.root = null;
    this.terminal = null;
    this.files = [];
    this.origin = null;
    this.source = "";
    this.selected = null;
    this.comments = [];
    this.selection = null;
    this.draft = "";
    this.drafts = {};
    this.loading = true;
    this.error = "";
    this.status = "";
    this.refreshing = false;
    this.lastScan = 0;
    this.menuOpen = false;
    this.filter = "";
    this.docId = 0;
    this.sending = false;
    this.sentCount = -1;
    this.scroll = ScrollHandle.new();
    // Herdr windows have no resize of their own: the overlay is sized by its
    // content, and the content takes this size, changed by the edge grips.
    this.size = shared(SIZE_KEY) ?? null;
    this.resizing = null;

    this.input = InputState.new({ placeholder: "Write a comment…" });
    this.input.on("change", () => {
      this.draft = this.input.value();
    });
    this.input.on("submit", (event, cx) => {
      if (!event?.secondary) this.addComment(cx);
    });

    this.filterInput = InputState.new({ placeholder: "Filter files…" });
    this.filterInput.on("change", (_event, cx) => {
      this.filter = this.filterInput.value();
      cx.notify();
    });
    this.filterInput.on("submit", (_event, cx) => {
      const first = this.filteredFiles()[0];
      if (first) this.selectFile(first.path, cx);
    });

    this.handle = cx.focus_handle();
    // Keymap bindings run before a focused input sees the key, so Escape and
    // Cmd-Enter work while typing a comment. R is handled in on_key_down
    // instead: an input swallows it first, so typing "r" never refreshes.
    try {
      cx.bind_keys([
        { keystroke: "escape", action: "markdown_preview_close", context: "MarkdownPreview" },
        { keystroke: "cmd-enter", action: "markdown_preview_comment", context: "MarkdownPreview" },
      ]);
    } catch {}
    claimKeyboard = () => this.handle.focus();

    this.loadTabState();
    if (!checking()) {
      // A window does not take the keyboard when it opens; until something in
      // it has focus, keys go to the terminal underneath.
      this.handle.focus();
      cx.timer.after(150, () => {
        if (!this.selection && !this.menuOpen) this.handle.focus();
      });
    }
    if (checking()) {
      this.loading = false;
      return;
    }

    cx.spawn(async (cx) => {
      await this.bootstrap(cx);
    });

    cx.spawn(async (cx) => {
      for (;;) {
        await cx.sleep(FOCUS_MS);
        await this.poll(cx);
      }
    });

    cx.spawn(async (cx) => {
      for (;;) {
        const command = await nextCommand();
        if (command === "open" || command === "refresh") {
          this.loadTabState();
          await this.refresh(cx, true);
          cx.notify();
        } else if (command === "close") {
          this.closeManual();
        } else if (command === "toggle") {
          // A command may reach this window instead of the controller; the
          // window only shows on its own tab, so a toggle here closes it.
          if (focused()?.tab === this.tab) this.closeManual();
        }
      }
    });
  }

  // ---------------------------------------------------------------- controller

  async tick(cx, force = false) {
    const tab = focused()?.tab;
    if (!tab) return;

    const changed = tab !== this.lastTab;
    this.lastTab = tab;
    const tabs = loadTabs();
    const record = shared(OPEN_KEY);
    const openId = record && typeof record === "object" ? record.id : null;
    const openTab = record && typeof record === "object" ? record.tab : null;

    if (openId) {
      if (!tabState(tabs, openTab).open) {
        closeOverlay(openId);
        setShared(OPEN_KEY, null);
        return;
      }
      if (openTab !== tab && !tabState(tabs, tab).open) {
        closeOverlay(openId);
        setShared(OPEN_KEY, null);
        return;
      }
      // A tab that has its own preview open is adopted by the window copy,
      // which rewrites OPEN_KEY. Nothing to do here.
      return;
    }

    if ((changed || force) && tabState(tabs, tab).open) this.openWindow(tab);
  }

  async openFromRequest(cx) {
    const request = fresh(await readRequest());
    const terminal = request?.terminal || focused()?.terminal || null;
    const pane = terminal ? panes().find((entry) => entry.terminal === terminal) : null;
    const folder = request?.folder || pane?.cwd || focused()?.cwd || null;
    const tab = request?.tab || pane?.tab || focused()?.tab || null;
    if (!tab) return;

    // A stale record would otherwise keep us from opening a fresh window.
    const record = shared(OPEN_KEY);
    if (record?.id) {
      closeOverlay(record.id);
      setShared(OPEN_KEY, null);
    }

    const tabs = loadTabs();
    const previous = tabState(tabs, tab);
    tabs[tab] = {
      ...previous,
      open: true,
      terminal,
      folder: folder ?? previous.folder ?? null,
      updatedAt: Date.now(),
    };
    saveTabs(tabs);

    if (request?.focus && focused()?.tab !== tab) {
      run("tab.select", { id: tab });
      await cx.sleep(120);
    }

    await this.tick(cx, true);
  }

  openWindow(tab) {
    const id = openOverlay({
      mod: MOD,
      kind: "window",
      key: MOD,
      props: { managed: true, tab },
    });
    if (id) setShared(OPEN_KEY, { id, tab });
  }

  // The agent bar's button: close the preview for the focused tab if it is the
  // one on screen, else open it there.
  async toggleFromFocus(cx) {
    const tab = focused()?.tab;
    if (!tab) return;
    const record = shared(OPEN_KEY);
    if (record?.id && record.tab === tab) {
      const tabs = loadTabs();
      tabs[tab] = { ...tabState(tabs, tab), open: false, updatedAt: Date.now() };
      saveTabs(tabs);
      this.closeWindow();
      return;
    }
    await this.openFromRequest(cx);
  }

  closeWindow() {
    const record = shared(OPEN_KEY);
    if (record?.id) closeOverlay(record.id);
    setShared(OPEN_KEY, null);
  }

  // ------------------------------------------------------------------- window

  async bootstrap(cx) {
    const request = fresh(await readRequest());
    const state = tabState(loadTabs(), this.tab);

    if (!this.tab) this.tab = request?.tab ?? focused()?.tab ?? null;
    if (!this.folder) this.folder = state.folder ?? request?.folder ?? focused()?.cwd ?? null;
    if (!this.terminal) this.terminal = state.terminal ?? request?.terminal ?? focused()?.terminal ?? null;

    if (this.tab) {
      const tabs = loadTabs();
      const previous = tabState(tabs, this.tab);
      tabs[this.tab] = {
        ...previous,
        open: true,
        folder: this.folder ?? previous.folder ?? null,
        terminal: this.terminal ?? previous.terminal ?? null,
        updatedAt: Date.now(),
      };
      saveTabs(tabs);
      if (this.managed) setShared(OPEN_KEY, { id: this.overlayId, tab: this.tab });
    }

    if (!this.managed && request?.focus && this.tab && focused()?.tab !== this.tab) {
      run("tab.select", { id: this.tab });
    }

    this.loadTabState();
    await this.refresh(cx);
  }

  loadTabState() {
    if (!this.tab) this.tab = focused()?.tab ?? null;
    const state = tabState(loadTabs(), this.tab);
    this.folder = state.folder ?? this.folder ?? null;
    this.terminal = state.terminal ?? this.terminal ?? null;
    this.selected = state.selected ?? null;
    this.comments = Array.isArray(state.comments) ? state.comments : [];
  }

  persist(patch = {}) {
    if (!this.tab) return;
    const tabs = loadTabs();
    const previous = tabState(tabs, this.tab);
    tabs[this.tab] = {
      ...previous,
      folder: this.folder ?? previous.folder ?? null,
      terminal: this.terminal ?? previous.terminal ?? null,
      selected: this.selected,
      comments: this.comments,
      ...patch,
      updatedAt: Date.now(),
    };
    saveTabs(tabs);
  }

  async poll(cx) {
    const tab = focused()?.tab;

    if (tab && this.tab && tab !== this.tab) {
      this.persist();
      const next = tabState(loadTabs(), tab);
      if (next.open) {
        this.drafts[this.tab] = this.draft;
        this.tab = tab;
        this.loadTabState();
        this.draft = this.drafts[tab] ?? "";
        this.input.set_value(this.draft);
        this.filter = "";
        this.filterInput.set_value("");
        this.files = [];
        this.origin = null;
        this.source = "";
        this.selection = null;
        this.menuOpen = false;
        this.docId += 1;
        this.sentCount = -1;
        this.status = "";
        this.error = "";
        if (this.managed) setShared(OPEN_KEY, { id: this.overlayId, tab });
        try {
          this.scroll.scroll_to_item(0);
        } catch {}
        await this.refresh(cx);
        cx.notify();
        return;
      }

      setShared(OPEN_KEY, null);
      if (this.overlayId) closeOverlay(this.overlayId);
      return;
    }

    if (window()?.visible === false) return;
    if (!this.refreshing && Date.now() - this.lastScan > SCAN_MS) {
      await this.refresh(cx, false, true);
    }
  }

  async refresh(cx, force = false, quiet = false) {
    if (this.refreshing) return;
    this.refreshing = true;
    if (!quiet) {
      this.loading = true;
      cx.notify();
    }

    let filesChanged = false;
    let sourceChanged = false;

    try {
      const result = await changedMarkdown(this.folder);
      this.root = result.root ?? null;
      if (result.error) {
        this.error = result.error;
        this.files = [];
        this.origin = null;
        this.source = "";
        filesChanged = true;
      } else {
        this.error = "";
        const originChanged = this.origin !== result.origin;
        this.origin = result.origin;
        filesChanged = originChanged || !sameFiles(this.files, result.files);
        this.files = result.files;
        if (!this.files.some((file) => file.path === this.selected)) {
          this.selected = this.files[0]?.path ?? null;
          this.docId += 1;
          this.selection = null;
          filesChanged = true;
        }
        const source = await this.readSelected();
        sourceChanged = source !== this.source;
        this.source = source;
        if (sourceChanged) this.selection = null;
      }
    } catch (error) {
      this.error = error?.message ?? String(error);
      filesChanged = true;
    }

    this.refreshing = false;
    this.lastScan = Date.now();
    this.loading = false;
    if (!quiet || filesChanged || sourceChanged) cx.notify();
  }

  async readSelected() {
    if (!this.selected) return "";
    const base = this.root || this.folder;
    if (!base) return "";
    try {
      const full = (await readTextFile(joinPath(base, this.selected))) ?? "";
      this.error = "";
      return full;
    } catch (error) {
      this.error = `Cannot read ${this.selected}: ${error?.message ?? String(error)}`;
      return "";
    }
  }

  filteredFiles() {
    const query = this.filter.trim().toLowerCase();
    return query
      ? this.files.filter((file) => file.path.toLowerCase().includes(query))
      : this.files;
  }

  selectFile(path, cx) {
    if (!path) return;
    if (this.selected !== path) {
      this.selected = path;
      this.docId += 1;
      this.selection = null;
      this.draft = "";
      this.input.set_value("");
      try {
        this.scroll.scroll_to_item(0);
      } catch {}
    }
    this.menuOpen = false;
    this.persist();
    cx.spawn(async (cx) => {
      this.source = await this.readSelected();
      cx.notify();
    });
    cx.notify();
  }

  // `from`/`to`: the slice of the source the reporting TextView renders; its
  // range is relative to that slice.
  onSelection(selection, from, to, cx) {
    if (!selection?.range || !selection.text?.trim()) {
      // Clicking into the comment field clears the native selection. Keep the
      // last anchor: the comment still needs its source range.
      return;
    }
    const start = Math.max(from, Math.min(to, from + selection.range.start));
    const end = Math.max(start, Math.min(to, from + selection.range.end));
    if (end <= start) {
      this.selection = null;
      cx.notify();
      return;
    }
    this.selection = {
      start,
      end,
      lineStart: lineAt(this.source, start),
      lineEnd: lineAt(this.source, Math.max(start, end - 1)),
      quote: this.source.slice(start, end).trim(),
    };
    this.status = "";
    cx.timer.after(30, () => this.input.focus());
    cx.notify();
  }

  cancelComment(cx) {
    this.selection = null;
    this.draft = "";
    this.input.set_value("");
    this.input.blur();
    this.handle.focus();
    cx.notify();
  }

  addComment(cx) {
    if (!this.selection) {
      this.status = "Select text in the preview first.";
      cx.notify();
      return;
    }
    if (!this.selected) {
      this.status = "Choose a file first.";
      cx.notify();
      return;
    }
    const text = (this.input.value() || this.draft || "").trim();
    if (!text) {
      this.status = "Write a comment first.";
      cx.notify();
      return;
    }

    const anchor = this.selection;
    this.comments = [
      ...this.comments,
      {
        id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
        file: this.selected,
        start: anchor.start,
        end: anchor.end,
        lineStart: anchor.lineStart,
        lineEnd: anchor.lineEnd,
        quote: anchor.quote,
        text,
      },
    ];
    this.selection = null;
    this.draft = "";
    this.input.set_value("");
    this.input.blur();
    this.handle.focus();
    this.sentCount = -1;
    this.status = "Comment added.";
    this.persist();
    cx.notify();
  }

  removeComment(id, cx) {
    this.comments = this.comments.filter((comment) => comment.id !== id);
    this.sentCount = -1;
    this.persist();
    cx.notify();
  }

  clearComments(cx) {
    if (!this.comments.length) return;
    this.comments = [];
    this.sentCount = -1;
    this.persist();
    cx.notify();
  }

  buildReview() {
    const byFile = new Map();
    for (const comment of this.comments) {
      if (!byFile.has(comment.file)) byFile.set(comment.file, []);
      byFile.get(comment.file).push(comment);
    }

    const lines = [
      `Review comments on changed Markdown in ${basename(this.root || this.folder)}:`,
      "",
    ];
    let index = 0;
    for (const [file, comments] of byFile) {
      lines.push(`## ${file}`);
      for (const comment of [...comments].sort((a, b) => a.lineStart - b.lineStart)) {
        index += 1;
        lines.push(`${index}. ${lineLabel(comment)}`);
        const quote = String(comment.quote ?? "").trim();
        if (quote) for (const line of quote.split("\n")) lines.push(`   > ${line}`);
        lines.push(`   ${String(comment.text ?? "").trim()}`);
        lines.push("");
      }
    }
    lines.push("Please address these comments.");
    return lines.join("\n").trimEnd();
  }

  async submit(cx) {
    if (!this.comments.length || this.sending) return;
    if (!this.terminal) {
      this.status = "No terminal to send to.";
      cx.notify();
      return;
    }

    this.sending = true;
    this.status = "Sending review…";
    cx.notify();

    const count = this.comments.length;
    try {
      const result = await hc(["send", this.terminal, this.buildReview()]);
      if (result.code === 0) {
        this.status = `Sent ${count} comment${count === 1 ? "" : "s"} to ${this.terminal}.`;
        this.sentCount = count;
      } else {
        this.status = `Send failed: ${(result.stderr || result.stdout || `exit ${result.code}`)
          .trim()
          .slice(0, 240)}`;
      }
    } catch (error) {
      this.status = `Send failed: ${error?.message ?? String(error)}`;
    }

    this.sending = false;
    cx.notify();
  }

  closeManual() {
    this.persist({ open: false });
    setShared(OPEN_KEY, null);
    if (this.overlayId) closeOverlay(this.overlayId);
  }

  close() {
    if (this.isController) return;
    this.persist();
    const record = shared(OPEN_KEY);
    if (record?.id === this.overlayId) setShared(OPEN_KEY, null);
  }

  // -------------------------------------------------------------------- render

  render(cx) {
    if (this.isController) return div().w(0).h(0);

    const t = theme();
    const { width, height } = this.windowSize();
    const filtered = this.filteredFiles();
    const current = this.files.find((file) => file.path === this.selected);

    const header = h_flex()
      .h(46)
      .flex_none()
      .px(14)
      .gap(10)
      .items_center()
      .border_b(1)
      .border_color(t.border)
      .child(div().text_size(13.5).font_semibold().text_color(t.foreground).child("Markdown review"))
      .child(
        div()
          .flex_1()
          .min_w(0)
          .truncate()
          .text_size(10.5)
          .text_color(t.dim)
          .child(`${basename(this.root || this.folder)} · ${terminalLabel(this.terminal)}`),
      )
      .child(
        textButton(
          t,
          "mp-refresh",
          "Refresh",
          (cx) =>
            cx.spawn(async (cx) => {
              await this.refresh(cx, true);
            }),
          { hint: "R" },
        ),
      )
      .child(textButton(t, "mp-close", "Close", () => this.closeManual(), { hint: "Esc" }));

    const fileBar = h_flex()
      .px(12)
      .py(8)
      .flex_none()
      .gap(8)
      .items_center()
      .child(
        own(
          h_flex()
            .id("mp-file")
            .flex_1()
            .min_w(0)
            .h(32)
            .px(10)
            .gap(8)
            .items_center()
            .rounded(8)
            .border_1()
            .border_color(this.menuOpen ? t.accent : t.input)
            .bg(t.background)
            .cursor_pointer()
            .hover((element) => element.bg(t.hover))
            .on_click((_event, cx) => {
              this.menuOpen = !this.menuOpen;
              if (this.menuOpen) cx.timer.after(30, () => this.filterInput.focus());
              cx.notify();
            })
            .child(div().flex_none().text_size(10).text_color(t.dim).child("▾"))
            .child(
              div()
                .flex_1()
                .min_w(0)
                .truncate()
                .text_size(12.5)
                .font_medium()
                .text_color(t.foreground)
                .child(this.selected ?? "No changed Markdown"),
            )
            .when(Boolean(current), (element) => element.child(badge(current.status, t.accent)))
            .child(
              div()
                .flex_none()
                .text_size(10.5)
                .text_color(t.dim)
                .child(
                  `${this.files.length} file${this.files.length === 1 ? "" : "s"}` +
                    (this.origin === "commit" && this.files.length > 0 ? " · last commit" : ""),
                ),
            ),
        ),
      );

    const menu = this.menuOpen
      ? v_flex()
          .mx(12)
          .mb(8)
          .flex_none()
          .gap(4)
          .p(6)
          .rounded(8)
          .border_1()
          .border_color(t.input)
          .bg(t.background)
          .child(
            keep(h_flex())
              .h(28)
              .flex_none()
              .px(7)
              .gap(6)
              .rounded(6)
              .bg(t.surface)
              .items_center()
              .child(
                Input.new(this.filterInput)
                  .flex_1()
                  .h_full()
                  .text_size(11.5)
                  .text_color(t.foreground),
              ),
          )
          .child(
            v_flex()
              .id("mp-file-list")
              .h(Math.min(240, Math.max(30, filtered.length * 30)))
              .min_h(0)
              .overflow_y_scrollbar()
              .when(filtered.length === 0, (element) =>
                element.child(
                  div().px(8).py(6).text_size(11).text_color(t.dim).child("No matching files"),
                ),
              )
              .children(
                filtered.map((file, index) =>
                  own(
                    h_flex()
                      .id(`mp-file-${index}`)
                      .h(30)
                      .px(8)
                      .gap(8)
                      .items_center()
                      .rounded(6)
                      .when(file.path === this.selected, (element) => element.bg(t.selected))
                      .cursor_pointer()
                      .hover((element) => element.bg(t.hover))
                      .on_click((_event, cx) => this.selectFile(file.path, cx))
                      .child(badge(file.status, t.accent))
                      .child(
                        div()
                          .flex_1()
                          .min_w(0)
                          .truncate()
                          .text_size(12)
                          .text_color(t.foreground)
                          .child(file.path),
                      )
                      .child(div().flex_none().text_size(10).text_color(t.dim).child(basename(file.path))),
                  ),
                ),
              ),
          )
      : null;

    const docKey = `${this.docId}-${hashText(this.source)}`;
    const previewBody =
      this.files.length === 0
        ? v_flex()
            .flex_1()
            .min_h(0)
            .items_center()
            .justify_center()
            .gap(6)
            .p(24)
            .child(
              div()
                .text_size(12.5)
                .text_color(t.muted)
                .child(
                  this.loading
                    ? "Loading changed Markdown…"
                    : "No changed or last-commit Markdown files",
                ),
            )
            .child(
              div()
                .text_size(10.5)
                .text_color(t.dim)
                .child(
                  this.error ||
                    this.root ||
                    this.folder ||
                    "Open a Git repository with changed .md files.",
                ),
            )
        : v_flex()
            .id(`mp-preview-${docKey}`)
            .flex_1()
            .min_h(0)
            .overflow_y_scrollbar()
            .track_scroll(this.scroll)
            .on_mouse_down("left", (_event, cx) => cx.stop_propagation())
            .when(Boolean(this.error), (element) =>
              element.child(
                div()
                  .mx(12)
                  .mt(12)
                  .p(8)
                  .rounded(7)
                  .bg(alpha(t.blocked, "1a"))
                  .text_size(10.5)
                  .text_color(t.blocked)
                  .child(this.error),
              ),
            )
            .child(
              v_flex()
                .flex_none()
                .px(24)
                .py(20)
                .gap(2)
                .children(
                  this.source
                    ? this.renderDocument(t, docKey)
                    : [div().text_size(11.5).text_color(t.dim).child("This file is empty.")],
                ),
            );

    const preview = v_flex()
      .flex_1()
      .min_w(0)
      .min_h(0)
      .px(12)
      .pb(12)
      .child(
        v_flex()
          .flex_1()
          .min_h(0)
          .rounded(10)
          .border_1()
          .border_color(t.border)
          .bg(t.surface)
          .child(previewBody),
      );

    const sent = this.comments.length > 0 && this.sentCount === this.comments.length;
    const elsewhere = this.comments.filter((comment) => comment.file !== this.selected).length;
    const footer = h_flex()
      .flex_none()
      .h(44)
      .px(14)
      .gap(8)
      .items_center()
      .border_t(1)
      .border_color(t.border)
      .child(
        div()
          .flex_1()
          .min_w(0)
          .truncate()
          .text_size(10.5)
          .text_color(this.error ? t.blocked : t.dim)
          .child(
            this.resizing
              ? `${width} × ${height}`
              : this.status ||
                  `${this.comments.length} comment${this.comments.length === 1 ? "" : "s"}` +
                    (elsewhere ? ` (${elsewhere} in other files)` : "") +
                    ` · select text to comment · sends to ${terminalLabel(this.terminal)}`,
          ),
      )
      .when(this.comments.length > 0, (element) =>
        element.child(textButton(t, "mp-clear", "Clear all", (cx) => this.clearComments(cx))),
      )
      .child(
        textButton(
          t,
          "mp-send",
          this.sending ? "Sending…" : sent ? "Sent ✓" : `Send review (${this.comments.length})`,
          (cx) =>
            cx.spawn(async (cx) => {
              await this.submit(cx);
            }),
          {
            primary: true,
            disabled: this.comments.length === 0 || this.sending || sent,
          },
        ),
      );

    // `edges`: which sides the grip moves (l, r, t, b). Right and bottom grips
    // stop the press and only grow the content. A mod cannot move its window,
    // so left and top grips let the press through to Herdr's window drag, which
    // moves the window with the pointer, and grow the content by the same
    // amount: the opposite edge stays put. One mouse-down handler only:
    // `own()` would add a second whose stop_propagation keeps this one silent.
    const grip = (id, edges, element) =>
      element
        .id(id)
        .absolute()
        .on_mouse_down("left", (_event, cx) => {
          if (!edges.includes("l") && !edges.includes("t")) cx.stop_propagation();
          this.resizing = { edges, x: null, y: null, width, height };
        });

    return v_flex()
      .id("markdown-preview")
      .key_context("MarkdownPreview")
      .track_focus(this.handle)
      .relative()
      .w(width)
      .h(height)
      .bg(t.popover)
      .rounded(10)
      .on_window_mouse_move((event, cx) => this.onResize(event, cx))
      .on_window_mouse_up("left", (_event, cx) => this.endResize(cx))
      .text_color(t.foreground)
      // A press on a free area drags the window (not stopped) and takes the
      // keyboard, so keys stop going to the terminal behind it.
      .on_mouse_down("left", () => this.handle.focus())
      .on_key_down((event, cx) => {
        const mods = event.modifiers ?? {};
        if (event.key === "r" && !mods.platform && !mods.control && !mods.alt && !mods.shift) {
          cx.stop_propagation();
          cx.spawn(async (cx) => {
            await this.refresh(cx, true);
          });
        }
      })
      .on_action("markdown_preview_comment", (_event, cx) => {
        if (this.selection) this.addComment(cx);
      })
      .on_action("markdown_preview_close", (_event, cx) => {
        if (this.menuOpen) {
          this.menuOpen = false;
          this.filterInput.blur();
          this.handle.focus();
          cx.notify();
          return;
        }
        if (this.selection) {
          this.cancelComment(cx);
          return;
        }
        this.closeManual();
      })
      .child(header)
      .child(fileBar)
      .when(Boolean(menu), (element) => element.child(menu))
      .child(preview)
      .child(footer)
      .child(grip("mp-grip-r", "r", div().top(0).right(0).w(GRIP).h_full().cursor_ew_resize()))
      .child(grip("mp-grip-b", "b", div().left(0).bottom(0).h(GRIP).w_full().cursor_ns_resize()))
      .child(grip("mp-grip-l", "l", div().top(0).left(0).w(GRIP).h_full().cursor_ew_resize()))
      .child(grip("mp-grip-t", "t", div().top(0).left(0).h(GRIP).w_full().cursor_ns_resize()))
      .child(grip("mp-grip-lt", "lt", div().top(0).left(0).w(14).h(14).cursor_nwse_resize()))
      .child(
        grip(
          "mp-grip-rb",
          "rb",
          div()
            .right(0)
            .bottom(0)
            .w(18)
            .h(18)
            .flex()
            .items_center()
            .justify_center()
            .text_size(10)
            .text_color(t.dim)
            .cursor_nwse_resize()
            .child("◢"),
        ),
      );
  }

  // The drawable area of the app window, or null while checking.
  viewport() {
    try {
      const size = globalThis.window?.viewport_size?.();
      if (!size) return null;
      // Mod pixels are scaled by Herdr's zoom; the viewport is not.
      const zoom = Number(settings()?.zoom) || 1;
      return { width: size.width / zoom, height: size.height / zoom };
    } catch {
      return null;
    }
  }

  windowSize() {
    const viewport = this.viewport();
    const maxWidth = viewport?.width ?? 1400;
    const maxHeight = viewport?.height ?? 900;
    const width = this.size?.width ?? maxWidth * WINDOW_WIDTH;
    const height = this.size?.height ?? maxHeight * WINDOW_HEIGHT;
    return {
      width: Math.round(Math.max(Math.min(MIN_WIDTH, maxWidth), Math.min(width, maxWidth))),
      height: Math.round(Math.max(Math.min(MIN_HEIGHT, maxHeight), Math.min(height, maxHeight))),
    };
  }

  onResize(event, cx) {
    const drag = this.resizing;
    if (!drag) return;
    // The origin is the first move, so every delta uses the same coordinates.
    if (drag.x === null) {
      drag.x = event.position.x;
      drag.y = event.position.y;
      // Pointer positions and the sizes the mod sets need not share units
      // (display scale, zoom). The root's bounds, in the pointer's units, next
      // to the width it was given say how many pointer px make one mod px.
      const measured = event.bounds?.width / drag.width;
      drag.scale = Number.isFinite(measured) && measured > 0 ? measured : 1;
      return;
    }
    const next = { width: drag.width, height: drag.height };
    const dx = (event.position.x - drag.x) / drag.scale;
    const dy = (event.position.y - drag.y) / drag.scale;
    if (drag.edges.includes("r")) next.width = drag.width + dx;
    if (drag.edges.includes("l")) next.width = drag.width - dx;
    if (drag.edges.includes("b")) next.height = drag.height + dy;
    if (drag.edges.includes("t")) next.height = drag.height - dy;
    this.size = next;
    cx.notify();
  }

  endResize(cx) {
    if (!this.resizing) return;
    this.resizing = null;
    if (this.size) setShared(SIZE_KEY, this.windowSize());
    cx.notify();
  }

  // The document is cut into runs of whole Markdown blocks, each its own
  // TextView, so a comment (or the composer) can sit directly under the block
  // its lines belong to.
  renderDocument(t, docKey) {
    const source = this.source;
    const ends = blockEnds(source);
    const anchorOf = (start, end) => blockAfter(ends, Math.max(start, end - 1), source.length);
    const clamp = (value) => Math.max(0, Math.min(source.length, value));

    const here = this.comments
      .filter((comment) => comment.file === this.selected)
      .map((comment) => {
        const start = clamp(comment.start);
        const end = Math.max(start, clamp(comment.end));
        return { comment, start, end, anchor: anchorOf(start, end) };
      })
      .sort((a, b) => a.start - b.start);
    const selection = this.selection
      ? { ...this.selection, anchor: anchorOf(this.selection.start, this.selection.end) }
      : null;

    const cuts = new Set(here.map((entry) => entry.anchor));
    if (selection) cuts.add(selection.anchor);
    const bounds = [...cuts].sort((a, b) => a - b);
    if (bounds[bounds.length - 1] !== source.length) bounds.push(source.length);

    const children = [];
    let from = 0;
    bounds.forEach((to, index) => {
      if (to > from) children.push(this.renderSegment(t, docKey, index, from, to, here, selection));
      for (const entry of here) {
        if (entry.anchor === to) children.push(this.renderCommentCard(t, entry.comment));
      }
      if (selection && selection.anchor === to) children.push(this.renderComposer(t, selection));
      from = to;
    });
    return children;
  }

  renderSegment(t, docKey, index, from, to, here, selection) {
    const text = this.source.slice(from, to);
    let element = TextView.markdown(`mp-doc-${docKey}-${index}-${hashText(text)}`, text)
      .selectable(true)
      .scrollable(false)
      .flex_none()
      .text_size(13)
      .text_color(t.foreground)
      .on_selection_change((value, cx) => this.onSelection(value, from, to, cx));

    const paint = (start, end, color) => {
      const a = Math.max(start, from) - from;
      const b = Math.min(end, to) - from;
      if (b > a) element = element.highlight_range(a, b, color);
    };
    for (const entry of here) paint(entry.start, entry.end, alpha(t.selection, "aa"));
    if (selection) paint(selection.start, selection.end, alpha(t.accent, "55"));
    return element;
  }

  renderCommentCard(t, comment) {
    return own(
      v_flex()
        .id(`mp-c-${comment.id}`)
        .flex_none()
        .my(8)
        .ml(8)
        .p(10)
        .gap(6)
        .rounded(8)
        .border_1()
        .border_l(3)
        .border_color(t.accent)
        .bg(t.background)
        .child(
          h_flex()
            .gap(8)
            .items_center()
            .child(badge(lineLabel(comment), t.accent))
            .child(
              div()
                .flex_1()
                .min_w(0)
                .truncate()
                .text_size(10.5)
                .text_color(t.muted)
                .child(oneLine(truncate(comment.quote, 160))),
            )
            .child(
              own(
                div()
                  .id(`mp-x-${comment.id}`)
                  .flex_none()
                  .px(6)
                  .py(1)
                  .rounded(4)
                  .text_size(10.5)
                  .text_color(t.dim)
                  .cursor_pointer()
                  .hover((element) => element.bg(t.raised).text_color(t.foreground))
                  .on_click((_event, cx) => this.removeComment(comment.id, cx))
                  .child("Delete"),
              ),
            ),
        )
        .child(div().text_size(12.5).text_color(t.foreground).child(comment.text)),
    );
  }

  renderComposer(t, selection) {
    return keep(
      v_flex()
        .id("mp-composer")
        .flex_none()
        .my(8)
        .ml(8)
        .p(10)
        .gap(8)
        .rounded(8)
        .border_1()
        .border_l(3)
        .border_color(t.accent)
        .bg(t.background)
        .child(
          h_flex()
            .gap(8)
            .items_center()
            .child(badge(lineLabel(selection), t.accent))
            .child(
              div()
                .flex_1()
                .min_w(0)
                .truncate()
                .text_size(10.5)
                .text_color(t.muted)
                .child(oneLine(truncate(selection.quote, 160))),
            ),
        )
        .child(
          h_flex()
            .h(32)
            .flex_none()
            .px(9)
            .gap(6)
            .items_center()
            .rounded(8)
            .border_1()
            .border_color(t.input)
            .bg(t.surface)
            .child(
              Input.new(this.input).flex_1().h_full().text_size(12).text_color(t.foreground),
            ),
        )
        .child(
          h_flex()
            .gap(8)
            .items_center()
            .child(div().flex_1())
            .child(
              textButton(t, "mp-cancel", "Cancel", (cx) => this.cancelComment(cx), { hint: "Esc" }),
            )
            .child(
              textButton(t, "mp-add", "Comment", (cx) => this.addComment(cx), {
                primary: true,
                hint: "⌘↩",
              }),
            ),
        ),
    );
  }
}
