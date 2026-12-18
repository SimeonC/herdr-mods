#!/usr/bin/env python3
"""Scan Claude Code sessions and local work for the First-start recap.

Prints one JSON object on stdout. Everything is best-effort: a failing source
is recorded in "errors" and the rest still comes back.

Groups (most recent of each, not a fixed window):
  weekday  the latest working day that has sessions
  weekend  the contiguous non-working run (weekend + public holidays) around
           the latest non-working day that has sessions
"""

import argparse
import contextlib
import fcntl
import json
import os
import re
import subprocess
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, timedelta
from pathlib import Path

HOME = Path(os.path.expanduser("~"))
APP_HOME = Path(os.environ.get("HERDR_APP_HOME") or (HOME / ".config" / "herdr-app"))
PROJECTS = HOME / ".claude" / "projects"
CONFIG_PATH = APP_HOME / "first-start.json"
# The cache, the per-transcript session index and the lock live together so
# the mod can watch just this folder for changes.
DATA_DIR = APP_HOME / "first-start"
CACHE_PATH = DATA_DIR / "cache.json"
LEGACY_CACHE_PATH = APP_HOME / "first-start-cache.json"
INDEX_PATH = DATA_DIR / "sessions.json"
LOCK_PATH = DATA_DIR / "lock"
CACHE_VERSION = 1
INDEX_VERSION = 1

DEFAULT_CONFIG = {
    "lookbackDays": 60,
    "maxSessions": 80,
    "extraHolidays": [],
    "workdays": [],
}

# Read enough of each transcript for the first prompt and the latest state.
HEAD_BYTES = 256 * 1024
TAIL_BYTES = 256 * 1024

WEEKDAY_NAMES = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"]
MONTH_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun",
               "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]

SKIP_PREFIXES = (
    "<local-command-caveat>",
    "<command-name>",
    "<command-message>",
    "<command-args>",
    "<local-command-stdout>",
    "<local-command-stderr>",
    "<bash-input>",
    "<bash-stdout>",
    "<bash-stderr>",
    "<system-reminder>",
    "caveat: the messages below",
    "this session is being continued",
    "[request interrupted",
)

# A prompt a skill or a command writes for the model, not something the person
# typed as their main work.
SKILL_PROMPT = re.compile(
    r"^(?:please\s+)?(?:use|run)\s+the\s+[\w.-]+:[\w.-]+\s+skill\b", re.I)


def run(cmd, timeout=20, cwd=None):
    try:
        p = subprocess.run(
            cmd, cwd=cwd, capture_output=True, text=True, timeout=timeout,
            env=os.environ.copy(),
        )
        return p.returncode == 0, p.stdout, p.stderr
    except FileNotFoundError:
        return False, "", "not installed"
    except subprocess.TimeoutExpired:
        return False, "", "timed out"
    except Exception as exc:  # noqa: BLE001
        return False, "", str(exc)


def parse_ms(value):
    """ISO timestamp or epoch milliseconds -> epoch milliseconds."""
    if value is None:
        return None
    if isinstance(value, (int, float)):
        return int(value if value > 10_000_000_000 else value * 1000)
    text = str(value).strip()
    if not text:
        return None
    if text.isdigit():
        return int(text) if len(text) > 10 else int(text) * 1000
    try:
        return int(datetime.fromisoformat(text.replace("Z", "+00:00")).timestamp() * 1000)
    except ValueError:
        return None


def text_of(content):
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts = []
        for part in content:
            if isinstance(part, dict) and part.get("type") == "text":
                parts.append(part.get("text") or "")
        return "\n".join(parts)
    return ""


def real_prompt(text):
    text = (text or "").strip()
    if not text:
        return None
    low = text.lower()
    for prefix in SKIP_PREFIXES:
        if low.startswith(prefix):
            return None
    # Slash-command prompts wrap the useful text in command tags; the whole
    # message is command plumbing, not a request.
    if "<command-name>" in low or "<local-command-caveat>" in low:
        return None
    # Slash commands in history.jsonl are not prompts the person wrote.
    if re.match(r"^/[a-zA-Z][\w:-]*$", text):
        return None
    text = " ".join(text.split())
    return text[:400] or None


