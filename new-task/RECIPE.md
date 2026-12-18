# New Task

One dialog (⌘T) to start an agent or a task in the right checkout: search
running sessions, your PRs and unlinked worktrees, or pick a project and start
an agent in a worktree — optionally working a duck-force ticket. It also
registers task chips into `tasks.json`, which is what the `herdr-tasks` skill
edits.

**Install:** copy `mods/new-task/` into `~/.config/herdr-app/mods/` and run
`herdr-app check ~/.config/herdr-app/mods/new-task`. Add `cmd-t` to
`~/.config/herdr-app/keys.json` (`"global": { "cmd-t": "mod.open:new-task" }`)
or use the Agent bar's New Task button. Needs `gh` (authenticated) and `git`;
the + Ticket form needs the `duck-force` CLI (logged in).

## What you see

An 880×720 dialog, top to bottom:

- **Search field**, with a mode row: **Running / PRs / Worktrees / New**. The
  active mode is a filled chip; Tab/Shift-Tab cycle modes while browsing.
- **Results.** Running sessions list live agents and shells. PRs are the
  authored, assigned and local PRs (`gh` searches). Worktrees are linked
  checkouts not already shown as a space, with the repo group above each.
  New is one flat list with one row per repo and no group headers: the core
  checkouts in the main folder
  (`projects.json` `main`, default `~/Development`), plus `projects.json`
  roots. Core checkouts are any folder there with a `.git` directory; they are
  listed without running git, so they show at once and stay listed if a git
  call in the scan fails. Until the scan fills in a core project's base, a
  worktree is made from `origin/HEAD` (else `origin/main`, else `main`).
- **Composer**, revealed when a project is chosen: the agent chip (Claude Code),
  the project's task chips, **Terminal**, **+ Task** and **+ Ticket**, with the
  **Worktree** toggle beside that Run group. The black chip is the active stop;
  Enter runs it or opens the form. A **Terminal** run opens a shell in the
  chosen checkout and its prompt is an optional command to run there. A task
  with `acceptsTask` shows an **Extra instructions (optional)** field instead.
- **Worktree** is a remembered per-project toggle, not a Tab stop: `alt-w`
  toggles it (a plain `w` stays available to the prompt), and clicking it leaves
  the Run row's selected stop where it was. When on, an agent or ticket run
  first creates a worktree from the project's **From** base (the base row
  appears under the Run row). It applies to agent and + Ticket runs; task chips
  and Terminal stay in the main checkout.
- **+ Ticket** replaces the prompt row with a free-form ticket field
  (`DF` or `DF-123`), a **Project** row and a preview of the resolved ticket,
  its status and the branch. The ticket form's project picker takes over the
  main list while it is open.
- **Primary button** names the stop Tab is on (`Open terminal`, `Choose base`,
  `Start ticket`), else the action's own label (`Start in worktree` when the
  toggle is on).

## How it behaves

- Tab and Shift-Tab are bound in the mod's own keymap under the `NewTask` key
  context (a focused text input swallows Tab before the view sees it). Esc
  closes the project or base picker, then the composer (including an open
  + Task or + Ticket form), the manual row, and finally the dialog.
- The Worktree toggle is stored per project in `new-task-settings.json`'s
  `worktreeByProject` map (and `shared("new-task.worktreeByProject")`), so each
  project keeps its own value across the next open and restart. A project with
  no stored value uses the legacy global `worktree` key, else `true`.
- Choosing a PR or worktree with no checkout fetches `pull/<n>/head` and creates
  `~/Development/.worktrees/<repo>/<branch>` (from `settings.json`'s
  `worktrees.directory`). A project worktree is named from the task text, or
  from the ticket's identifier and title.
- **+ Ticket** never claims anything: the spawned Claude session owns the lease,
  and its prompt asks it to use the `duck-force:work-ticket` skill. A ticket
  identifier is read with `duck-force get`; a book/sheet code resolves to its
  first claimable ticket with `duck-force list --book|--sheet <code> --work
  new,needs_work,needs_fix,needs_reply` (skipping leased, blocked and
  person-only tickets). The form resolves as you type; a failed lookup is not
  fatal and the typed text becomes the prompt.
- A ticket's `repository` picks the project. When it has none, the project the
  composer was opened from is used. The **Project** row only appears when the
  ticket points at a different checkout; it opens a picker listing the same
  checkouts as the New mode, filtered.
