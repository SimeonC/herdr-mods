# heavy-queue

A Claude Code plugin that serialises **heavy** commands — tests/Playwright,
builds, lint/format — across every Claude session on the machine, so running
several worktrees at once doesn't thrash the CPU. Installs are not heavy and are
left alone.

Instead of a single global lock it uses a **weighted core budget**: a
machine-wide number of cores (default = CPU count) shared by all sessions. Each
task asks for N cores and runs only while its cores fit the free budget, so a
budget of 4 runs `1+3` or `2+2` at once but never `3+2`.

**Install:**

```sh
/plugin install heavy-queue --marketplace SimeonC/herdr-mods
```

## What it is

Three parts:

- **`bin/hq`** — the queue itself, a self-contained Python 3 CLI. It is the only
  thing that touches the queue state, so it works with or without the plugin
  (the Herdr badge and manual use rely only on it).
- **`hooks/register.ts`** — the plugin's hooks module:
  - `session.start` links `~/.local/bin/hq` → `<plugin>/bin/hq` (idempotent
    `ln -sf`, the only system side effect) so agents can just type `hq`.
    `~/.local/bin` is already where `hc`/`herdr` live.
  - `prompt.compose` appends a `heavy-queue:policy` section — the **pre-warm**:
    it tells every session there is a shared core budget and to run heavy
    commands as `hq -c <cores> -- <cmd>`, how to pick cores, what is explicitly
    NOT heavy (git/gh/search/file commands and installs), and about `hq status`.
  - `tool.call` on `Bash` is the **nudge**: a heavy command that is not already
    going through `hq` and is not bypassed is denied with the exact wrapped
    command to re-run. It also denies wrapping a light command (git/gh/search/
    file ops) in `hq`, so commits don't queue behind test jobs.
- **A Herdr badge** (the `agent-bar` mod in this repo) reads the queue state and
  shows each session's waiting position / running state on its card.

## How `hq` works

- **State** lives under `${HQ_DIR:-$HOME/.heavy-queue}`: `state.json` plus a
  `state.lock`. Each read-modify-write takes an `fcntl.flock` briefly and writes
  atomically (temp file + `os.rename`).
- **Budget** is `${HQ_MAX_CORES:-os.cpu_count()}`. A task that asks for more
  cores than the budget is clamped so it runs alone rather than deadlocking.
- **An entry** is `{ id, pid, terminal (HC_TERMINAL_ID), cores, label, cwd,
  state: waiting|active, seq, enqueued_at, started_at }`.
- **Admission is greedy FIFO and stops at the first waiter that does not fit.**
  Under the lock it prunes dead pids (`os.kill(pid, 0)`), then walks waiters
  oldest-first (by `seq`) subtracting cores from the free budget; a waiter that
  fits is promoted to `active`, and the walk stops at the first that does not —
  no backfill past a blocked head, so a large job never starves behind smaller
  ones, and the budget fills as `1+3` / `2+2`.
- **Lifecycle:** enqueue → poll (~0.3 s) under the lock until admitted → run the
  child with pass-through stdio and exit code → remove its own entry in a
  `finally` / on a signal. If it has to wait, it prints one stderr line with its
  position and the current core usage so a queued command doesn't look stalled.
  A `kill -9` leaves a dead pid that the next poller prunes, freeing its cores.

## CLI

```sh
hq -c N [--label L] -- <cmd...>   # enqueue, wait for N cores, run, pass through exit
hq --skip -- <cmd...>             # run now, bypassing the queue
hq status [--json]                # budget, running holders, waiting positions
```

- `-c` defaults to 1. `--label` is optional (defaults to the command).
- `hq status --json` is what the Herdr badge reads; its `entries` carry
  `terminal`, `state`, `cores` and `seq`, and the waiting **position** is the
  1-based rank within the `waiting` list by `seq`.

## Picking cores

- lint / format ≈ 1
- typecheck / unit tests ≈ 2
- builds ≈ 3
- full Playwright / e2e suites ≈ 4

## Bypass

A command is left alone (not nudged) when it is already going through `hq` (use
`hq --skip -- <cmd>` to run it now without queueing) or when it is prefixed with
`HQ_SKIP=1`. `hq --skip` also bypasses the light-command guard; use
`HQ_SKIP=1 hq -c N -- <cmd>` if a git hook really does run tests/lint.

## Built from

- `bin/hq`: Python 3 standard library only (`json`, `os`, `fcntl`, `signal`,
  `subprocess`, `uuid`). Reads `HQ_DIR`, `HQ_MAX_CORES`, `HC_TERMINAL_ID`.
- `hooks/register.ts`: the `claude-code` hooks API — `session.start`,
  `prompt.compose`, `tool.call` ({ tool: Bash }); `$.process.run`,
  `$.plugin.root`.

## Watch out

- The nudge matches a pattern list in `register.ts` (easy to edit). It is a
  guardrail, not a sandbox: a heavy command it doesn't recognise runs un-queued,
  and `hq --skip` / `HQ_SKIP=1` opt out on purpose.
- `hq` is POSIX-only (`fcntl`). The budget is per-machine; separate machines
  have separate budgets.
- The symlink assumes `~/.local/bin` is on `PATH` (it is for `hc`/`herdr`). If
  it isn't, agents can still call `${plugin.root}/bin/hq` directly.
- Dead-entry pruning happens when some `hq` process polls or `hq status` runs; a
  stale `active` entry from a `kill -9` with no other waiters lingers in
  `state.json` until the next `hq` call.

## Done when

- `claude plugin validate heavy-queue` passes.
- In a session with the plugin loaded: the pre-warm section is in the system
  prompt, `hq` resolves on `PATH`, a bare `pnpm test` is denied with the wrapped
  command, and `hq -c 2 -- pnpm test`, `ls`, and `hq --skip -- pnpm test` pass.
- With `HQ_MAX_CORES=4`: `hq -c 3 -- sleep 5` + `hq -c 2 -- sleep 5` runs one and
  makes the other wait; `1+3` and `2+2` pairs run together; `hq status --json`
  positions are right; a `kill -9` of a holder frees its cores for a waiter.
