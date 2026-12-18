# First-start recap

A **Welcome back** dialog on the first Herdr launch after the computer boots.
It groups the most recent weekday's Claude Code sessions and the most recent
weekend/holiday run, then shows the checkouts, open PRs, duck-force tickets and
live agents behind them. **Continue** focuses a session that is still running,
otherwise resumes it with `claude --resume` in a new tab at its original
folder.

**Install:** copy `mods/first-start/` into `~/.config/herdr-app/mods/`, add a
zero-size `first-start-cache` block to the active layout (the `tasks` layout
has one), merge `keys.json` (`cmd-shift-r` → `mod.open:first-start`) and
`hooks.json` into `~/.claude/settings.json` (`install.sh` does both; the hook
is only registered for the live app home), and run
`herdr-app check ~/.config/herdr-app/mods/first-start`. The block is what makes
it open on boot and lets the Agent bar's **Workday / Day off** button reflect
today's setting; the dialog also opens from ⌘⇧R, the command palette, or
`herdr-app do mod.open --name first-start`.

## What you see

A 1040×780 dialog, top to bottom:

- **Header**: "Welcome back", the selected view's date, any holiday and when
  the scan ran, rescan and close.
- **Today row**: a full-width row with today's date and two extra-large card
  buttons, **Workday** and **Day off** (briefcase and moon icons). The active
  classification is filled; clicking either writes today's override and
  switches the whole session view.
- **Search row**: a filter over sessions, checkouts, PRs and tickets, a
  **Sub-chats N** toggle, plus counts for sessions, checkouts, dirty checkouts,
  PRs and tickets.
- **Session view**: one list, chosen by today's setting. **Workday** shows the
  latest working day *before today*; **Day off** shows the contiguous
  non-working run around the latest non-working day (for example Sat 12 –
  Sun 13 Dec, or a Saturday-to-Monday run when Monday is a public holiday).
  The whole row is the action: click it to focus a live session or resume a
  stopped one. A **live** badge starts the title line; then the AI title,
  branch, model badge, project, last prompt, prompt count and last activity.
  The folder icon on the right opens the folder without resuming.
- **Where things stand**, two columns:
  - **Checkouts**: one row per worktree that had a session — repo, branch,
    dirty-file count, ahead/behind and last commit.
  - **Running now**: live agents and non-shell terminals, with status and
    place; clicking focuses the pane and closes the recap.
  - **Tickets**: duck-force tickets assigned to this agent or user, in
    progress, or needing attention, marked **mine** / **needs you**.
  - **Open PRs**: authored and assigned open PRs. Clicking opens the PR.
- **Footer**: scan age, lookback, an **Edit dates…** link and Esc.

Automated sub-chats are hidden by default. When shown they carry an **auto**
badge, and anything touching quantizer work carries a **quantizer** badge.

## How it behaves

- **Boot detection.** The background copy runs `sysctl -n kern.bootsessionuuid`
  on macOS, else reads `/proc/sys/kernel/random/boot_id` on Linux, else falls
  back to `kern.boottime`. It compares that with `first-start-state.json` and
  writes the new boot id with `writeTextFile`'s expected-content check, so two
  windows on one boot cannot both open it. A new boot id opens the dialog once;
  restarting Herdr or switching layouts on the same boot does not.
- **Groups** are the most recent of each, not a fixed window. Sessions are
  assigned to a day by their last activity in local time. The weekday group is
  the latest working day *before today* with a session, so on Monday it is
  Friday, not the work already done today. The weekend group is the contiguous
  non-working run around the latest non-working day with a session; the run can
  span Saturday, Sunday and public holidays. A session that started Friday and
  ran into Saturday counts as Saturday. The dialog shows **one** group at a
  time: **Workday** selects the weekday group, **Day off** the weekend group.
  Groups are built twice: `groups` from main-work sessions only and `groupsAll`
  including automated sub-chats; the dialog uses the first unless
  **Sub-chats** is on.
