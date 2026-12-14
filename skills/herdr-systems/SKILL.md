---
name: herdr-systems
description: Start, inspect and stop a multi-terminal stack (servers, watchers, worker loops) as one hidden Herdr "system" with the `hsys` CLI. Use when asked to boot, spin up, bring up or stand up a stack or local dev environment (often to test whether something works), to run a dev server or several long-running processes for a task, or when asked to list, stop, restart or save a Herdr system.
---

# Herdr systems

A **system** is a named group of hidden Herdr terminals that start and stop
together. They get no tab. The person sees them in the agent bar's **Systems**
tab, where one button stops them all.

Phrases such as "boot a stack", "spin up the stack", "bring up the local
environment" or "start everything so I can test it" mean this skill, even when
the person never says Herdr. The built-in `run` skill launches one app; a stack
is several processes that start and stop together.

When you need long-running processes, such as a server, a watcher or a worker
loop, start them with `hsys run`. Do not use `herdr-app do tab.new` with
`hc send`, which opens a visible tab per process with nothing grouping them.

`hsys` is on PATH in the live setup. In the dev window, use
`$HERDR_APP_HOME/bin/hsys`.

## Start processes (ad hoc)

```sh
hsys run <system> [--step <id>] [--cwd <dir>] -- <cmd...>
```

- Start each process with its own `hsys run`, using the same system name.
  Name the system after the stack, such as `duck-force` or `demo`.
- It prints the terminal address first (`t15j  demo/web: …`). Add `--json` to
  get `{system, step, address}` instead.
- The command runs in a login fish shell (`fish -lic`), so mise tools are on
  PATH. `--cwd` defaults to your current folder.
- `--step` names the step. It defaults to the program name.
- Your session is the parent, so hc notes about the process, such as its exit,
  arrive in your session. The process keeps running after your session ends.
- `--agent` is for starting another agent (`--agent -- claude`). That terminal
  does get a tab.

Then use plain `hc` on the address:

```sh
hc wait <t> --output "listening" --timeout 120   # until it prints this
hc read <t>                                      # its screen and history
```

Don't use sleep to wait. Use `hc wait --output`, or poll the port.

## Inspect, stop, store

```sh
hsys ls                 # every system: state, terminals, ports
hsys ls --json
hsys stop <system>      # interrupt, then kill and remove, newest first
hsys restart <system> [--step <id>]
                        # stop and start the stack, or just one locked-up step
hsys save <system>      # store a live ad-hoc system in systems.json as a chain
hsys start <system>     # run a stored chain in a hidden runner
hsys toggle <system>    # start if stopped, else stop
hsys rename <old> <new> # rename a stopped stored system in systems.json
hsys delete <system>    # remove a stopped stored system from systems.json
```

- Stop what you started when the task is done, unless the person wants it left
  running.
- When one step locks up, `hsys restart <system> --step <id>` stops and re-runs
  only that step; the rest of the stack keeps running. The step's exit note
  comes back to your session.
- `hsys restart <system>` stops the whole stack and starts it again. A stored
  chain runs from the top, including its one-shots. An ad-hoc stack is rebuilt
  from its terminals' commands and stays ad hoc; stopping it still removes it.
- Before you `hsys start` a stored system, check `hsys ls`. If it is already
  running, use it rather than starting a second copy.
- Save writes guessed ready checks, such as `{port}` from a listening port or
  `{exit}` from a one-shot that exited 0. Tell the person what was written so
  they can adjust it.

## Stored chains

`${HERDR_APP_HOME:-~/.config/herdr-app}/systems.json` is keyed by system name:

```json
{ "demo": { "cwd": "~/Development/demo", "steps": [
  { "id": "server", "cmd": "pnpm start", "ready": { "port": 3000, "timeout": 120 } },
  { "id": "seed",   "cmd": "pnpm seed",  "ready": { "exit": true } },
  { "id": "worker", "cmd": "pnpm worker", "after": "seed" }
]}}
```

- A `ready` check is one of `{port}`, `{url}`, `{output: "text"}`,
  `{exit: true}` (must exit 0), or none. Each takes an optional `timeout` in
  seconds.
- A step with no `after` waits for the step before it. `after` names a step id
  or a list of ids, so steps that share a dependency start in parallel.
- `"agent": true` runs an agent in its own tab.
- Edit the file only when the person asks. Keep the existing entries, and leave
  valid JSON.
