# Systems

A **system** is a named group of hidden terminals that one Start/Stop controls,
such as a server, a one-shot update, a worker loop and an extension build that
always run together. The terminals get no tab. They show only under the agent
bar's **Systems** tab, grouped by system.

A system is either:

- **stored**: a chain of steps in `systems.json`, started by `hsys start`; or
- **ad hoc**: built live by an agent with `hsys run <system> -- <cmd>`, which
  **Save** (`hsys save`) turns into a stored chain.

## What you see

The agent bar's right column has two tabs above its scroll area:

- **Systems `running/total`**: one card per system, both stored and ad hoc. Each
  card has its name, a state pill and Start/Stop, plus Restart while it is
  running. An ad-hoc system also gets a Save button. Below that are the system's
  terminals, one row each with the step id, status and ports, and a row of
  `↻ <step>` chips that re-run just that step. Clicking a terminal row peeks it.
  While a chain is starting, or after it fails, the runner's row is shown too.
  Cards are dragged by their grip to re-order the column; the order is kept in
  `$HERDR_APP_HOME/systems-order.json` by name, so ad-hoc systems coming and
  going do not reshuffle the others (new names go last, absent ones keep their
  slot).
- **Terminals `n`**: every other non-agent terminal, as before. System terminals
  are left out.

The state pill reads `stopped`, `starting 2/4 · server :9042`, `running`,
`stopping…` or `failed: update: exited 1`. The selected tab is kept in the
shared value `agent-bar.column`. `herdr-app do agent-bar.toggleColumn` switches
it.

## How it behaves

`hsys` (`bin/hsys`, a dependency-free Node script) does all the work. The bar
only reads files and runs `hsys`.

- **Membership is labels on hc terminals**:
  - `herdr.system=<name>`: the system the terminal belongs to.
  - `herdr.system.step=<id>`: its step id.
  - `herdr.system.cmd` and `herdr.system.cwd`: the command and folder, so that
    Save can rebuild the chain.
  - `herdr.system.role=runner`: the chain runner.
  - `herdr.system.agent=1`: an agent step.
- **`hsys start <name>`** starts `hsys _chain <name>` in a hidden runner
  terminal (`--rm`), then returns. The chain keeps going when a mod or the
  window reloads.
- **The runner** starts each step with
  `hc run --bg --no-parent --outlive-parent --cwd … -- fish -lic '<cmd>'`, so
  mise and PATH load. It then waits for the step's `ready` check:
  - `{ "port": 9042 }`: polls `lsof` for a listener.
  - `{ "url": "…" }`: polls with `curl` until it gets any HTTP response.
  - `{ "output": "text" }`: waits until the screen contains the text.
  - `{ "exit": true }`: waits for the step to exit. Anything but exit 0 fails
    the chain.
  - No `ready`: the step counts as ready as soon as it starts.

  Each check has a `timeout` in seconds: 600 for `exit`, 120 for the others.
  A step that exits while being checked fails the chain.
- **Order**: a step with no `after` waits for the step before it. `"after":
  "<id>"` (or a list) waits for those steps instead, so steps that share a
  dependency start in parallel. `"after": []` starts at once.
- **Failure**: the runner records `failed`, keeps the steps that already started,
  and stays alive so its log can be read. Stop clears everything.
- **Progress** is written to `$HERDR_APP_HOME/systems-state.json` under a lock
  directory. The bar reads it on its 4 s scan.
- **`hsys stop <name>`** stops the runner first, then the steps in reverse start
  order. For each step it sends `hc interrupt` and waits up to 10 s for an
  effect, then `hc kill` if the step is still live, then `hc rm`. Agent steps
  skip the interrupt.
- **`hsys restart <name> [--step <id>]`** stops and starts a system again.
  - Whole system: a stored chain is stopped and run from the top, including its
    one-shots. An ad-hoc system is captured from its terminals' labels, stopped,
    then started again with the same commands; stopping it without restart still
    removes it, since ad-hoc systems live only in their terminals.
  - `--step`: only that step is stopped and re-run in place, so its dependencies
    and later steps are untouched. A stored step's ready check is awaited, and
    its failure is the command's failure. A step that failed the chain clears
    the failure when it comes back.
  - Restarting a stopped stored system starts it. Restarting a stopped step
    starts just that step.
  - A restarted terminal's parent is the calling terminal when an agent runs it
    (so its exit note comes back there), else the terminal's original parent.
