# Tasks layout

Herdr's `main` without the sidebar: the Agent bar across the top, one terminal
below it with a pane header, and Herdr's Files/Changes panel hidden but still
reachable. Two zero-size blocks keep New Task and Branch cleanup alive in the
background.

The bar and the terminal can swap places, and the bar can collapse to leave
only the terminal. Both are live toggles, from the Agent bar's header or the
pane header, and from ⌘⇧I and ⌘⇧F.

**Install:** copy `layouts/tasks.json` into `~/.config/herdr-app/layouts/` and
install the `agent-bar`, `tasks-pane`, `new-task` and `branch-cleanup` mods
(this repo's `install.sh` does all of it). Switch with
`herdr-app do layout.switch --name tasks` or ⌘⇧L.

It is **not** a clone (`cloned_from` is absent): Herdr only accepts structural
`layout.set` edits on a personal layout, and the invert toggle reorders the
root's children at run time. A clone would ignore that edit.

## What you see

Top to bottom:

- **Agent bar**, 138px, a block showing `agent-bar`; the window drags by it.
  Inverted, it is the last root child and sits below the terminal instead.
- **Work body**, a row with 8px padding and gap:
  - **Main**, a lone active tab: one pane, radius 10, 1px `border` (1px `accent`
    when focused), with a 30px top header showing this repo's `tasks-pane` mod.
  - **Panel**, 368px, hidden by default (`"hidden": true`), holding a stack of
    Herdr's `files` (active) and `changes` mods. ⌘B or the Agent bar's Files
    button shows and hides it.
- **Two zero-size blocks** after the row: `new-task` and `branch-cleanup` with
  `props: { "auto": true }`. They never show; they keep those mods running so
  the New Task cache stays warm and the branch scan runs every 15 minutes.

There is no sidebar and no tab bar; tabs are selected with ⌘1–⌘9 and cycled with
⌃Tab.

## Invert and collapse

- **Invert** (⌘⇧I, or the swap-vertical button in the Agent bar header): moves
  the `agentbar` node to the end of the root's children, so the terminal is on
  top and the bar is at the bottom. Running it again puts the bar first. The
  order is written back to `layouts/tasks.json` with `layout.set`, so it
  survives restarts. The zero-size cache blocks move to the far end from the
  bar (and their size resets to 0): if they sat between the terminal and the
  bar, the divider would resize a cache instead of the bar.
- **Collapse** (⌘⇧F, the collapse button in the Agent bar header, or the
  terminal header's expand button): flips the `agentbar` node's `hidden` and
  writes it with `layout.set`, then `layout.hide`/`layout.show` moves the
  window. `layout.toggle` alone is not enough: it changes the window but not
  `layout()`, so the pane header kept offering the wrong action. The terminal
  then fills the window; the same button brings the bar back.
- With more than one pane in the tab, the terminal header's expand button keeps
  its normal `pane.zoom` behaviour; with a lone pane (the usual case) it toggles
  the bar instead, because zoom would do nothing. While the bar is shown it
  reads **Expand terminal area**; while hidden, **Show agent bar**.
- Both keys and both header buttons go through the `tasks-pane` mod's
  `nextCommand()` loop, so they still work while the bar is hidden.

## Built from

Herdr's shipped `files` and `changes` mods, plus this repo's `agent-bar`,
`tasks-pane` (a copy of Herdr's `pane` header with the bar toggle added),
`new-task` and `branch-cleanup`. No custom art beyond two SVG icons.

## Watch out

- The zero-size cache blocks are load-bearing. Removing them makes New Task
  start cold and stops background branch scans. Keep them away from the divider
  between the terminal and the bar; the invert toggle moves them to the far end.
- The bar drops `window_drag` while it is at the bottom: Herdr pins a
  window-drag block to the top, so leaving the flag on would keep it there.
  The window cannot be dragged by the bar in that state.
- The panel is hidden, not removed: if your layout has no `panel` id, ⌘B and the
  Files button have nothing to toggle.
- Do not add `cloned_from`: Herdr treats clones as shipped for `layout.set` and
  silently ignores the child reorder. The invert toggle would then only rewrite
  the file, not the window.
- The layout expects the four mods to be installed; missing ones show as empty
  blocks.
- `tasks-pane` is a copy of Herdr's `pane` header. If Herdr changes the shipped
  header, compare the two.

## Done when

- `herdr-app do layout.switch --name tasks` shows the bar, one terminal and no
  sidebar.
- ⌘T opens New Task, ⌘⇧B opens Branch cleanup, ⌘B toggles the Files panel.
- ⌘⇧I moves the bar to the bottom and back; ⌘⇧F hides it and the terminal fills
  the window; the terminal header's expand button does the same.
- After a minute, `~/.config/herdr-app/branch-cleanup-last.json` exists and the
  Agent bar shows a cleanup count.
