// Sent with the panel so an existing VM and its running workers need no upgrade.
// The terminal follows durable worker events. Cline writes its own transcript while
// the adapter is still waiting for the final JSON result.
import { deflateSync } from 'node:zlib'

const reader = String.raw`
import json, os, re, sys, time
from datetime import datetime, timezone
from pathlib import Path

dispatch, mode, agent = sys.argv[1:]
if not re.fullmatch(r"[a-zA-Z0-9_-]+", dispatch):
    sys.exit("Invalid attempt ID")
directory = Path.cwd() / ".agent-pipeline/runtime/attempts" / dispatch
sessions = Path.home() / ".cline/data/sessions"

def load(path, limit):
    try:
        if path.is_symlink() or path.stat().st_size > limit:
            return {}
        with path.open("rb") as stream:
            value = json.load(stream)
        return value if isinstance(value, dict) else {}
    except (OSError, ValueError):
        return {}

def label(value):
    return value if isinstance(value, str) and re.fullmatch(r"[a-zA-Z0-9_.:-]{1,64}", value) else "event"

def clock(value):
    if isinstance(value, (int, float)) and 0 < value < 10**14:
        stamp = value / 1000 if value > 10**11 else value
        return datetime.fromtimestamp(stamp, timezone.utc).strftime("%H:%M:%SZ")
    return value if isinstance(value, str) and re.fullmatch(r"[0-9T:Z.+-]+", value) else ""

def worker_marker(start):
    # Older Linux adapters put their per-attempt marker only in the Cline
    # assignment. Follow only descendants of this exact worker request.
    if not isinstance(start.get("pid"), int) or start.get("id") != dispatch:
        return
    root = Path("/proc") / str(start["pid"])
    try:
        if os.fsencode(directory / "request.json") not in (root / "cmdline").read_bytes().split(b"\0"):
            return
        todo, seen = [root], set()
        while todo and len(seen) < 64:
            proc = todo.pop()
            if proc in seen:
                continue
            seen.add(proc)
            if (proc / "comm").read_text().strip() == "cline":
                for arg in (proc / "cmdline").read_bytes().split(b"\0"):
                    match = re.match(r"(?:Attempt|Попытка) ([0-9a-f]{32})\. ".encode(), arg)
                    if match:
                        return match[1].decode()
            for children in (proc / "task").glob("*/children"):
                todo.extend(Path("/proc") / pid for pid in children.read_text().split())
    except OSError:
        return

def find_session(marker, since):
    if not marker or not sessions.is_dir():
        return
    for folder in sorted(sessions.iterdir(), reverse=True):
        if not re.fullmatch(r"\d{13}_[\w-]+", folder.name) or folder.is_symlink():
            continue
        if int(folder.name[:13]) < since - 2000:
            continue
        info = load(folder / (folder.name + ".json"), 4_000_000)
        if info.get("cwd") == str(Path.cwd()) and str(info.get("prompt", "")).startswith(("Attempt " + marker + ". ", "Попытка " + marker + ". ")):
            return folder

def receipt_session():
    try:
        with (directory / "report.md").open("rb") as report:
            header = report.readline(250).decode("utf8", "replace").strip()
        match = re.fullmatch(r"Cline(?: [^\s·]{1,160})? · (\d{13}_[\w-]+)", header)
        if match:
            folder = sessions / match[1]
            if not folder.is_symlink() and load(folder / (folder.name + ".json"), 4_000_000).get("cwd") == str(Path.cwd()):
                return folder
    except OSError:
        pass

def print_tools(folder, previous):
    path = folder / (folder.name + ".messages.json")
    try:
        stamp = path.stat().st_mtime_ns
    except OSError:
        return previous
    if stamp == previous[0]:
        return previous
    messages = load(path, 32_000_000).get("messages")
    if not isinstance(messages, list):
        return previous
    count = 0
    for message in messages:
        for item in message.get("content", []) if isinstance(message, dict) else []:
            if isinstance(item, dict) and item.get("type") in ("tool_use", "tool_result"):
                count += 1
                if count > previous[1]:
                    print(clock(message.get("ts")), "Cline", item["type"], label(item.get("name")))
    return stamp, max(count, previous[1])

print("Attempt", dispatch, "·", agent)
offset = 0
marker = folder = None
previous = (None, 0)
deadline = time.monotonic() + 15
while True:
    finished = False
    try:
        with (directory / "events.jsonl").open("rb") as stream:
            stream.seek(offset)
            for raw in stream:
                if not raw.endswith(b"\n"):
                    break
                offset += len(raw)
                try:
                    event = json.loads(raw)
                except ValueError:
                    continue
                if event.get("id") != dispatch:
                    continue
                kind = label(event.get("kind"))
                detail = ""
                if kind == "worker.finished":
                    finished = True
                    detail = label(event.get("text"))
                elif kind in ("cline.session", "acceptance.finished"):
                    try:
                        data = json.loads(event.get("text") or "{}")
                    except (TypeError, ValueError):
                        data = {}
                    if isinstance(data, dict):
                        if kind == "cline.session" and re.fullmatch(r"[a-f0-9]{32}", str(data.get("marker"))):
                            marker = data["marker"]
                        elif kind == "acceptance.finished" and isinstance(data.get("exitCode"), int):
                            detail = "exit " + str(data["exitCode"])
                print(clock(event.get("at")), kind, detail)
    except FileNotFoundError:
        pass
    archived = finished or (directory / "result.json").is_file() or mode == "saved"
    if agent == "cline" and folder is None:
        if archived:
            folder = receipt_session()
        if folder is None and (marker or not archived):
            start_file = directory / "started.json"
            start = load(start_file, 4096)
            marker = marker or worker_marker(start)
            if marker and start:
                folder = find_session(marker, int(start_file.stat().st_mtime * 1000))
    if folder:
        previous = print_tools(folder, previous)
    if archived:
        if not offset:
            print("No recorded worker events.")
        break
    if time.monotonic() > deadline:
        start = load(directory / "started.json", 4096)
        try:
            if not start or start.get("id") != dispatch:
                raise ProcessLookupError
            os.kill(start["pid"], 0)
        except ProcessLookupError:
            print("Worker is offline. Showing saved events.")
            break
    time.sleep(1)
`

export function attemptCommand(dispatch: string, running: boolean, cline: boolean): string {
  if (!/^[\w-]{1,160}$/.test(dispatch)) throw new Error('Invalid attempt ID')
  const payload = deflateSync(reader).toString('base64')
  return `python3 -u -c 'import base64,zlib;exec(zlib.decompress(base64.b64decode("${payload}")))' ${dispatch} ${running ? 'follow' : 'saved'} ${cline ? 'cline' : 'executor'}`
}
