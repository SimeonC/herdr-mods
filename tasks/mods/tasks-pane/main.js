// The tasks layout's pane header: the program's icon, the agent's name or the
// terminal's title, the folder, the agent's status, and buttons to split,
// zoom or collapse, and close this pane.
//
// The expand button doubles as the way back when the agent bar is collapsed:
// with one pane in the tab it toggles the bar instead of zooming (a lone pane
// has nothing to zoom), and it also owns ⌘⇧F and ⌘⇧I so both keep working
// while the bar is hidden. Props from the app: { pane, terminal }.

import { View, div, svg, image } from "gpui-kit";
import { h_flex } from "gpui-base";
import { panes, props, run, theme, home, layout, nextCommand, checking } from "herdr";

// Match the first visible tab frame, including the active child of a stack.
function paneFrame(node) {
  if (!node || node.hidden) return null;
  if (node.content?.tab && node.content.pane) return node.content.pane;
  let children = node.children ?? [];
  if (node.type === "stack") {
    const visible = children.filter((child) => !child.hidden);
    children = [visible.find((child) => child.id === node.active) ?? visible[0]];
  }
  for (const child of children) {
    const frame = paneFrame(child);
    if (frame) return frame;
  }
  return null;
}

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

function icon(p, size, color) {
  if (!p?.icon) return null;
  return p.tint ? svg(p.icon).size(size).flex_none().text_color(color) : image(p.icon).w(size).h(size).flex_none();
}

function folder(cwd) {
  if (!cwd) return "";
  const h = home();
  return cwd === h ? "~" : cwd.startsWith(h + "/") ? "~" + cwd.slice(h.length) : cwd;
}

export default class TasksPane extends View {
  init(_props, cx) {
    this.hovered = false;
    // `herdr-app check` loads the mod once; an endless nextCommand wait there
    // is reported as a stranded script.
    if (checking()) return;
    // The bar can be hidden, so the header is where these keys are handled.
    cx.spawn(async (cx) => {
      for (;;) {
        const command = await nextCommand();
        if (command === "toggleCollapse") this.toggleCollapse();
        else if (command === "toggleInvert") this.toggleInvert();
        cx.notify();
      }
    });
  }

  me() {
    return panes().find((p) => p.pane === props()?.pane);
  }

  bar() {
    return find(layout(), "agentbar");
  }

  /// Write the hidden state through layout.set: layout.toggle only changes the
  /// window, so layout() (and every other copy of this header) never sees it.
  toggleCollapse() {
    const tree = layout();
    const children = Array.isArray(tree?.children) ? tree.children.slice() : null;
    if (!children) return;
    const index = children.findIndex((child) => child.id === "agentbar");
    if (index < 0) return;
    const bar = children[index];
    const hidden = bar.hidden !== true;
    children[index] = { ...bar, hidden };
    // layout.set persists the state (so layout() and every copy of this header
    // see it); layout.hide/show is what actually moves the window.
    run("layout.set", { layout: { ...tree, children } });
    run(hidden ? "layout.hide" : "layout.show", { id: "agentbar" });
  }

  /// Move the bar from the top of the window to the bottom, or back. Only a
  /// personal layout takes structural edits at run time (no cloned_from).
  toggleInvert() {
    const tree = layout();
    const children = Array.isArray(tree?.children) ? tree.children.slice() : null;
    if (!children) return;
    const index = children.findIndex((child) => child.id === "agentbar");
    if (index < 0) return;
    const bar = children[index];
    const toBottom = index === 0;
    const rest = children.filter((child) => child.id !== "agentbar");
    // The zero-size cache blocks become the divider's resize target when they
    // sit between the terminal and the bar, so keep them at the far end from
    // it. Reset the size a stray drag may have left on one.
    const caches = rest
      .filter((child) => child.id.endsWith("-cache"))
      .map((child) => ({ ...child, size: { px: 0 } }));
    const others = rest.filter((child) => !child.id.endsWith("-cache"));
    // Herdr keeps a window-drag block at the top of the window. Drop the flag
    // when the bar moves to the bottom; the top edge is no longer the bar.
    bar.window_drag = !toBottom;
    const next = toBottom ? [...caches, ...others, bar] : [bar, ...others, ...caches];
    run("layout.set", { layout: { ...tree, children: next } });
  }

  button(t, id, icon, action, tip) {
    return div()
      .id(id)
      .p(3)
      .rounded(4)
      .text_color(t.dim)
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .tooltip(tip)
      .on_click((_e, cx) => {
        cx.stop_propagation();
        action();
        cx.notify();
      })
      .child(svg(`mods/tasks-pane/${icon}.svg`).size(14));
  }

  render(cx) {
    const t = theme();
    const p = this.me();
    if (!p) return div();
    const name = p.name || ((p.program?.agent || p.program?.shell) && p.program.name) || p.title || p.program?.name || "shell";
    const pic = icon(p.program, 14, t.dim);
    const st = p.status;
    const pane = p.pane;
    const bottom = paneFrame(layout())?.header?.position === "bottom";
    // With one pane the expand button has nothing to zoom; use it for the bar.
    const alone = panes().filter((q) => q.tab === p.tab).length <= 1;
    const barHidden = this.bar()?.hidden === true;
    // The bar's visibility is the button's state: expand the terminal while
    // the bar is shown, bring the bar back while it is hidden.
    const zoomIcon = alone ? (barHidden ? "unzoom" : "zoom") : p.zoomed ? "unzoom" : "zoom";
    const zoomTip = alone
      ? barHidden ? "Show agent bar" : "Expand terminal area"
      : p.zoomed ? "Unzoom this pane" : "Zoom this pane";
    return h_flex()
      .id(`pane-head-${pane}`)
      .size_full()
      .px(10)
      .gap(8)
      .items_center()
      .bg(t.background)
      .when(bottom, (el) => el.border_t(1))
      .when(!bottom, (el) => el.border_b(1))
      .border_color(t.border)
      .text_size(12)
      .on_hover((hovered, cx) => { this.hovered = hovered; cx.notify(); })
      .on_click(() => run("pane.focus", { pane }))
      .when(Boolean(pic), (el) => el.child(pic))
      .child(div().flex_none().truncate().max_w(260).font_medium().text_color(t.foreground).child(name))
      .child(div().flex_1().truncate().text_color(t.dim).child(folder(p.cwd)))
      .when(st === "working", (el) => el.child(svg("mods/tasks-pane/spinner.svg").size(12).flex_none().text_color(t.working).spin(900)))
      .when(st === "blocked", (el) => el.child(div().flex_none().px(6).h(18).flex().items_center().rounded(5).bg(t.blocked + "26").text_size(10.5).font_semibold().text_color(t.blocked).child("Needs you")))
      .when(st === "done", (el) => el.child(div().size(7).flex_none().rounded(4).bg(t.done)))
      .when(this.hovered, (el) => el
        .child(this.button(t, `ph-r-${pane}`, "split-right", () => run("pane.split", { direction: "right", pane }), "Split right"))
        .child(this.button(t, `ph-d-${pane}`, "split-down", () => run("pane.split", { direction: "down", pane }), "Split down"))
        .child(this.button(t, `ph-z-${pane}`, zoomIcon,
          alone ? () => this.toggleCollapse() : () => run("pane.zoom", { pane }), zoomTip))
        .child(this.button(t, `ph-x-${pane}`, "close", () => run("pane.close", { pane }), "Close this pane")));
  }
}
