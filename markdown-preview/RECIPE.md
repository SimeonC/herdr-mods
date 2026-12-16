# Markdown review

A floating window that renders the changed Markdown files in the current Git
checkout, lets you comment on selected lines across several files, and sends
the finished review straight into the Claude session in the Herdr tab that
opened it.

**Install:** `./install.sh` copies `mods/markdown-preview/` into
`~/.config/herdr-app/mods/`, the `markdown-preview` skill into
`~/.claude/skills/`, and the `tasks` layout with the zero-height controller
block. Then:

```sh
herdr-app check ~/.config/herdr-app/mods/markdown-preview
herdr-app do markdown-preview.open
```

## What you see

- **Header:** the repo name and the target terminal (`claude-code · t6h`), with
  **Refresh** and **Close**.
- **File bar:** a dropdown of every unstaged or staged `.md`/`.markdown` file
  in the repo. When the working tree has none, it lists the Markdown files
  changed or added in the last commit on the branch, marked `last commit`. The
  current file and its Git status (`M`, `A`, `R`, `new`) are shown; opening the
  list adds a filter field. Modified, added, renamed and untracked files are
  listed; deleted files are not.
- **Preview:** the working-tree file rendered as Markdown. Select text to
  comment: a composer opens directly under the block holding the selection,
  tagged with its exact source lines (`L40–42`) and the quoted text. **Comment**
  adds it; **Cancel** or Escape drops it.
- **Inline comments:** each comment is a card under the block it tags, with its
  line range, quote and **Delete**. The commented text stays highlighted.
- **Footer:** the comment count (and how many are in other files), the target
  terminal, **Clear all** and **Send review (N)**. While resizing it shows the
  size.

## How it behaves

- The mod runs in two forms. A zero-height `controller` block in the `tasks`
  layout follows Herdr's focused tab; the window is a single overlay at a time,
  pinned to a tab. A tab with its preview open keeps it across tab switches; a
  tab without one closes it. Switching back to a tab whose preview is open
  reopens the window.
- `markdown-preview.open` is delivered to the controller. It reads
  `~/.config/herdr-app/markdown-preview-request.json` (written by the skill)
  for the invoking terminal, folder and tab, focuses that tab when asked, and
  opens the window there. `mod.open` remains the palette/fallback path; the
  window then reads the request itself.
- Per-tab state lives in `shared("markdown-preview.tabs")`: the open flag,
  folder, target terminal, selected file and comments. Comments survive closing
  and reopening the window for that tab, and never leak into another tab.
- The file list comes from `git status --porcelain=v1 -z` at the repository
  root (staged and unstaged changes), so it follows the working tree. If that
  has no Markdown files, it falls back to `git show --format= --name-status -z
  --first-parent --root HEAD`, listing Markdown files changed or added in the
  last commit. The list and open file are re-read every five seconds while the
  Herdr window is visible; a quiet refresh only redraws when something
  changed.
- **Send review** runs `hc send <terminal> <digest>`, which pastes the grouped
  comments and presses Enter in the Claude session that opened the preview.
  The digest names each file, line range, quoted selection and comment. After a
  send the button shows **Sent ✓** until a comment changes.
- Keys: **Esc** closes the file dropdown, then an open composer, then the
  window; **R** refreshes (not while typing in a field); **⌘↩** (or Enter)
  adds the comment being written. The buttons show their key.
- The window takes the keyboard when it opens, and again on a press on a free
  area or any control, and after a comment is added or cancelled, so keys
  never reach the terminal behind it. Clicking the terminal hands the keyboard
  back to it.
- Drag any free area to move the window. Drag an edge or the top-left or
  bottom-right corner to resize it. Herdr windows have no resize of their own:
  the overlay is sized by its content, and the content takes the dragged size.
  A mod cannot move its window, so the left and top grips let the press
  through to Herdr's window drag and grow the content by the distance moved;
  dragging the left edge up or down also moves the window. The size is kept
  in `shared("markdown-preview.size")`; with none, the window takes 94% × 90%
  of the app window, adjusted for Herdr's zoom.
- Files are rendered whole, with no size cap. To put comments inline the
  document is cut into runs of whole blocks (at blank lines outside fenced code,
  before an unindented line), each its own `TextView`; a selection cannot span
  two runs, and reference-style link definitions only resolve within their run.

## Built from

`gpui-kit`, `gpui-base`, and `herdr` (`exec`, `readTextFile`, `openOverlay`,
`closeOverlay`, `focused`, `panes`, `terminals`, `shared`, `setShared`,
`nextCommand`, `run`, `hc`, `theme`, `window`, `settings`, `appHome`, `checking`).
`TextView.markdown` renders and maps selections back to source ranges.
Programs: `git rev-parse`, `git status`, `git show`. The review is sent with `hc send`.

## Watch out

- The `tasks` layout owns the controller block. In another layout there is no
  controller: `mod.open` still opens the window, but it will not reopen when
  you switch back to a tab.
- `hc send` types into whatever terminal the tab recorded. If that terminal has
  been reused for a different program, the review goes there.
- The target terminal is the one that invoked the skill (`$HC_TERMINAL_ID`),
  not necessarily Herdr's focused pane.
- Local checkouts only: the mod scans and reads the folder on this machine; a
  remote space's path is not fetched.
- Only files Git reports as changed are listed; a clean Markdown file is not,
  and a clean checkout falls back to the last commit's Markdown files rather
  than an empty list.
- Line numbers are captured when a comment is added. Editing the file
  afterwards does not move existing comments.

## Done when

- `herdr-app check ~/.config/herdr-app/mods/markdown-preview` passes.
- `herdr-app do markdown-preview.open` opens a window on the invoking tab with
  the repo's changed Markdown files in the dropdown.
- Selecting text and adding a comment highlights it and adds a card.
- **Send review** puts the comment digest into the invoking Claude session.
- Switching to a tab with no preview closes the window; switching back reopens
  it.
