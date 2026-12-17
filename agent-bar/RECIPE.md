# Agent bar

A horizontal strip for the top of the window: a masonry grid of agent cards on
the left and a compact column of every other live terminal on the right. The two
scroll independently. Click a card or a terminal row to go to it; a port opens
its `http://localhost:<port>` in the browser.

**Install:** copy `mods/agent-bar/` into `~/.config/herdr-app/mods/` and run
`herdr-app check ~/.config/herdr-app/mods/agent-bar`. Put it in a layout as a
block, e.g. `{ "id": "agentbar", "type": "block", "size": { "px": 138 }, "content": { "mod": "agent-bar" } }`;
the `tasks` item in this repo is a complete layout that uses it.

## What you see

One bar, top to bottom:

- **Header, 34px.** A solid **New Task** button (⌘T) that opens `new-task`; a
  **New Claude Session** button (⌘⇧T) that opens a Claude tab in the focused
  folder, in the space already showing it; an **Open Terminal in &lt;folder&gt;**
  button (⌘N) that runs `space.new` in the focused terminal's folder; then,
  right-aligned, `Cleaning N…` or `N to clean`
  (opens `branch-cleanup`), `N needs you` (blocked agents), agent and terminal
  counts, a **Workday / Day off** button that swaps its label and icon with
  today's `first-start` setting and opens the recap (Day off is green), a
  **Markdown** button (opens the Markdown review for the focused tab), a
  **Kaleidoscope** icon button (opens `kaleidoscope://changeset?path=<folder>`
  for the focused folder, the `kwatch` alias's URL),
  then five icon buttons: swap-vertical (moves the bar to the other edge,
  ⌘⇧I), collapse (hides the bar, ⌘⇧F), Files (toggles the right-hand panel),
  Commands (command palette), plus (Herdr's new-tab menu).
- **Agent grid, left.** Cards are 232px wide and as tall as their content,
  placed into the currently shortest column (leftmost on a tie) in its own
  vertical scroll area. A card is rounded 9, has a 1px border (`accent` when
  focused), the
  status glyph and agent name, the space/tab it lives in, the repo group it
  belongs to (derived from the pane's cwd: the segment after `.worktrees/` or
  `Development/`), and a link to its parent when it has one. Sub-sessions an
  agent started (terminals whose parent chain reaches it, without a pane of
  their own) appear as smaller attached cards at the bottom of its card, in
  tree order with a connector and depth indent; each shows its status, name,
  any queue badges and its listening ports, and clicking it peeks at the
  terminal (or focuses its pane).
- **Terminal column, right.** A fixed 300px column with its own scroll. One row
  per live terminal that is not an agent or an attached sub-session: status
  glyph, program icon and the folder name (its pane's cwd, truncated with an
  ellipsis). Below that, any
  listening TCP ports in a fixed two-column grid; each port label truncates with
  an ellipsis, clicking the port focuses its terminal, and the ↗ opens the URL.
  Rows follow space and tab order. At the top of the column, a segmented control
  switches between **Systems `running/total`** and **Terminals `n`**. The choice
  is kept in the shared value `agent-bar.column`, and
  `herdr-app do agent-bar.toggleColumn` flips it. Terminals labelled
  `herdr.system` are left out of Terminals. Systems shows them as one card per
  system, with a state pill, Start/Stop, Restart while running and, for an
  ad-hoc system, Save; each member row carries its own `↻` to restart that step.
  A stopped stored system also gets a red delete button and Rename on the left,
  with Start on the right. All of these run `$HERDR_APP_HOME/bin/hsys`. Drag a
  card by its grip (or anywhere outside its controls) to re-order the column;
  the order is saved in `$HERDR_APP_HOME/systems-order.json`. See
  `systems/RECIPE.md`.

## How it behaves

- Status comes from Herdr's agent state; blocked outranks done, working, idle.
- The bar rescans on a timer and after its own actions. It runs `lsof` and `ps`
  to map listening ports to terminals and to build the parent chain.
- Clicking a card or a terminal row focuses its pane (`pane.focus`), or peeks a
  terminal with no pane (`terminal.peek`). Ports belong to the terminal that
  listens, so they show on that terminal's row or attached sub-session card; a
  terminal started by an agent without a pane is attached under the agent's
  card rather than listed in the column. A sub-session reports raw status words
  (no pane): `error` shows as blocked and `done` as idle.
- **New Claude Session** looks the agent up with `knownAgents()` (icon and
  `run` argv), then starts a labelled core terminal in the active space at the
  focused cwd (`hc run --keep --label herdr.space=… --label herdr.tab=…`), so
  Herdr shows it as a tab and closes it when Claude exits. The agent runs as
  `fish -lic 'exec $argv[2..]' fish <agent>`, and the tab is renamed once Herdr
  has adopted it. `tab.new` is avoided because it wraps the program in a login
  shell that stays open at a prompt. The key binding is
  `"cmd-shift-t": "agent-bar.newClaude"` in keys.json, delivered through
  `nextCommand()`; without one it falls back to `claude` on `PATH`.
- The cleanup pill reads `shared("branch-cleanup")` counts written by the
  `branch-cleanup` mod; it is a summary, not a scanner.
- Server links are matched from the terminal title's URL when present, else
  from the listening port.
- **Swap-vertical** and **collapse** hand off to the `tasks-pane` mod with
  `run("tasks-pane.toggleInvert")` / `run("tasks-pane.toggleCollapse")`, so the
  always-visible pane header owns the layout edit and the keys still work while
  the bar is hidden. The bar reads `layout()` only to pick its icon, tooltip and
  border edge: the border is on top when the bar is the last root child.
- The **Markdown** button records the focused terminal, tab and folder in
  `~/.config/herdr-app/markdown-preview-request.json` and runs
  `markdown-preview.toggle`. That opens the review on this tab, or closes it if
  it is already showing there. Where the layout has no controller block it
  falls back to `mod.open`.
- The **Kaleidoscope** button runs `open --background
  "kaleidoscope://changeset?path=<focused cwd>"`, the same URL as the `kwatch`
  fish alias. It is icon-only and keeps the app icon's colours (`image`, not
  `svg`).
- **Systems order** is a list of names in `systems-order.json`, sorted
  stably: saved names keep their relative order, unknown names (new stored
  systems or new ad-hoc groups) go after them alphabetically, and names that
  are absent right now (a stopped ad-hoc group) keep their slot. Dragging moves
  the card live as the pointer enters another card and writes the merged order
  on release, so adding or deleting an ad-hoc system never reshuffles the
  rest.

## Built from

`gpui-kit`, `gpui-base`, and `herdr` (`agents`, `terminals`, `panes`, `spaces`,
`run`, `theme`, `shared`, `exec`, `focused`, `layout`, `knownAgents`,
`nextCommand`, `appHome`, `readTextFile`, `writeTextFile`, `hc`). Commands:
`pane.focus`, `terminal.peek`, `space.new`, `tab.rename`,
`layout.show`/`layout.hide`/`layout.select`, `app.palette`,
`mod.open` (`branch-cleanup`, `new-task`, `new-menu`, `markdown-preview`,
`first-start`),
`markdown-preview.toggle`, `overlay` via the app.
Files: `systems.json`, `systems-state.json`, `systems-order.json`,
`~/.heavy-queue/state.json`, `markdown-preview-request.json`.
Programs: `hc run`, `lsof -nP -iTCP -sTCP:LISTEN -F pcn`, `ps -axo pid=,ppid=`,
`open <url>`.

## Watch out

- Card heights are computed from the layout constants, not measured, so keep
  `CARD_H`, `LINK_H`, `SUB_CARD_H` and `SUB_PORT_ROW` in step with the card's
  content or a card will clip or gain bottom padding.
- `lsof`/`ps` are local-machine only; remote spaces contribute terminals but no
  port or parent data.
- Repo grouping is a path heuristic (`.worktrees/<repo>/` or `Development/<repo>`);
  a checkout elsewhere groups by its folder name or not at all.
- A terminal whose title has no URL and no listening port shows no port row.
- The column is fixed at 300px; the grid's column count follows the space left
  of it.

## Done when

- `herdr-app check ~/.config/herdr-app/mods/agent-bar` passes.
- With an agent running, a card appears in the left grid with its name and
  space/tab; clicking it focuses that pane.
- A shell appears in the right column with its folder name. Starting a local
  server in it adds a port to its row; the port focuses the terminal and its ↗
  opens the URL.
- Both areas scroll independently.
- ⌘T opens New Task, ⌘⇧T opens a Claude tab in the focused folder, ⌘N opens a
  terminal in the focused folder, the Files button toggles the right-hand panel.
- The swap-vertical button moves the bar to the bottom of the window and back
  (⌘⇧I); the collapse button hides the bar and the terminal fills the window
  (⌘⇧F). The border follows the bar to the new edge.