- **Holidays** are Japan's public holidays: fixed dates, Happy-Monday holidays,
  the equinox approximation, substitute holidays for Sunday holidays,
  citizens' holidays between two holidays, and the 2020/2021 Olympic moves.
  Saturday and Sunday are non-working. The **Workday** and **Day off** buttons
  write today's override to `~/.config/herdr-app/first-start.json`
  (`workdays` / `extraHolidays`), and **Edit dates…** opens that file for
  future dates:
  ```json
  {
    "lookbackDays": 60,
    "maxSessions": 80,
    "extraHolidays": ["2026-12-25"],
    "workdays": ["2026-12-27"]
  }
  ```
  `extraHolidays` makes a weekday non-working; `workdays` makes a weekend or
  holiday working and splits a non-working run there.
- **Agent bar button.** The Agent bar has one **Workday / Day off** button. It
  swaps its label and icon with `shared("first-start.todayKind")` (Day off
  green, Workday neutral) and opens this dialog; the dialog's **Workday** /
  **Day off** cards do the saving. The background copy publishes the shared
  value from the cache on start and after every scan.
- **Sessions** come from `~/.claude/projects/*/*.jsonl`. Only files modified
  inside the lookback are read, and each is read head-and-tail rather than
  whole. The AI title, first real prompt, last real prompt, cwd, branch, last
  timestamp and the model of the last assistant message are kept; slash-command
  and caveat messages are skipped. `history.jsonl` supplies the exact prompt
  count and a prompt the transcript chunk missed. A model id is shortened for
  the badge (`claude-opus-4-5-20251101` → **Opus 4.5**).
- **Automated sub-chats** are hidden by default. A session is marked automated
  when it has no real prompts (a preview, a clear or an abandoned start) or is
  a one-prompt skill run whose first prompt is `Use the …:… skill …`,
  `Base directory for this skill:` or contains `SKILL.md`. Its tags are
  `empty`, `skill` and `quantizer` where they apply. The **Sub-chats N** toggle
  is kept in `shared("first-start.showAutomated")`.
- **Continue** looks for a live agent in the same cwd (best effort, title
  match preferred) and focuses its pane. Otherwise it asks Herdr for a tab
  running `<agent> --resume <id>` in the space made for that checkout
  (`spaceFor` matches the space's own folder, not any tab's cwd, so a workspace
  space holding tabs from many checkouts is not reused), or for a new space
  named after the folder (`space.new` with
  `name`, `folder`, `tab` and `argv`; `tab.new` in an existing space). Herdr
  owns the name and folder from creation, so a continued task cannot inherit
  the app's folder as its space name. Then the recap closes. `<agent>` comes
  from `knownAgents()`, else `claude`.
- **Look around.** Git state is read per unique session worktree (`git status
  --porcelain`, branch, upstream ahead/behind, last commit). PRs are
  `gh search prs --author @me` and `--assignee @me`. Tickets are
  `duck-force list` for `--agent me`, `--user me`, `--status IN_PROGRESS` and
  `--work needs_fix,needs_reply`, merged and marked. Running work is read live
  from `panes()`/`agents()` in the dialog itself.