def model_label(model):
    """A short, human name for a model id, e.g. claude-opus-4-5-20251101."""
    if not model:
        return None
    text = re.sub(r"^(?:anthropic|openai|google)/", "", model.strip(), flags=re.I)
    text = re.sub(r"-\d{8}$", "", text).lower()
    match = re.match(r"^claude-(opus|sonnet|haiku|fable)-(\d+)-(\d+)$", text)
    if match:
        return "{} {}.{}".format(match.group(1).title(), match.group(2), match.group(3))
    match = re.match(r"^claude-(opus|sonnet|haiku|fable)-(\d+)$", text)
    if match:
        return "{} {}".format(match.group(1).title(), match.group(2))
    match = re.match(r"^claude-(\d+)-(\d+)-(opus|sonnet|haiku|fable)$", text)
    if match:
        return "{} {}.{}".format(match.group(3).title(), match.group(1), match.group(2))
    match = re.match(r"^claude-(\d+)-(opus|sonnet|haiku|fable)$", text)
    if match:
        return "{} {}".format(match.group(2).title(), match.group(1))
    return " ".join(word.capitalize() for word in re.split(r"[-_ ]+", text) if word)


def chunks(path):
    try:
        size = path.stat().st_size
    except OSError:
        return
    try:
        with path.open("rb") as handle:
            if size <= HEAD_BYTES + TAIL_BYTES:
                yield handle.read()
                return
            yield handle.read(HEAD_BYTES)
            handle.seek(size - TAIL_BYTES)
            yield handle.read()
    except OSError:
        return


def scan_session(path):
    title = None
    summary = None
    first = None
    last = None
    cwd = None
    branch = None
    last_at = None
    prompts = 0
    models = []
    last_model = None

    for chunk in chunks(path):
        for raw in chunk.splitlines():
            try:
                record = json.loads(raw)
            except (ValueError, TypeError):
                continue
            kind = record.get("type")
            if kind == "ai-title" and record.get("aiTitle"):
                title = record["aiTitle"]
            elif kind == "summary" and record.get("summary"):
                summary = record["summary"]
            if record.get("timestamp"):
                stamp = parse_ms(record["timestamp"])
                if stamp and (last_at is None or stamp > last_at):
                    last_at = stamp
            if record.get("cwd"):
                cwd = record["cwd"]
            if record.get("gitBranch"):
                branch = record["gitBranch"]
            message = record.get("message") or {}
            model = message.get("model") if isinstance(message, dict) else None
            if isinstance(model, str) and model:
                last_model = model
                if model not in models:
                    models.append(model)
            if kind != "user" or record.get("isSidechain"):
                continue
            if message.get("role") != "user":
                continue
            prompt = real_prompt(text_of(message.get("content")))
            if not prompt:
                continue
            prompts += 1
            if first is None:
                first = prompt
            last = prompt

    if last_at is None:
        try:
            last_at = int(path.stat().st_mtime * 1000)
        except OSError:
            return None

    return {
        "id": path.stem,
        "title": title or summary or first or path.stem,
        "summary": summary,
        "firstPrompt": first,
        "lastPrompt": last,
        "prompts": prompts,
        "cwd": cwd,
        "cwdExists": bool(cwd and os.path.isdir(cwd)),
        "branch": branch,
        "model": last_model,
        "modelLabel": model_label(last_model),
        "models": models,
        "lastAt": last_at,
        "file": str(path),
    }


def classify_session(session):
    """Mark skill runs and prompt-less preview sessions as automated.

    A real session can use a skill partway through, so only the *first* prompt
    of a one-prompt session counts as a skill run. A prompt-less session is a
    preview, a clear or an abandoned start, not main work.
    """
    first = session.get("firstPrompt") or ""
    last = session.get("lastPrompt") or ""
    title = session.get("title") or ""
    prompts = session.get("prompts") or 0
    tags = []
    automated = False

    if prompts == 0:
        automated = True
        tags.append("empty")
        if (not session.get("summary")
                and session.get("title") in (None, "", session.get("id"))):
            session["title"] = "Empty session"
    elif prompts <= 1 and (
            SKILL_PROMPT.match(first)
            or first.startswith("Base directory for this skill:")
            or "SKILL.md" in first):
        automated = True
        tags.append("skill")

    if "quantizer" in " ".join((title, first, last)).lower():
        tags.append("quantizer")

    session["automated"] = automated
    session["tags"] = list(dict.fromkeys(tags))
    return session


def read_json(path):
    try:
        with Path(path).open("r", encoding="utf-8") as handle:
            data = json.load(handle)
        return data if isinstance(data, dict) else None
    except (OSError, ValueError, TypeError):
        return None


