// heavy-queue: run heavy commands (tests, builds, lint) through a shared
// machine-wide CPU-core budget, so parallel Claude sessions don't all fire a
// heavy command at once and thrash the machine. The agent drives it on purpose
// (pre-warm, below); a tool.call nudge catches the ones it forgets.
//
// The queue itself is `bin/hq` (a self-contained Python CLI). This module only:
//   - session.start: link ~/.local/bin/hq -> <plugin>/bin/hq so `hq` is on PATH,
//   - prompt.compose: add the policy section that pre-warms the agent,
//   - tool.call(Bash): deny an un-queued heavy command and name the wrapped form.

import type { Register } from 'claude-code'

// Heavy command patterns and the cores each kind is worth. First match wins, so
// the list runs specific (Playwright, typecheck) before general (test/build).
// Suggested cores: lint/format ~1, typecheck/tests ~2, builds ~3, e2e ~4.
// Installs (install/add/ci/i) are deliberately NOT here — they are not heavy.
const HEAVY: ReadonlyArray<{ re: RegExp; cores: number }> = [
  // Playwright only when running the test runner: `playwright-cli network` and
  // friends are a lightweight browser CLI, not a suite.
  { re: /\bplaywright\s+test\b|\bpw\b\s+test\b|\bcypress\b|\be2e\b/, cores: 4 },
  { re: /\btsc\b[^\n]*--noemit|\btype-?check\b/i, cores: 2 },
  { re: /\b(?:pnpm|npm|yarn|bun)\s+(?:run\s+)?(?:build|compile)\b|\b(?:vite|next|nest|turbo(?:\s+run)?|nx|webpack|rollup|esbuild|tsup)\s+build\b|\btsc\b|\bcargo\s+build\b|\bgo\s+build\b/, cores: 3 },
  { re: /\b(?:pnpm|npm|yarn|bun)\s+(?:run\s+)?test\b|\btest:[\w-]+|\bvitest\b|\bjest\b|\bmocha\b|\bpytest\b|\bgo\s+test\b|\bcargo\s+test\b|\brspec\b|\bphpunit\b/, cores: 2 },
  { re: /\boxlint\b|\beslint\b|\bstylelint\b|\boxfmt\b|\bprettier\b|\bbiome\b|\bruff\b|\brubocop\b|\b(?:pnpm|npm|yarn|bun)\s+(?:run\s+)?(?:lint|format|fmt)\b/, cores: 1 },
]

// Bypass: already going through hq (`hq --skip -- …` included), or HQ_SKIP=1.
const VIA_HQ = /(?:^|[\s;&|(])hq\s+/
const SKIP_ENV = /\bHQ_SKIP=1\b/

// Light commands that must NOT be wrapped in hq: git plumbing, GitHub CLI,
// searches, and file ops. `git commit` only becomes heavy if a hook runs
// tests/lint; otherwise it should run directly, never wait behind test jobs.
const LIGHT = String.raw`(?:git\s+(?:add|commit|push|pull|fetch|status|diff|log|show|branch|checkout|switch|stash|remote|rev-parse|config)\b|gh\s+\S+|rg\b|grep\b|find\b|cat\b|ls\b|sed\b|awk\b|mkdir\b|rm\b|mv\b|cp\b)`
const LIGHT_UNDER_HQ = new RegExp(
  String.raw`(?:^|[\s;&|(])hq\s+(?![^;&|]*--skip\b)(?:(?:-c|--cores|--label)\s*\S+\s+)*(?:--\s+)?` + LIGHT,
)

function heavyCores(command: string): number | null {
  if (VIA_HQ.test(command) || SKIP_ENV.test(command)) return null
  for (const { re, cores } of HEAVY) if (re.test(command)) return cores
  return null
}

const POLICY = [
  'Heavy-command queue (heavy-queue plugin)',
  '',
  'This machine runs several Claude sessions/worktrees at once. They share ONE',
  'CPU-core budget, so tests, builds and lint/format must go through the queue',
  'instead of all firing together and thrashing the machine.',
  '',
  'Run every heavy command as:  hq -c <cores> -- <command>',
  '  e.g.  hq -c 2 -- pnpm test        hq -c 1 -- pnpm lint',
  '',
  'It blocks until <cores> cores are free, runs the command, and passes through',
  'its output and exit code. Pick cores by weight: lint/format ~1, typecheck and',
  'unit tests ~2, builds ~3, full Playwright/e2e suites ~4. Omit -c for 1 core.',
  '',
  'NOT heavy — never wrap these in hq: installs (pnpm install, npm ci, …),',
  'git add/commit/push/pull/fetch/status/diff/log/branch/checkout, gh, rg/grep,',
  'ls/cat/find, and file edits. Run them directly. A git commit is only heavy',
  'when a configured hook actually runs tests/lint; otherwise run it directly.',
  'Inspect the queue any time with `hq status` (`--json` for the raw state).',
  'If a command only looks heavy, bypass once with `hq --skip -- <command>`.',
].join('\n')

export const register: Register = (on) => {
  // Put `hq` on PATH. ~/.local/bin is already where hc/herdr live. Idempotent.
  on('session.start', async ($, e, next) => {
    try {
      await $.process.run(
        ['sh', '-c', 'mkdir -p "$HOME/.local/bin" && chmod +x "$1" 2>/dev/null; ln -sf "$1" "$HOME/.local/bin/hq"', 'sh', `${$.plugin.root}/bin/hq`],
        { timeoutMs: 5000 },
      )
    } catch {
      // Best effort: the agent can still call the absolute path if this fails.
    }
    return next(e)
  }).catch(($, e, next) => next(e))

  // Pre-warm: tell every session how the queue works, up front.
  on('prompt.compose', async ($, e, next) => {
    const base = await next(e)
    return { sections: [...base.sections, { id: 'heavy-queue:policy', text: POLICY, scope: 'session' as const }] }
  }).catch(($, e, next) => next(e))

  // Nudge: block an un-queued heavy Bash command and name the wrapped form.
  on('tool.call', { tool: 'Bash' }, ($, e, next) => {
    const command = String(e.command ?? '')
    if (!SKIP_ENV.test(command) && LIGHT_UNDER_HQ.test(command)) {
      return {
        deny:
          `heavy-queue: that command is not heavy — don't wrap it in hq, ` +
          `or it waits behind test/build jobs. Run it directly:\n\n  ${command.trim()}\n\n` +
          `If its git hooks really do run tests/lint, queue it explicitly with: HQ_SKIP=1 hq -c <cores> -- <command>`,
      }
    }
    const cores = heavyCores(command)
    if (cores === null) return next(e)
    const wrapped = `hq -c ${cores} -- ${command.trim()}`
    return {
      deny:
        `heavy-queue: heavy commands share a CPU-core budget across sessions — ` +
        `run this through the queue instead:\n\n  ${wrapped}\n\n` +
        `(${cores} core${cores === 1 ? '' : 's'}; adjust -c if needed: lint ~1, tests ~2, builds ~3, e2e ~4.) ` +
        `If it only looks heavy, re-run as: hq --skip -- ${command.trim()}`,
    }
  }).catch(($, e, next) => next(e)) // a guardrail: if the guard fails, allow the command
}