- Tasks come from `tasks.json`, keyed by project name; `"*"` holds global tasks.
  A task is `{ "name", "command", "requiresPR"?, "acceptsTask"? }`.
- **+ Task** replaces the prompt row with one command field; Enter or **Add &
  run** saves the task to `tasks.json` and runs it, so the chip is available
  next time. The name is the command truncated to fit a chip.
- Agents and tasks run as labelled core terminals
  (`hc run --keep --label herdr.space=… --label herdr.tab=…`), so Herdr shows
  them as tabs and closes a tab when its program exits. Agents run as
  `fish -lic 'exec $argv[2..]' fish <agent> <task>`; tasks as `fish -lc <command>`.
- `bases.json` overrides a worktree's base branch by GitHub repo, project
  folder or path; a bare name resolves to the remote-tracking branch, else the
  local branch.
- The last good scan is written to `new-task-cache.json` (and
  `shared("new-task.cache")`). The dialog opens from it and only rescans when
  the cache is missing or older than six minutes (the background copy scans
  every five), so opening it does not start a scan or move rows. A refresh
  merges into that snapshot: a repo whose git or `gh` call fails keeps its last
  good project, worktrees and PR branch instead of turning into "not checked
  out". Projects are scanned six at a time and the identity calls retry once.
- Selections are tracked by stable key, not index; the `*At` fields are
  resolved from the key each render. The list uses row keys (`session:`, `pr:`,
  `wt:`, `pj:`, `manual`), the base picker uses the branch name and the ticket
  project picker uses the project path. A rescan that adds, drops or reorders
  rows keeps the same row selected and does not undo arrow-key movement made
  while it ran. Moving the selection pins its key; changing the filter, mode or
  scope resets to the first row.

## Built from

`gpui-kit`, `gpui-base`, `herdr` (`spaces`, `agents`, `panes`, `run`, `theme`,
`props`, `closeOverlay`, `exec`, `hc`, `home`, `appHome`, `readTextFile`,
`writeTextFile`, `knownAgents`, `shared`, `setShared`). Programs: `gh` (PR
search, `pr view`), `git` (worktree/branch), `hc` (run), `duck-force` (ticket
lookup). Files read: `tasks.json`, `projects.json`, `bases.json`,
`settings.json`, `new-task-cache.json`, `new-task-settings.json`.

## Watch out

- Everything is fish-flavoured: tasks run through `fish -lc`, and one argument
  is quoted for fish (`'…'` with `'\''` escaping).
- `gh` must be installed and authenticated for the PRs tab; without it that
  mode is empty.
- `duck-force` must be installed and logged in for + Ticket. Without it the
  form still starts the agent with the typed text; it just cannot name the
  branch after the ticket.
- Most tickets have no `repository` yet, so the project picker is the normal
  path. A ticket's repository wins over the composer's project.
- The mod never claims a ticket. The `duck-force:work-ticket` skill in the
  spawned session claims it, so the lease belongs to that session and is
  renewed by its hooks.
- The dialog reads `tasks.json` when it opens. An edit made outside the dialog
  appears on the next open (the `tasks` layout keeps a zero-size cache copy of
  this mod alive for the background data, so a reload of the mod itself is not
  needed).
- A task name longer than 30 characters is truncated with `…` in the chip.
- The hidden cache block in the `tasks` layout is what keeps the background
  refresh alive between opens. Without it the dialog still opens from
  `new-task-cache.json`, but the data ages until the dialog's own refresh runs.
- A partial scan never replaces the cache: `mergeProjects` restores a checkout
  whose identity call failed, and `scanWorktrees`/`localPrs` keep the previous
  rows for a repo that did not answer. This is what stops a transient `git`
  failure from showing every PR as "No checkout".

## Done when

- `herdr-app check ~/.config/herdr-app/mods/new-task` passes.
- ⌘T opens the dialog, typing filters Running, and Tab cycles Running/PRs/Worktrees/New.
- New lists one row per repo; choosing it reveals the composer.
- Enter on Claude with Worktree on creates a worktree from the chosen base and
  starts the agent there; with it off it starts in the main checkout.
- + Ticket with `DF-123` shows the ticket title and a ticket-named branch, and
  Start ticket opens the agent in that worktree with the work-ticket prompt.
- + Ticket with `DF` shows the next claimable DF ticket.
- The project picker changes the checkout a ticket starts in.
- + Task adds a chip, and the same task is present in `tasks.json` under the
  project's group.