def write_json(path, data):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name("{}.{}.tmp".format(path.name, os.getpid()))
    with tmp.open("w", encoding="utf-8") as handle:
        json.dump(data, handle, ensure_ascii=False, separators=(",", ":"))
    os.replace(tmp, path)


@contextlib.contextmanager
def locked():
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    with LOCK_PATH.open("a+") as handle:
        fcntl.flock(handle, fcntl.LOCK_EX)
        try:
            yield
        finally:
            fcntl.flock(handle, fcntl.LOCK_UN)


def load_index():
    data = read_json(INDEX_PATH)
    if not data or data.get("v") != INDEX_VERSION or not isinstance(data.get("sessions"), dict):
        return {}
    return data["sessions"]


def save_index(index):
    write_json(INDEX_PATH, {"v": INDEX_VERSION, "sessions": index})


def load_cache():
    data = read_json(CACHE_PATH)
    if data is None:
        data = read_json(LEGACY_CACHE_PATH)
    if data is not None and data.get("v") != CACHE_VERSION:
        return None
    return data


def file_stamp(path):
    try:
        stat = Path(path).stat()
    except OSError:
        return None
    return int(stat.st_mtime * 1000), stat.st_size


def apply_history(session, entry):
    # history.jsonl has every submitted prompt, so it gives an exact count and
    # the first prompt even for a transcript too large to read whole.
    if not entry:
        return session
    session["prompts"] = entry["count"]
    if not session.get("firstPrompt") and entry["first"]:
        session["firstPrompt"] = entry["first"]
    if not session.get("lastPrompt") and entry["last"]:
        session["lastPrompt"] = entry["last"]
    if session["title"] in (None, "", session["id"]) and entry["first"]:
        session["title"] = entry["first"]
    if not session.get("lastAt") and entry["lastAt"]:
        session["lastAt"] = entry["lastAt"]
    return session


def session_from_record(record, history):
    session = {key: value for key, value in record.items() if key not in ("mtimeMs", "size")}
    apply_history(session, history.get(session.get("id")))
    classify_session(session)
    return session


def prune_index(index, cutoff_ms):
    for sid in list(index):
        file = index[sid].get("file")
        stamp = file_stamp(file) if file else None
        if stamp is None or stamp[0] < cutoff_ms:
            del index[sid]


def rolled_sessions(index, history, cutoff_ms, max_sessions):
    sessions = [
        session_from_record(record, history)
        for record in index.values()
        if (record.get("lastAt") or 0) >= cutoff_ms
    ]
    sessions.sort(key=lambda item: item["lastAt"], reverse=True)
    return sessions[:max_sessions]


def write_rolled_cache(index, config, history, cutoff_ms, max_sessions, touch_sessions=False):
    sessions = rolled_sessions(index, history, cutoff_ms, max_sessions)
    today = datetime.now().date()
    real_sessions = [session for session in sessions if not session.get("automated")]
    groups, today_kind, today_holiday = build_groups(real_sessions, config, today)
    groups_all, _, _ = build_groups(sessions, config, today)
    cache = load_cache() or {}
    now = int(time.time() * 1000)
    cache.update({
        "v": CACHE_VERSION,
        "at": cache.get("at") or 0,
        "sessionsAt": now if (touch_sessions or not cache.get("sessionsAt")) else cache["sessionsAt"],
        "today": today.isoformat(),
        "todayKind": today_kind,
        "todayHoliday": today_holiday,
        "lookbackDays": max(1, as_int(config.get("lookbackDays"), 60)),
        "config": str(CONFIG_PATH),
        "groups": groups,
        "groupsAll": groups_all,
        "sessions": sessions,
        "projects": cache.get("projects") or [],
        "prs": cache.get("prs") or [],
        "tickets": cache.get("tickets") or [],
        "errors": cache.get("errors") or [],
    })
    write_json(CACHE_PATH, cache)
    return cache


def roll_cache():
    """Rebuild today's view from the session index and the cached local work."""
    config = load_config()
    lookback = max(1, as_int(config.get("lookbackDays"), 60))
    max_sessions = max(1, as_int(config.get("maxSessions"), 80))
    cutoff = int((time.time() - lookback * 86400) * 1000)
    with locked():
        index = load_index()
        if not index:
            # First run after the upgrade: seed the index from the old cache so
            # the dialog still opens at once; the full scan will fill it in.
            legacy = load_cache()
            for session in (legacy or {}).get("sessions") or []:
                if isinstance(session, dict) and session.get("id"):
                    record = dict(session)
                    record["mtimeMs"] = 0
                    record["size"] = 0
                    index.setdefault(session["id"], record)
            if index:
                save_index(index)
        if not index:
            return None
        prune_index(index, cutoff)
        return write_rolled_cache(index, config, {}, cutoff, max_sessions)


