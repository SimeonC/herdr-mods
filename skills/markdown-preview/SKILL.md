---
name: markdown-preview
description: Open Herdr's rendered Markdown review over the current Claude session, listing the Git-changed Markdown files, so the person can comment on selected lines and send the review back into this session. Use when asked to preview, read, review or comment on changed Markdown.
---

# Markdown review

The `markdown-preview` Herdr mod shows a floating window over the session: a
dropdown of the unstaged/staged `.md` files in the checkout (or the last commit's changed `.md` files when there are none), a rendered preview,
line-anchored comments, and **Send review**, which pastes the review into the
Claude terminal that opened it and presses Enter.

Use this skill when the person asks to preview or review changed Markdown, or
to leave comments on a Markdown file. The person writes the comments; do not
invent review comments or send a review on their behalf.

## Open it

Run this in the session's terminal. It records the invoking terminal, tab and
folder for the mod, then asks the mod's controller to open the window:

```sh
set -e
: "${HC_TERMINAL_ID:?This session is not running inside a Herdr terminal.}"
python3 - <<'PY'
import json, os, subprocess, time

terminal = os.environ["HC_TERMINAL_ID"]
folder = os.getcwd()
home = os.environ.get("HERDR_APP_HOME") or os.path.expanduser("~/.config/herdr-app")

tab = space = None
try:
    listing = json.loads(subprocess.check_output(["herdr-app", "ls"], text=True))
    for one_space in listing.get("spaces", []):
        for one_tab in one_space.get("tabs", []):
            if any(t.get("terminal") == terminal for t in one_tab.get("terminals", [])):
                tab, space = one_tab.get("id"), one_space.get("id")
                break
        if tab:
            break
except Exception:
    pass

request = {
    "terminal": terminal,
    "tab": tab,
    "space": space,
    "folder": folder,
    "focus": True,
    "at": int(time.time()),
}
with open(os.path.join(home, "markdown-preview-request.json"), "w") as handle:
    json.dump(request, handle)
PY
herdr-app do markdown-preview.open
```

If that command fails because the mod's controller is not in the current
layout, fall back to opening the window directly. The status check covers a
controller that accepted the command but had no shown copy listening:

```sh
sleep 1.2
if ! herdr-app status 2>/dev/null | grep -q '"markdown-preview"'; then
  herdr-app do mod.open --name markdown-preview
fi
```

Then tell the person, in one or two sentences, that the review is open on this
session's tab: pick a file from the dropdown, select text to comment, then
**Send review** to put the comments into this prompt. Switching tabs closes the
window for a tab with no preview and reopens it when you return.

## Rules

- Do not write comments into the window yourself; the person does that.
- Do not run the review submission for them.
- The window follows the session's Herdr tab, not Herdr's focused pane. The
  request asks Herdr to bring the invoking tab forward; if the person does not
  want that, they can switch away and the window will wait.
- If `HC_TERMINAL_ID` is unset, this is not a Herdr terminal: say so and stop.