- **`hsys run <system> [--step id] [--cwd dir] [--agent] -- <cmd…>`** starts one
  labelled terminal. Its parent is the calling terminal
  (`HC_TERMINAL_ID`), and it is started with `--outlive-parent`, so the agent
  keeps its tab and gets hc's notes when the step exits. The step id defaults to
  the program name (`python3`, `python3-2`, …).
- **`hsys save <name>`** writes the system's terminals to `systems.json` as a
  chain, in start order: live ones, plus one-shots that exited 0. The ready checks
  are guessed: `{port}` from a port the terminal listens on, `{exit}` for a
  finished one-shot, else none. It prints what it wrote so you can edit it.
- **`hsys rename <old> <new>`** and **`hsys delete <name>`** edit `systems.json`
  for a stored system. Both refuse while the system still has terminals, since
  those carry the old name in their labels. Rename keeps the system's place in
  the file; delete also clears its `systems-state.json` entry.
- **Agent steps** (`"agent": true` or `--agent`) get `herdr.space` and
  `herdr.tab` labels, so Herdr shows them as a tab named `<system> · <step>`.
  The space is the caller's, else the window's active space. The command runs
  as `fish -lic 'exec <cmd>'`.

## systems.json

```json
{ "duck-force": { "steps": [
  { "id": "server",    "cwd": "~/Development/duck-force", "cmd": "pnpm start", "ready": { "url": "http://localhost:9042", "timeout": 180 } },
  { "id": "update",    "cwd": "~/Development/duck-force", "cmd": "duck-force update", "ready": { "exit": true } },
  { "id": "quantizer", "cwd": "~/Development/duck-force", "cmd": "pnpm quantizer:loop", "after": "update" },
  { "id": "summary",   "cwd": "~/Development/duck-force-summary-extension", "cmd": "pnpm start", "after": "update" }
]}}
```

A system-level `"cwd"` is the default for its steps. Without either, a step runs
in `~`.

## Built from

- `bin/hsys`: Node 24 standard library. It runs `hc` (`run`, `ls`, `get`,
  `wait`, `read`, `interrupt`, `kill`, `rm`), `lsof`, `ps`, `curl` and
  `herdr-app` (`ls`, `do tab.rename`). It reads `HERDR_APP_HOME` and
  `HC_TERMINAL_ID`.
- The `agent-bar` mod reads `systems.json`, `systems-state.json` and
  `systems-order.json`, and runs
  `env HERDR_APP_HOME=<appHome> <appHome>/bin/hsys …`.
- `install.sh` copies `bin/hsys` to `$HERDR_APP_HOME/bin/`. For the live home
  only, it also links `~/.local/bin/hsys`.

## Watch out

- `hc ls --json` has no labels, so `hsys ls` runs one `hc get` per terminal, in
  parallel.
- `{output}` reads the screen and history, so text that has scrolled out of
  `hc read` can be missed. Prefer `port` or `url` for servers.
- The dev window (`./dev.sh`) shares herdr-core with the main window. Systems
  started there are real processes, and the main window's bar lists them too as
  ad hoc, because its own `systems.json` does not have them.
- Stopping an agent-launched system types one hc exit note per terminal into
  that agent's session.

## Done when

- `hsys start <name>` opens no tabs. The Systems tab shows the runner
  progressing, then `running` with the ports on the rows.
- `hsys stop <name>` leaves no terminal in `hc ls --all --label herdr.system=<name>`
  and frees the ports.
- `hsys run demo -- python3 -m http.server 8765` from an agent groups the
  terminal under `demo · ad hoc`. Save writes a chain, and Stop then Start
  recreate it.
- `hsys restart demo` replaces every ad-hoc terminal with a fresh one, and
  `hsys restart <name> --step <id>` replaces only that step's terminal.
- `hsys run x --agent -- <agent>` gets a visible tab.