def hook_update():
    """Update the session index and cache from one Claude Code hook event."""
    try:
        payload = json.loads(sys.stdin.read() or "{}")
    except (ValueError, TypeError):
        return
    transcript = payload.get("transcript_path") if isinstance(payload, dict) else None
    if not transcript:
        return
    path = Path(transcript)
    stamp = file_stamp(path)
    if not stamp:
        return
    session = scan_session(path)
    if not session:
        return
    config = load_config()
    lookback = max(1, as_int(config.get("lookbackDays"), 60))
    max_sessions = max(1, as_int(config.get("maxSessions"), 80))
    cutoff = int((time.time() - lookback * 86400) * 1000)
    history = history_index()
    apply_history(session, history.get(session["id"]))
    classify_session(session)
    record = dict(session)
    record["mtimeMs"], record["size"] = stamp
    with locked():
        index = load_index()
        previous = index.get(session["id"])
        if not previous or stamp[0] >= (previous.get("mtimeMs") or 0):
            index[session["id"]] = record
        prune_index(index, cutoff)
        save_index(index)
        write_rolled_cache(index, config, history, cutoff, max_sessions, touch_sessions=True)


def recent_sessions(cutoff_ms, max_sessions):
    if not PROJECTS.is_dir():
        return [], []
    files = []
    errors = []
    try:
        for project in PROJECTS.iterdir():
            if not project.is_dir():
                continue
            try:
                entries = list(project.iterdir())
            except OSError as exc:
                errors.append("{}: {}".format(project.name, exc))
                continue
            for entry in entries:
                if not entry.is_file() or entry.suffix != ".jsonl":
                    continue
                stamp = file_stamp(entry)
                if stamp and stamp[0] >= cutoff_ms:
                    files.append((entry, stamp))
    except OSError as exc:
        return [], ["{}: {}".format(PROJECTS, exc)]

    index = load_index()
    history = history_index()
    scanned = {}
    to_scan = []
    for entry, stamp in files:
        record = index.get(entry.stem)
        if record and record.get("mtimeMs") == stamp[0] and record.get("size") == stamp[1]:
            continue
        to_scan.append((entry, stamp))
    if to_scan:
        with ThreadPoolExecutor(max_workers=8) as pool:
            results = list(pool.map(scan_session, [entry for entry, _ in to_scan]))
        for (entry, stamp), result in zip(to_scan, results):
            if not result:
                continue
            record = dict(result)
            apply_history(record, history.get(entry.stem))
            record["mtimeMs"], record["size"] = stamp
            scanned[entry.stem] = record

    # Merge under the lock so a hook update that landed during the scan is kept.
    with locked():
        current = load_index()
        for sid, record in scanned.items():
            previous = current.get(sid)
            if not previous or (record["mtimeMs"], record["size"]) != (
                    previous.get("mtimeMs"), previous.get("size")):
                if not previous or record["mtimeMs"] >= (previous.get("mtimeMs") or 0):
                    current[sid] = record
        prune_index(current, cutoff_ms)
        save_index(current)
    sessions = rolled_sessions(current, history, cutoff_ms, max_sessions)
    return sessions, errors


def history_index():
    path = HOME / ".claude" / "history.jsonl"
    index = {}
    try:
        with path.open("r", encoding="utf-8", errors="replace") as handle:
            for line in handle:
                try:
                    record = json.loads(line)
                except (ValueError, TypeError):
                    continue
                session = record.get("sessionId")
                if not session:
                    continue
                entry = index.setdefault(session, {
                    "count": 0, "first": None, "last": None,
                    "firstAt": None, "lastAt": None,
                })
                stamp = parse_ms(record.get("timestamp"))
                if stamp:
                    if entry["firstAt"] is None:
                        entry["firstAt"] = stamp
                    entry["lastAt"] = stamp
                prompt = real_prompt(record.get("display") or "")
                if not prompt:
                    continue
                entry["count"] += 1
                if entry["first"] is None:
                    entry["first"] = prompt
                entry["last"] = prompt
    except OSError:
        pass
    return index


# --- Japanese public holidays -------------------------------------------------

