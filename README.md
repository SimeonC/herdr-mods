# herdr-mods

My mods and layout for the [Herdr](https://herdr.dev) desktop app.

![Herdr with the agent bar and the tasks layout](preview.png)

Each folder is laid out like `~/.config/herdr-app` and has a `RECIPE.md` (what it
is, how it behaves, what it assumes):

```
agent-bar/          mods/agent-bar/      the agent grid and terminal column at the top
new-task/           mods/new-task/       the ⌘T New Task dialog
  keys.json                               cmd-t
branch-cleanup/     mods/branch-cleanup/ merged/closed/stale branch cleanup
  keys.json                               cmd-shift-b
first-start/        mods/first-start/    the first-launch-after-boot recap
markdown-preview/   mods/markdown-preview/ rendered review of changed Markdown
systems/            bin/hsys             hidden, start/stop-able terminal stacks
tasks/              layouts/tasks.json   main without the sidebar, with the bar
  mods/tasks-pane/                        the pane header, with the bar toggle
  keys.json                               cmd-shift-i, cmd-shift-f
skills/herdr-tasks/                       a Claude skill for editing tasks.json
skills/markdown-preview/                  a Claude skill that opens the preview
skills/herdr-systems/                     a Claude skill for running stacks with hsys
```

One of these is a **Claude Code plugin**, not a Herdr mod, installed separately
(see below):

```
heavy-queue/        a Claude plugin that serialises heavy commands (tests,
                    builds, lint) across sessions through a shared core budget
```

## Install

```sh
./install.sh
```

It copies every item into `~/.config/herdr-app` (mods, the `tasks` layout,
`bin/hsys`, which it also links into `~/.local/bin`),
merges the `keys.json` bindings into yours without replacing any you already
have, and copies `skills/herdr-tasks/` to `~/.claude/skills/`. Anything it
replaces is backed up under `~/.config/herdr-app/backups/`.

Then check the mods and switch layout:

```sh
for m in agent-bar tasks-pane new-task branch-cleanup markdown-preview first-start; do
  herdr-app check ~/.config/herdr-app/mods/$m
done
herdr-app do layout.switch --name tasks
```

Herdr hot-reloads mod files, so no restart is needed.

The `tasks` layout has two live layout toggles:

- **⌘⇧I** moves the Agent bar to the bottom and the terminal to the top, or
  back. The swap-vertical button in the Agent bar header does the same.
- **⌘⇧F** collapses the Agent bar so only the terminal is left, or brings it
  back. The collapse button in the Agent bar header and the expand button in
  the terminal's pane header do the same.

Both are handled by the `tasks-pane` mod, so they keep working while the bar is
hidden. The order is saved back to `layouts/tasks.json`.

## Dev window

Working on mods in the live window means every save is live. `dev.sh` runs a
second, isolated Herdr window instead:

```sh
./dev.sh          # install this repo into the dev home and launch it
./dev.sh --shot   # also save a screenshot
```

It uses `HERDR_APP_HOME=~/Development/.herdr-dev` (override with
`HERDR_DEV_HOME`), seeded from the live config on first run. The dev window
shares `herdr-core` with the main one, so both see the same terminals and
spaces, but layouts, keys, mods and settings are separate. It is tinted warm
with an amber accent and titled **Tasks (dev)** so it is obvious which is
which. Nothing in `dev.sh` writes to `~/.config/herdr-app`.

## Editing

The live config (`~/.config/herdr-app`) is where Herdr writes and where you try
changes. When you are happy with one:

```sh
./sync.sh
```

It copies each mod and the layout from the live config back into this repo, per
`items.conf`. `keys.json` files and the skill are hand-written here and are not
synced.

## Heavy-command queue

`heavy-queue/` is a **Claude Code plugin** (not a Herdr mod, so `install.sh`
does not touch it). Running several Claude sessions/worktrees at once thrashes
the machine when more than one fires a heavy command (tests, builds, lint) at
the same time. The plugin serialises them through a shared, machine-wide
**CPU-core budget** (default = CPU count): each task asks for N cores and runs
only while its cores fit, so a budget of 4 runs `1+3` or `2+2` at once.

Install it from this repo's marketplace, at the prompt of a terminal session:

```sh
/plugin install heavy-queue --marketplace SimeonC/herdr-mods
```

It puts an `hq` CLI on `PATH`, pre-warms every session to run heavy commands as
`hq -c <cores> -- <cmd>`, and nudges (denies) an un-queued heavy command with
the exact wrapped form to re-run. Inspect the queue with `hq status`. See
`heavy-queue/RECIPE.md` for the full mechanism, core weights, and bypasses
(`hq --skip`, `HQ_SKIP=1`).

The **agent bar** reads the queue state (`~/.heavy-queue/state.json`) and shows
each in-queue session's state on its card: a filled circle with every waiting
position, and the normal spinner while it holds cores. A card with several
queued commands therefore shows all their places, so a lone `#4` elsewhere reads
as part of one queue. Off-queue cards keep their normal status glyph. This ships
with the `agent-bar` mod, so a plain `./install.sh` is all it needs.

## Systems

A system is a named group of hidden terminals, such as a server, a one-shot
update and a worker loop, that one Start/Stop controls. The terminals get no
tab. They show only under the agent bar's **Systems** tab, which sits beside
**Terminals** at the top of the right column. A running system has a **Restart**
button, and each step row has a restart icon that re-runs only that step, for
when one process locks up. A stopped stored system has **delete** and
**Rename** buttons on the left, and **Start** on the right.

- **Stored**: a chain of steps in `~/.config/herdr-app/systems.json`. Each step
  has a `cmd`, a `cwd` and a ready check (`port`, `url`, `output` or `exit`).
  Steps can depend on each other with `after`.
- **Ad hoc**: an agent runs `hsys run <system> -- <cmd>` for each process. The
  card's **Save** button writes the group to `systems.json` as a chain.

`install.sh` puts `hsys` in `~/.config/herdr-app/bin/` and links it from
`~/.local/bin`. The dev window gets its own copy in `.herdr-dev/bin/` and its
own `systems.json`.

```sh
hsys ls                    # systems, state, terminals and ports
hsys start duck-force      # run a stored chain in a hidden runner
hsys stop duck-force       # interrupt, kill and remove, newest first
hsys restart duck-force    # stop and start the whole stack again
hsys restart duck-force --step server   # re-run one locked-up step only
hsys run demo -- python3 -m http.server 8765
hsys save demo
```

The `herdr-systems` skill tells agents to use `hsys run` instead of opening a
tab per process. See `systems/RECIPE.md` for the chain format and how it works.

## Task chips

The New Task dialog's chips are plain JSON in
`~/.config/herdr-app/tasks.json`, keyed by project (folder name) with `"*"` for
global tasks. The `herdr-tasks` skill (installed with `install.sh`) tells an
agent the format and the safe way to add one; you can also add tasks from the
dialog's **+ Task** form.

## First-start recap

`first-start` opens a **Welcome back** dialog the first time Herdr starts after
the computer boots. It shows one session view chosen by today's **Workday** /
**Day off** setting — the last weekday before today, or the latest
weekend/holiday run — plus the checkouts, open PRs, duck-force tickets and live
agents behind them. Session cards show the model used. Clicking a session row
focuses it if live, otherwise resumes it with `claude --resume` in the space
holding its folder. Automated skill runs and preview sessions are hidden behind
a **Sub-chats** toggle, and the large **Workday** / **Day off** cards set
today's classification and switch the view.

The auto-open is a zero-size `first-start-cache` block in the `tasks` layout; a
layout without it still opens the dialog from ⌘⇧R, the command palette, or
`herdr-app do mod.open --name first-start`. The Agent bar has one
**Workday / Day off** button that swaps its label and icon with today's setting
and opens the recap; the dialog's **Workday** / **Day off** cards write the
override (the button needs that block to reflect the setting). Holidays are
Japan's public holidays plus `extraHolidays`/`workdays` in
`~/.config/herdr-app/first-start.json`; **Edit dates…** opens the file. Claude
Code hooks keep the session index and cache current as sessions run, so the
dialog opens from the cache without scanning. See `first-start/RECIPE.md` for
the grouping rules, the hook setup, the data sources and the cache/state files.

## Markdown review

`markdown-preview` is a floating Herdr window over the session. It lists the
Git-changed Markdown files in the checkout, renders the selected file, and lets
you select text to add line-anchored comments across several files. **Send
review** pastes the grouped comments into the Claude terminal that opened it
and presses Enter.

Ask Claude to "show the markdown preview" (the `markdown-preview` skill writes
the request and opens it), click the agent bar's **Markdown** button, or run it
directly:

```sh
herdr-app do markdown-preview.open
```

The window is pinned to the Herdr tab that invoked it: switching to a tab with
no preview closes it, and switching back reopens it. The zero-height controller
that does this is in the `tasks` layout; `mod.open --name markdown-preview`
still opens the window from any layout, but without the reopen-on-return
controller.

## Notes

- The `tasks` layout is based on Herdr's `main` 0.1.18 but is not a clone
  (`cloned_from` is absent). Herdr only accepts structural `layout.set` edits
  on a personal layout, and the ⌘⇧I toggle reorders the root's children at run
  time; a clone would ignore it. It does not receive later changes to `main`.
- `install.sh` overwrites mods it installs. Run `./sync.sh` first if you changed
  them in the live config and want to keep it.
- Mods can run programs (`git`, `gh`, `lsof`, `ps`, `hc`, `open`) — see each
  `RECIPE.md` under **Built from**.

MIT licensed.