- **Hooks and cache.** Claude Code hooks (`hooks.json`: SessionStart,
  UserPromptSubmit, Stop, SessionEnd, SubagentStop) run `recap.py --hook`.
  Each event scans just that transcript, stores it in the session index
  `first-start/sessions.json`, and rebuilds the cache `first-start/cache.json`
  (sessions, groups, today's classification; local work is kept) — so the
  cache is current as sessions run and startup needs no transcript scan.
  `recap.py --roll` rebuilds today's groups and session list from the index
  and cached work in milliseconds; `recap.py` (full scan) reads only
  transcripts whose mtime/size changed since the index entry, then refreshes
  git checkouts, PRs and tickets and writes the cache under a lock. The
  background copy rolls on start and every minute, and runs a full scan when
  the cached local work is older than five minutes. The dialog rolls, renders
  the cache at once, and watches `first-start/` so hook and scan updates land
  without polling or reordering the session list; it only waits for a full
  scan when there is no cache at all. A failed source is listed in the dialog;
  the rest still renders.
- **Ordering.** Session cards, checkouts, PRs and tickets are newest-updated
  first (last transcript activity / `updatedAt`), never creation order.

## Built from

`gpui-kit`, `gpui-base`, `herdr` (`spaces`, `agents`, `panes`, `exec`, `hc`,
`knownAgents`, `openOverlay`, `closeOverlay`, `readTextFile`, `writeTextFile`,
`watchFolder`, `appHome`, `theme`, `run`, `notify`, `props`, `checking`,
`shared`, `setShared`). Programs: `python3`, `sysctl`, `git`, `gh`,
`duck-force`, `open`/`xdg-open`, `fish`. Files: `~/.claude/projects/*/*.jsonl`,
`~/.claude/history.jsonl`, `~/.claude/settings.json` (hook registration),
`first-start.json`, `first-start-state.json`, `first-start/cache.json`,
`first-start/sessions.json`, `first-start/lock`.

## Watch out

- The auto-open needs the zero-size block in the **active** layout. The `tasks`
  layout has it; other layouts get ⌘⇧R and the palette entry only. The Agent
  bar's day button also needs this copy to publish
  `shared("first-start.todayKind")`; without it, it shows Workday.
- The block is zero-size and sits at the end of the root children. The `tasks`
  invert toggle moves zero-size blocks to the far end, so it stays out of the
  divider.
- The state and cache are per Herdr app home, so the dev window has its own and
  will show once per boot there too.
- `readTextFile` caps at 1 MiB; the cache is kept below 900 KiB. Transcripts are
  never read whole, so a huge session's first prompt can be missed if it sits
  beyond the head chunk; its AI title is normally enough.
- Prompt counts prefer `history.jsonl`; a session with no history entries keeps
  the sampled count from the head and tail.
- The hooks only run when `install.sh` merged `hooks.json` into the live
  `~/.claude/settings.json` (dev homes skip it; the hook command points at the
  live mod path). Without hooks the cache still updates on the background
  full scan, which now reads only changed transcripts. The legacy
  `first-start-cache.json` is read once and seeded into the index by `--roll`.
- The hook must stay silent and fast: `--hook` swallows every error, prints
  nothing (hook stdout is injected into the session) and takes ~0.2s. It
  writes the index and cache under `first-start/lock`; the full scan merges
  under the same lock so a hook update during a scan is not lost.
- Automated detection is a heuristic. A one-prompt session whose first prompt
  looks like a skill run is hidden until **Sub-chats** is on; a real session
  that happens to start that way can be toggled back.
- `gh` and `duck-force` are optional. Missing auth or a down duck-force server
  appears as an error row, not a failed dialog.
- Continue assumes a Claude agent that accepts `--resume`. The agent argv
  comes from `knownAgents()`; a different agent may need its own resume flag.
- Continue reuses the space already holding the session's folder; when none
  exists it creates a space named after the folder. A session resumed before
  this fix can still sit in the old active space.
- Live-session matching is by cwd, then title. Two sessions in one checkout can
  both show **Focus**; the most recently changed agent wins.
- Public holidays are computed. A one-off or newly announced holiday that the
  algorithm misses belongs in `extraHolidays`.
- The dialog is a fixed 1040×780. It does not resize with the window.

## Done when

- `herdr-app check ~/.config/herdr-app/mods/first-start` passes.
- On a new boot (or after deleting `first-start-state.json`) the dialog opens
  once; closing it and switching layouts or restarting Herdr on the same boot
  does not reopen it.
- ⌘⇧R and the command palette open the dialog; the Agent bar's single
  **Workday / Day off** button swaps display and opens it, and the dialog's
  cards set today's classification and switch the whole session view.
- Clicking a session row focuses a live session, or resumes a stopped one in
  the space holding its folder (or a new space named after it).
- The **Today** row's **Workday** and **Day off** cards set today's
  classification and switch the whole session view; **Edit dates…** opens
  `first-start.json` for future overrides.
- The **Sub-chats N** toggle reveals automated skill runs and preview sessions,
  with **auto** / **quantizer** badges; the default view counts only main work.
- Session cards show the model used (e.g. **Opus 4.5**).
- The checkouts, PRs, tickets and running rows show current data; a failed
  source appears as an error row.