def nth_weekday(year, month, weekday, n):
    day = date(year, month, 1)
    offset = (weekday - day.weekday()) % 7
    return day + timedelta(days=offset + 7 * (n - 1))


def equinox_day(year, spring):
    base = 20.8431 if spring else 23.2488
    return int(base + 0.242194 * (year - 1980) - int((year - 1980) / 4))


def jp_holidays(year):
    """date -> (Japanese name, English name) for Japan's national holidays."""
    holidays = {}

    def add(day, name, english):
        holidays[day] = (name, english)

    add(date(year, 1, 1), "元日", "New Year's Day")
    add(nth_weekday(year, 1, 0, 2), "成人の日", "Coming of Age Day")
    add(date(year, 2, 11), "建国記念の日", "National Foundation Day")
    add(date(year, 2, 23), "天皇誕生日", "Emperor's Birthday")
    if 1980 <= year <= 2099:
        add(date(year, 3, equinox_day(year, True)), "春分の日", "Vernal Equinox Day")
    add(date(year, 4, 29), "昭和の日", "Showa Day")
    add(date(year, 5, 3), "憲法記念日", "Constitution Memorial Day")
    add(date(year, 5, 4), "みどりの日", "Greenery Day")
    add(date(year, 5, 5), "こどもの日", "Children's Day")
    add(nth_weekday(year, 7, 0, 3), "海の日", "Marine Day")
    add(date(year, 8, 11), "山の日", "Mountain Day")
    add(nth_weekday(year, 9, 0, 3), "敬老の日", "Respect for the Aged Day")
    if 1980 <= year <= 2099:
        add(date(year, 9, equinox_day(year, False)), "秋分の日", "Autumnal Equinox Day")
    add(nth_weekday(year, 10, 0, 2), "スポーツの日", "Sports Day")
    add(date(year, 11, 3), "文化の日", "Culture Day")
    add(date(year, 11, 23), "勤労感謝の日", "Labor Thanksgiving Day")

    # The 2020/2021 Olympic moves.
    if year == 2020:
        holidays.pop(nth_weekday(year, 7, 0, 3), None)
        holidays.pop(nth_weekday(year, 10, 0, 2), None)
        holidays.pop(date(year, 8, 11), None)
        add(date(year, 7, 23), "海の日", "Marine Day")
        add(date(year, 7, 24), "スポーツの日", "Sports Day")
        add(date(year, 8, 10), "山の日", "Mountain Day")
    elif year == 2021:
        holidays.pop(nth_weekday(year, 7, 0, 3), None)
        holidays.pop(nth_weekday(year, 10, 0, 2), None)
        holidays.pop(date(year, 8, 11), None)
        add(date(year, 7, 22), "海の日", "Marine Day")
        add(date(year, 7, 23), "スポーツの日", "Sports Day")
        add(date(year, 8, 8), "山の日", "Mountain Day")

    # A Sunday holiday moves to the next day that is not already a holiday.
    for day in sorted(list(holidays)):
        if day.weekday() == 6:
            substitute = day + timedelta(days=1)
            while substitute in holidays:
                substitute += timedelta(days=1)
            holidays[substitute] = ("振替休日", "Substitute Holiday")

    # A single non-Sunday day between two holidays is itself a holiday.
    for _ in range(4):
        added = {}
        for day in sorted(holidays):
            between = day + timedelta(days=1)
            after = day + timedelta(days=2)
            if after in holidays and between not in holidays and between.weekday() != 6:
                added[between] = ("国民の休日", "Citizens' Holiday")
        if not added:
            break
        holidays.update(added)

    return holidays


def load_config():
    config = dict(DEFAULT_CONFIG)
    created = False
    try:
        with CONFIG_PATH.open("r", encoding="utf-8") as handle:
            data = json.load(handle)
        if isinstance(data, dict):
            config.update(data)
    except FileNotFoundError:
        created = True
    except Exception:  # noqa: BLE001
        pass
    if created:
        try:
            CONFIG_PATH.parent.mkdir(parents=True, exist_ok=True)
            with CONFIG_PATH.open("w", encoding="utf-8") as handle:
                json.dump(DEFAULT_CONFIG, handle, indent=2)
                handle.write("\n")
        except OSError:
            pass
    if not isinstance(config.get("extraHolidays"), list):
        config["extraHolidays"] = []
    if not isinstance(config.get("workdays"), list):
        config["workdays"] = []
    return config


def as_dates(values):
    out = set()
    for value in values or []:
        try:
            out.add(date.fromisoformat(str(value)))
        except ValueError:
            continue
    return out


def holiday_for(day, holidays):
    return holidays.get(day)


def is_workday(day, forced_workdays, extra_holidays, holidays):
    if day in forced_workdays:
        return True
    if day.weekday() >= 5:
        return False
    if day in extra_holidays:
        return False
    return day not in holidays


def day_label(day):
    return "{} {} {}".format(WEEKDAY_NAMES[day.weekday()], day.day, MONTH_NAMES[day.month - 1])


def build_groups(sessions, config, today):
    forced_workdays = as_dates(config.get("workdays"))
    extra_holidays = as_dates(config.get("extraHolidays"))
    years = {today.year - 1, today.year, today.year + 1}
    for session in sessions:
        years.add(datetime.fromtimestamp(session["lastAt"] / 1000).year)
    years.update(day.year for day in extra_holidays)
    years.update(day.year for day in forced_workdays)
    holidays = {}
    for year in years:
        holidays.update(jp_holidays(year))
    # Manual extra holidays are not part of the public-holiday map, but they
    # still take part in the label.
    for day in extra_holidays:
        holidays.setdefault(day, ("Manual holiday", "Manual holiday"))

    def workday(day):
        return is_workday(day, forced_workdays, extra_holidays, holidays)

    by_day = {}
    for session in sessions:
        day = datetime.fromtimestamp(session["lastAt"] / 1000).date()
        session["day"] = day.isoformat()
        by_day.setdefault(day, []).append(session)

    def make_group(kind, dates):
        picked = []
        for day in dates:
            picked.extend(by_day.get(day, []))
        picked.sort(key=lambda item: item["lastAt"], reverse=True)
        names = []
        for day in dates:
            info = holiday_for(day, holidays)
            if info:
                names.append(info[1])
        if len(dates) == 1:
            subtitle = day_label(dates[0])
        else:
            subtitle = "{} – {}".format(day_label(dates[0]), day_label(dates[-1]))
        return {
            "kind": kind,
            "title": "Last weekday" if kind == "weekday" else "Weekend / holiday",
            "subtitle": subtitle,
            "dates": [day.isoformat() for day in dates],
            "holidays": names,
            "sessions": picked,
        }

    # "Last weekday" is the most recent working day *before* today: on Monday
    # that is Friday, not the work already done today.
    work_days = sorted(day for day in by_day if workday(day) and day < today)
    off_days = sorted(day for day in by_day if not workday(day))
    groups = []

    if work_days:
        groups.append(make_group("weekday", [work_days[-1]]))

    if off_days:
        latest = off_days[-1]
        start = latest
        while not workday(start - timedelta(days=1)):
            start -= timedelta(days=1)
        end = latest
        while not workday(end + timedelta(days=1)):
            end += timedelta(days=1)
        dates = [start + timedelta(days=index)
                 for index in range((end - start).days + 1)]
        groups.append(make_group("weekend", dates))

    today_info = holidays.get(today)
    today_kind = "workday" if workday(today) else "dayoff"
    today_holiday = today_info[1] if today_info else None
    return groups, today_kind, today_holiday


# --- local work ---------------------------------------------------------------

def parse_repo(url):
    if not url:
        return None
    text = url.strip()
    if text.endswith(".git"):
        text = text[:-4]
    match = re.search(r"[:/]([^/:]+/[^/]+)$", text)
    return match.group(1) if match else None


def git_state(path):
    ok, root, _ = run(["git", "-C", path, "rev-parse", "--show-toplevel"], timeout=6)
    if not ok or not root:
        return None
    root = root.strip()
    _, branch, _ = run(["git", "-C", root, "branch", "--show-current"], timeout=6)
    _, status, _ = run(["git", "-C", root, "status", "--porcelain=v1"], timeout=10)
    _, log, _ = run(["git", "-C", root, "log", "-1", "--format=%h%x09%ct%x09%s"], timeout=8)
    _, counts, _ = run(["git", "-C", root, "rev-list", "--left-right", "--count",
                        "@{upstream}...HEAD"], timeout=8)
    _, remote, _ = run(["git", "-C", root, "remote", "get-url", "origin"], timeout=6)

    dirty = len([line for line in status.splitlines() if line.strip()])
    ahead = behind = None
    parts = counts.split()
    if len(parts) == 2 and all(part.isdigit() for part in parts):
        behind, ahead = int(parts[0]), int(parts[1])

    commit = None
    pieces = log.split("\t", 2)
    if len(pieces) == 3:
        commit = {
            "hash": pieces[0],
            "at": parse_ms(int(pieces[1])),
            "subject": pieces[2],
        }

    repo = parse_repo(remote) or Path(root).name
    return {
        "path": root,
        "name": Path(root).name,
        "repo": repo,
        "branch": branch or None,
        "dirty": dirty,
        "ahead": ahead,
        "behind": behind,
        "lastCommit": commit,
        "isWorktree": "/.worktrees/" in root,
    }


def project_states(sessions):
    paths = []
    seen = set()
    for session in sessions:
        cwd = session.get("cwd")
        if not cwd or cwd in seen:
            continue
        seen.add(cwd)
        paths.append(cwd)

    states = []
    seen_roots = set()
    with ThreadPoolExecutor(max_workers=8) as pool:
        for state in pool.map(git_state, paths):
            if not state:
                continue
            key = state["path"]
            if key in seen_roots:
                continue
            seen_roots.add(key)
            states.append(state)

    order = {}
    for index, session in enumerate(sessions):
        cwd = session.get("cwd")
        if cwd and cwd not in order:
            order[cwd] = index
    states.sort(key=lambda state: order.get(state["path"], 9999))
    return states


def gh_prs():
    base = ["gh", "search", "prs", "--state", "open", "--json",
            "number,title,repository,url,updatedAt,isDraft", "--limit", "50"]

    def search(role, extra):
        ok, out, err = run(base[:3] + extra + base[3:], timeout=30)
        if not ok:
            return [], err.strip() or "gh search failed"
        try:
            rows = json.loads(out)
        except ValueError:
            return [], "gh returned invalid JSON"
        found = []
        for row in rows:
            repository = row.get("repository") or {}
            found.append({
                "number": row.get("number"),
                "title": row.get("title"),
                "repo": repository.get("nameWithOwner") or "",
                "url": row.get("url"),
                "updatedAt": parse_ms(row.get("updatedAt")),
                "draft": bool(row.get("isDraft")),
                "role": role,
            })
        return found, None

    results = []
    errors = []
    with ThreadPoolExecutor(max_workers=2) as pool:
        futures = [
            pool.submit(search, "author", ["--author", "@me"]),
            pool.submit(search, "assignee", ["--assignee", "@me"]),
        ]
        for future in futures:
            found, error = future.result()
            results.extend(found)
            if error:
                errors.append(error)

    merged = {}
    for row in results:
        key = row.get("url") or "{}/{}".format(row.get("repo"), row.get("number"))
        if key not in merged:
            merged[key] = row
        elif row["role"] not in merged[key]["role"]:
            merged[key]["role"] += "+" + row["role"]
    rows = sorted(merged.values(),
                  key=lambda item: item.get("updatedAt") or 0, reverse=True)
    return rows[:40], errors


def ticket_title(ticket):
    title = ticket.get("title") or {}
    entries = title.get("entries") or {}
    for code in ("en", "ja"):
        entry = entries.get(code)
        if isinstance(entry, dict) and entry.get("text"):
            return entry["text"]
    for entry in entries.values():
        if isinstance(entry, dict) and entry.get("text"):
            return entry["text"]
    return ticket.get("identifier") or "Ticket"


def df_tickets():
    def search(extra):
        ok, out, err = run(["duck-force", "list", "--limit", "30"] + extra, timeout=20)
        if not ok:
            return [], err.strip() or "duck-force list failed"
        try:
            data = json.loads(out)
        except ValueError:
            return [], "duck-force returned invalid JSON"
        rows = data.get("tickets") if isinstance(data, dict) else data
        if not isinstance(rows, list):
            return [], "duck-force returned no tickets"
        return rows, None

    queries = [
        ("mine", ["--agent", "me", "--exclude-status", "DONE,REJECTED"]),
        ("mine", ["--user", "me", "--exclude-status", "DONE,REJECTED"]),
        ("working", ["--status", "IN_PROGRESS"]),
        ("attention", ["--work", "needs_fix,needs_reply"]),
    ]
    results = []
    errors = []
    with ThreadPoolExecutor(max_workers=4) as pool:
        futures = [(label, pool.submit(search, extra)) for label, extra in queries]
        for label, future in futures:
            rows, error = future.result()
            for row in rows:
                row["_source"] = label
                results.append(row)
            if error:
                errors.append(error)

    # Nothing assigned, in progress or needing attention: show the active list.
    if not results and not errors:
        rows, error = search(["--exclude-status", "DONE,REJECTED"])
        for row in rows:
            row["_source"] = "active"
        results = rows
        if error:
            errors.append(error)

    merged = {}
    for row in results:
        identifier = row.get("identifier")
        if not identifier:
            continue
        entry = merged.setdefault(identifier, {
            "identifier": identifier,
            "title": ticket_title(row),
            "status": row.get("status"),
            "priority": row.get("priority"),
            "work": (row.get("work") or {}).get("state"),
            "updatedAt": parse_ms(row.get("last_activity_at") or row.get("updated_at")),
            "mine": False,
            "attention": False,
        })
        if row.get("_source") == "mine":
            entry["mine"] = True
        if row.get("_source") == "attention":
            entry["attention"] = True
        if (row.get("work") or {}).get("state") in ("needs_fix", "needs_reply"):
            entry["attention"] = True
        if (row.get("work") or {}).get("state") == "waiting_on_human":
            entry["attention"] = True

    rows = list(merged.values())
    rows.sort(key=lambda item: (
        0 if item["mine"] else 1,
        0 if item["attention"] else 1,
        -(item.get("updatedAt") or 0),
    ))
    return rows[:30], errors


def as_int(value, default):
    try:
        return int(value)
    except (TypeError, ValueError):
        return default


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--pretty", action="store_true")
    parser.add_argument("--hook", action="store_true",
                        help="update the session index and cache from one Claude Code hook event on stdin")
    parser.add_argument("--roll", action="store_true",
                        help="rebuild today's view from the session index and cached local work")
    parser.add_argument("--lookback-days", type=int)
    parser.add_argument("--no-git", action="store_true")
    parser.add_argument("--no-gh", action="store_true")
    parser.add_argument("--no-tickets", action="store_true")
    args = parser.parse_args()

    if args.hook:
        try:
            hook_update()
        except Exception:  # noqa: BLE001 - a hook must never fail the caller
            pass
        return
    if args.roll:
        try:
            roll_cache()
        except Exception:  # noqa: BLE001
            pass
        return

    config = load_config()
    lookback = max(1, args.lookback_days or as_int(config.get("lookbackDays"), 60))
    max_sessions = max(1, as_int(config.get("maxSessions"), 80))
    now = datetime.now()
    today = now.date()
    cutoff = int((now - timedelta(days=lookback)).timestamp() * 1000)

    errors = []
    sessions, session_errors = recent_sessions(cutoff, max_sessions)
    errors.extend(session_errors)

    projects = []
    if not args.no_git:
        try:
            projects = project_states(sessions)
        except Exception as exc:  # noqa: BLE001
            errors.append("git: {}".format(exc))

    prs = []
    if not args.no_gh:
        try:
            prs, pr_errors = gh_prs()
            errors.extend(pr_errors)
        except Exception as exc:  # noqa: BLE001
            errors.append("gh: {}".format(exc))

    tickets = []
    if not args.no_tickets:
        try:
            tickets, ticket_errors = df_tickets()
            errors.extend(ticket_errors)
        except Exception as exc:  # noqa: BLE001
            errors.append("duck-force: {}".format(exc))

    errors = list(dict.fromkeys(error for error in errors if error))
    now_ms = int(time.time() * 1000)
    history = history_index()
    partial = args.no_git or args.no_gh or args.no_tickets
    with locked():
        # Rebuild from the index under the lock: a hook may have updated a
        # session while git/gh were running.
        index = load_index()
        fresh = rolled_sessions(index, history, cutoff, max_sessions)
        real_sessions = [session for session in fresh if not session.get("automated")]
        groups, today_kind, today_holiday = build_groups(real_sessions, config, today)
        groups_all, _, _ = build_groups(fresh, config, today)
        result = {
            "v": CACHE_VERSION,
            "at": now_ms,
            "sessionsAt": now_ms,
            "today": today.isoformat(),
            "todayKind": today_kind,
            "todayHoliday": today_holiday,
            "lookbackDays": lookback,
            "config": str(CONFIG_PATH),
            "groups": groups,
            "groupsAll": groups_all,
            "sessions": fresh,
            "projects": projects,
            "prs": prs,
            "tickets": tickets,
            "errors": errors,
        }
        if not partial:
            write_json(CACHE_PATH, result)
    if args.pretty:
        print(json.dumps(result, ensure_ascii=False, indent=2))
    else:
        print(json.dumps(result, ensure_ascii=False, separators=(",", ":")))


if __name__ == "__main__":
    main()
