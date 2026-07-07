import base64
import json
import os
import shutil
import time
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import RLock
from urllib.parse import parse_qs, urlparse

PORT = int(os.getenv("USER_RUNTIME_PORT", "7070"))
ROOT = Path(os.getenv("USER_RUNTIME_ROOT", "/home/agent"))
USER_ID = os.getenv("AGENT_PLATFORM_USER_ID", "unknown")
STATE_PATH = ROOT / ".runtime" / "host" / "state.json"

CAPABILITIES = {
    "streamingDeltas": True,
    "reasoning": True,
    "tools": True,
    "toolApproval": True,
    "alwaysApprove": True,
    "followUpQueue": True,
    "steer": False,
    "compaction": True,
    "rollback": True,
    "sessionTree": True,
    "skills": True,
    "mcp": True,
    "modelSwitch": True,
    "providerSwitch": True,
    "reconnect": True,
    "attachments": False,
}

lock = RLock()


def now_ms() -> int:
    return int(time.time() * 1000)


def new_id(prefix: str) -> str:
    return f"{prefix}_{uuid.uuid4().hex[:12]}"


def ensure_layout() -> None:
    for name in ["workspaces", "uploads", "downloads", ".runtime/host", ".runtime/agent-core/sessions"]:
        (ROOT / name).mkdir(parents=True, exist_ok=True)


def empty_state() -> dict:
    return {
        "workspaces": {},
        "sessions": {},
        "items": {},
        "events": {},
        "pendingAsks": {},
    }


def load_state() -> dict:
    if not STATE_PATH.exists():
        return empty_state()
    with STATE_PATH.open("r", encoding="utf-8") as handle:
        loaded = json.load(handle)
    state = empty_state()
    state.update(loaded)
    return state


def save_state(state: dict) -> None:
    STATE_PATH.parent.mkdir(parents=True, exist_ok=True)
    tmp = STATE_PATH.with_suffix(".tmp")
    with tmp.open("w", encoding="utf-8") as handle:
        json.dump(state, handle, ensure_ascii=True, indent=2)
    tmp.replace(STATE_PATH)


def list_directory(path: Path) -> list[dict]:
    items = []
    if not path.exists():
        return items
    for child in sorted(path.iterdir(), key=lambda p: p.name.lower()):
        stat = child.stat()
        items.append(
            {
                "name": child.name,
                "type": "directory" if child.is_dir() else "file",
                "size": stat.st_size,
                "modifiedAt": int(stat.st_mtime * 1000),
            }
        )
    return items


def file_entry(path: Path) -> dict:
    stat = path.stat()
    return {
        "name": path.name,
        "type": "directory" if path.is_dir() else "file",
        "size": stat.st_size,
        "modifiedAt": int(stat.st_mtime * 1000),
    }


def runtime_info() -> dict:
    return {
        "contractVersion": "1.0",
        "host": {"version": "0.1.0-mock"},
        "runtimes": [
            {
                "type": "agent-core",
                "displayName": "Agent Core",
                "version": "0.1.0",
                "capabilities": CAPABILITIES,
            }
        ],
    }


def visible_workspace(workspace: dict, state: dict) -> dict:
    session_count = sum(1 for session in state["sessions"].values() if session["workspaceId"] == workspace["workspaceId"])
    return {**workspace, "sessionCount": session_count}


def visible_session(session: dict) -> dict:
    return {
        "sessionId": session["sessionId"],
        "workspaceId": session["workspaceId"],
        "runtimeType": session["runtimeType"],
        "title": session.get("title"),
        "model": session.get("model"),
        "state": session.get("state", "idle"),
        "createdAt": session["createdAt"],
        "updatedAt": session["updatedAt"],
    }


def redact_provider(provider: dict | None) -> dict | None:
    if not provider:
        return None
    redacted = dict(provider)
    api_key = redacted.get("apiKey")
    if isinstance(api_key, str) and api_key:
        redacted["apiKey"] = f"{api_key[:3]}***{api_key[-4:]}" if len(api_key) > 7 else "***"
    return redacted


def append_event(state: dict, session_id: str, event: str, data: dict) -> dict:
    session_events = state["events"].setdefault(session_id, [])
    event_id = str(len(session_events) + 1)
    payload = {**data, "timestamp": now_ms(), "sessionId": session_id}
    frame = {"id": event_id, "event": event, "data": payload}
    session_events.append(frame)
    if len(session_events) > 500:
        del session_events[:-500]
    return frame


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def do_GET(self) -> None:
        parsed = urlparse(self.path)
        parts = [part for part in parsed.path.split("/") if part]
        query = parse_qs(parsed.query)

        try:
            if parts == ["health"]:
                self.send_json(200, {"status": "ok"})
                return

            if parts == ["info"]:
                self.send_json(200, runtime_info())
                return

            if parts == ["files"]:
                rel = query.get("path", [""])[0].strip("/")
                target = safe_path(rel)
                self.send_json(200, {"path": rel, "items": list_directory(target)})
                return

            if parts == ["files", "download"]:
                rel = query.get("path", [""])[0].strip("/")
                target = safe_path(rel)
                if not target.exists() or not target.is_file():
                    self.send_error_json(404, "file_not_found", "File was not found.")
                    return
                self.send_binary(200, target.read_bytes(), "application/octet-stream")
                return

            with lock:
                state = load_state()

                if parts == ["workspaces"]:
                    runtime_filter = query.get("runtimeType", [None])[0]
                    workspaces = [visible_workspace(workspace, state) for workspace in state["workspaces"].values()]
                    if runtime_filter:
                        workspaces = [workspace for workspace in workspaces if workspace["runtimeType"] == runtime_filter]
                    workspaces.sort(key=lambda workspace: workspace["updatedAt"], reverse=True)
                    self.send_json(200, {"workspaces": workspaces})
                    return

                if len(parts) == 2 and parts[0] == "workspaces":
                    workspace = state["workspaces"].get(parts[1])
                    if not workspace:
                        self.send_error_json(404, "workspace_not_found", "Workspace was not found.")
                        return
                    self.send_json(200, visible_workspace(workspace, state))
                    return

                if parts == ["sessions"]:
                    workspace_id = query.get("workspaceId", [None])[0]
                    sessions = [visible_session(session) for session in state["sessions"].values()]
                    if workspace_id:
                        sessions = [session for session in sessions if session["workspaceId"] == workspace_id]
                    sessions.sort(key=lambda session: session["updatedAt"], reverse=True)
                    self.send_json(200, {"sessions": sessions})
                    return

                if len(parts) >= 2 and parts[0] == "sessions":
                    session = state["sessions"].get(parts[1])
                    if not session:
                        self.send_error_json(404, "session_not_found", "Session was not found.")
                        return

                    if len(parts) == 2:
                        self.send_json(200, visible_session(session))
                        return

                    if len(parts) == 3 and parts[2] == "items":
                        items = state["items"].get(session["sessionId"], [])
                        after = query.get("after", [None])[0]
                        limit = min(int(query.get("limit", ["200"])[0]), 1000)
                        start = 0
                        if after:
                            for index, item in enumerate(items):
                                if item["itemId"] == after:
                                    start = index + 1
                                    break
                        page = items[start:start + limit]
                        self.send_json(200, {"items": page, "hasMore": start + limit < len(items)})
                        return

                    if len(parts) == 3 and parts[2] == "stats":
                        self.send_json(200, session.get("stats", empty_stats()))
                        return

                    if len(parts) == 3 and parts[2] == "tree":
                        items = state["items"].get(session["sessionId"], [])
                        nodes = [
                            {
                                "id": item["itemId"],
                                "parentId": None,
                                "kind": item["kind"],
                                "role": item.get("role"),
                                "preview": preview_item(item),
                                "onActivePath": True,
                            }
                            for item in items
                        ]
                        self.send_json(200, {"nodes": nodes, "leafId": nodes[-1]["id"] if nodes else None})
                        return

                    if len(parts) == 3 and parts[2] == "pending-asks":
                        self.send_json(200, {"asks": state["pendingAsks"].get(session["sessionId"], [])})
                        return

            self.send_error_json(404, "not_found", "Endpoint was not found.")
        except Exception as exc:
            self.send_error_json(500, "runtime_error", str(exc))

    def do_POST(self) -> None:
        parsed = urlparse(self.path)
        parts = [part for part in parsed.path.split("/") if part]
        query = parse_qs(parsed.query)

        try:
            body = self.read_json_body()

            if parts == ["files", "folder"]:
                rel = str(body.get("path") or "").strip("/")
                target = safe_path(rel)
                target.mkdir(parents=True, exist_ok=True)
                self.send_json(201, file_entry(target))
                return

            if parts == ["files", "upload"]:
                directory_rel = str(body.get("path") or "").strip("/")
                name = safe_file_name(str(body.get("name") or ""))
                target = safe_path("/".join(part for part in [directory_rel, name] if part))
                target.parent.mkdir(parents=True, exist_ok=True)
                content = body.get("contentBase64")
                if not isinstance(content, str):
                    self.send_error_json(422, "invalid_request", "contentBase64 is required.")
                    return
                target.write_bytes(base64.b64decode(content))
                self.send_json(201, file_entry(target))
                return

            with lock:
                state = load_state()

                if parts == ["workspaces"]:
                    name = str(body.get("name") or "Untitled Workspace").strip()
                    runtime_type = str(body.get("runtimeType") or "").strip()
                    if runtime_type not in [runtime["type"] for runtime in runtime_info()["runtimes"]]:
                        self.send_error_json(422, "invalid_request", "runtimeType is not available.")
                        return
                    workspace_id = new_id("ws")
                    timestamp = now_ms()
                    workspace = {
                        "workspaceId": workspace_id,
                        "name": name,
                        "runtimeType": runtime_type,
                        "path": f"workspaces/{workspace_id}",
                        "createdAt": timestamp,
                        "updatedAt": timestamp,
                    }
                    (ROOT / workspace["path"]).mkdir(parents=True, exist_ok=True)
                    state["workspaces"][workspace_id] = workspace
                    save_state(state)
                    self.send_json(201, visible_workspace(workspace, state))
                    return

                if parts == ["sessions"]:
                    workspace_id = str(body.get("workspaceId") or "")
                    workspace = state["workspaces"].get(workspace_id)
                    if not workspace:
                        self.send_error_json(422, "invalid_request", "workspaceId is required.")
                        return
                    session_id = new_id("sess")
                    timestamp = now_ms()
                    config = body.get("config") if isinstance(body.get("config"), dict) else {}
                    session = {
                        "sessionId": session_id,
                        "workspaceId": workspace_id,
                        "runtimeType": workspace["runtimeType"],
                        "title": None,
                        "model": config.get("model") or "mock-agent-core",
                        "provider": redact_provider(config.get("provider")) if isinstance(config.get("provider"), dict) else None,
                        "state": "idle",
                        "createdAt": timestamp,
                        "updatedAt": timestamp,
                        "stats": empty_stats(),
                    }
                    state["sessions"][session_id] = session
                    state["items"][session_id] = []
                    state["events"][session_id] = []
                    state["pendingAsks"][session_id] = []
                    save_state(state)
                    self.send_json(201, visible_session(session))
                    return

                if len(parts) == 3 and parts[0] == "sessions" and parts[2] == "chat":
                    session = state["sessions"].get(parts[1])
                    if not session:
                        self.send_error_json(404, "session_not_found", "Session was not found.")
                        return
                    if session.get("state") == "busy":
                        self.send_json(202, {"queued": True, "position": 1})
                        return
                    frames = build_chat_turn(state, session, str(body.get("message") or ""))
                    save_state(state)
                    self.send_sse(frames)
                    return

                if len(parts) == 3 and parts[0] == "sessions":
                    session = state["sessions"].get(parts[1])
                    if not session:
                        self.send_error_json(404, "session_not_found", "Session was not found.")
                        return

                    if parts[2] == "abort":
                        was_busy = session.get("state") in ["busy", "waiting_ask"]
                        session["state"] = "idle"
                        session["updatedAt"] = now_ms()
                        state["pendingAsks"][session["sessionId"]] = []
                        save_state(state)
                        self.send_json(200, {"aborted": was_busy})
                        return

                    if parts[2] == "respond":
                        asks = state["pendingAsks"].get(session["sessionId"], [])
                        ask_id = body.get("askId")
                        if not any(ask.get("askId") == ask_id for ask in asks):
                            self.send_error_json(409, "busy", "Ask does not exist or has already been answered.")
                            return
                        state["pendingAsks"][session["sessionId"]] = [ask for ask in asks if ask.get("askId") != ask_id]
                        append_event(state, session["sessionId"], "ask.resolved", {"askId": ask_id})
                        session["state"] = "idle"
                        session["updatedAt"] = now_ms()
                        save_state(state)
                        self.send_json(200, {})
                        return

                    if parts[2] == "reconnect":
                        if session.get("state") == "idle":
                            self.send_empty(204)
                            return
                        last_event_id = int(self.headers.get("Last-Event-ID", "0") or "0")
                        frames = [
                            frame for frame in state["events"].get(session["sessionId"], [])
                            if int(frame["id"]) > last_event_id
                        ]
                        self.send_sse(frames)
                        return

                    if parts[2] == "rollback":
                        self.send_json(200, {"rolledBack": True, "nodeId": body.get("nodeId")})
                        return

                    if parts[2] == "compact":
                        frames = [
                            append_event(state, session["sessionId"], "compaction.started", {"trigger": "manual"}),
                            append_event(state, session["sessionId"], "compaction.completed", {"trigger": "manual", "ok": True}),
                        ]
                        session["updatedAt"] = now_ms()
                        save_state(state)
                        self.send_json(200, {"compacted": True, "events": frames})
                        return

            self.send_error_json(404, "not_found", "Endpoint was not found.")
        except json.JSONDecodeError:
            self.send_error_json(422, "invalid_request", "Request body must be valid JSON.")
        except Exception as exc:
            self.send_error_json(500, "runtime_error", str(exc))

    def do_PUT(self) -> None:
        parsed = urlparse(self.path)
        parts = [part for part in parsed.path.split("/") if part]

        try:
            body = self.read_json_body()
            if parts == ["files", "rename"]:
                rel = str(body.get("path") or "").strip("/")
                name = safe_file_name(str(body.get("name") or ""))
                target = safe_path(rel)
                if not target.exists():
                    self.send_error_json(404, "file_not_found", "Path was not found.")
                    return
                parent = str(Path(rel).parent)
                parent_rel = "" if parent == "." else parent
                destination = safe_path("/".join(part for part in [parent_rel, name] if part))
                if destination.exists():
                    self.send_error_json(409, "file_exists", "Destination already exists.")
                    return
                target.rename(destination)
                self.send_json(200, file_entry(destination))
                return

            with lock:
                state = load_state()
                if len(parts) == 3 and parts[0] == "sessions" and parts[2] == "config":
                    session = state["sessions"].get(parts[1])
                    if not session:
                        self.send_error_json(404, "session_not_found", "Session was not found.")
                        return
                    if "model" in body:
                        session["model"] = body["model"]
                    if isinstance(body.get("provider"), dict):
                        session["provider"] = redact_provider(body["provider"])
                    session["updatedAt"] = now_ms()
                    save_state(state)
                    self.send_json(200, {
                        "model": session.get("model"),
                        "provider": session.get("provider"),
                    })
                    return
            self.send_error_json(404, "not_found", "Endpoint was not found.")
        except json.JSONDecodeError:
            self.send_error_json(422, "invalid_request", "Request body must be valid JSON.")
        except Exception as exc:
            self.send_error_json(500, "runtime_error", str(exc))

    def do_DELETE(self) -> None:
        parsed = urlparse(self.path)
        parts = [part for part in parsed.path.split("/") if part]
        query = parse_qs(parsed.query)

        try:
            if parts == ["files"]:
                rel = query.get("path", [""])[0].strip("/")
                target = safe_path(rel)
                if target == ROOT:
                    self.send_error_json(422, "invalid_request", "Cannot delete the user runtime root.")
                    return
                if not target.exists():
                    self.send_json(200, {"deleted": False})
                    return
                if target.is_dir():
                    shutil.rmtree(target)
                else:
                    target.unlink()
                self.send_json(200, {"deleted": True})
                return

            with lock:
                state = load_state()
                if len(parts) == 2 and parts[0] == "workspaces":
                    workspace_id = parts[1]
                    workspace = state["workspaces"].get(workspace_id)
                    if not workspace:
                        self.send_error_json(404, "workspace_not_found", "Workspace was not found.")
                        return
                    related_sessions = [
                        session_id
                        for session_id, session in state["sessions"].items()
                        if session["workspaceId"] == workspace_id
                    ]
                    force = query.get("force", ["false"])[0].lower() == "true"
                    if related_sessions and not force:
                        self.send_error_json(409, "workspace_not_empty", "Workspace still has sessions.")
                        return
                    for session_id in related_sessions:
                        state["sessions"].pop(session_id, None)
                        state["items"].pop(session_id, None)
                        state["events"].pop(session_id, None)
                        state["pendingAsks"].pop(session_id, None)
                    state["workspaces"].pop(workspace_id, None)
                    shutil.rmtree(ROOT / workspace["path"], ignore_errors=True)
                    save_state(state)
                    self.send_json(200, {"deleted": True})
                    return

                if len(parts) == 2 and parts[0] == "sessions":
                    session_id = parts[1]
                    if session_id not in state["sessions"]:
                        self.send_error_json(404, "session_not_found", "Session was not found.")
                        return
                    state["sessions"].pop(session_id, None)
                    state["items"].pop(session_id, None)
                    state["events"].pop(session_id, None)
                    state["pendingAsks"].pop(session_id, None)
                    save_state(state)
                    self.send_json(200, {"deleted": True})
                    return

            self.send_error_json(404, "not_found", "Endpoint was not found.")
        except Exception as exc:
            self.send_error_json(500, "runtime_error", str(exc))

    def log_message(self, fmt: str, *args) -> None:
        print(f"[runtime-host] {self.address_string()} - {fmt % args}", flush=True)

    def read_json_body(self) -> dict:
        length = int(self.headers.get("content-length", "0") or "0")
        if length == 0:
            return {}
        raw = self.rfile.read(length).decode("utf-8")
        if not raw.strip():
            return {}
        payload = json.loads(raw)
        if not isinstance(payload, dict):
            raise json.JSONDecodeError("Expected JSON object", raw, 0)
        return payload

    def send_empty(self, status: int) -> None:
        self.send_response(status)
        self.send_header("content-length", "0")
        self.end_headers()

    def send_json(self, status: int, payload: dict) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("content-type", "application/json; charset=utf-8")
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def send_binary(self, status: int, body: bytes, content_type: str) -> None:
        self.send_response(status)
        self.send_header("content-type", content_type)
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def send_error_json(self, status: int, code: str, message: str) -> None:
        self.send_json(status, {"error": {"code": code, "message": message}})

    def send_sse(self, frames: list[dict]) -> None:
        self.send_response(200)
        self.send_header("content-type", "text/event-stream; charset=utf-8")
        self.send_header("cache-control", "no-cache")
        self.send_header("connection", "close")
        self.end_headers()
        for frame in frames:
            payload = json.dumps(frame["data"], ensure_ascii=False)
            block = f"id: {frame['id']}\nevent: {frame['event']}\ndata: {payload}\n\n"
            self.wfile.write(block.encode("utf-8"))
            self.wfile.flush()
            time.sleep(0.05)


def build_chat_turn(state: dict, session: dict, message: str) -> list[dict]:
    session_id = session["sessionId"]
    items = state["items"].setdefault(session_id, [])
    turn_id = new_id("turn")
    timestamp = now_ms()

    session["state"] = "busy"
    session["updatedAt"] = timestamp

    user_item = {
        "itemId": new_id("item"),
        "kind": "message",
        "role": "user",
        "status": "completed",
        "parentItemId": None,
        "content": [{"type": "text", "text": message}],
    }
    assistant_item_id = new_id("item")
    assistant_text = f"Mock Agent Core received: {message or '(empty message)'}"
    assistant_item_started = {
        "itemId": assistant_item_id,
        "kind": "message",
        "role": "assistant",
        "status": "in_progress",
        "parentItemId": None,
        "content": [],
    }
    assistant_item_completed = {
        **assistant_item_started,
        "status": "completed",
        "content": [{"type": "text", "text": assistant_text}],
    }

    frames = [
        append_event(state, session_id, "turn.started", {"turnId": turn_id}),
        append_event(state, session_id, "item.completed", {"turnId": turn_id, "item": user_item}),
        append_event(state, session_id, "item.started", {"turnId": turn_id, "item": assistant_item_started}),
    ]
    for chunk in chunk_text(assistant_text, 14):
        frames.append(
            append_event(
                state,
                session_id,
                "item.delta",
                {"itemId": assistant_item_id, "delta": {"type": "text", "text": chunk}},
            )
        )
    frames.extend(
        [
            append_event(state, session_id, "item.completed", {"turnId": turn_id, "item": assistant_item_completed}),
            append_event(
                state,
                session_id,
                "turn.completed",
                {
                    "turnId": turn_id,
                    "stopReason": "completed",
                    "stats": {
                        "durationMs": 250,
                        "inputTokens": max(1, len(message.split())),
                        "outputTokens": max(1, len(assistant_text.split())),
                        "totalTokens": max(2, len(message.split()) + len(assistant_text.split())),
                    },
                },
            ),
        ]
    )

    items.extend([user_item, assistant_item_completed])
    session["title"] = session.get("title") or (message[:40] if message else "Mock conversation")
    session["state"] = "idle"
    session["updatedAt"] = now_ms()
    session["stats"] = accumulate_stats(session.get("stats", empty_stats()), message, assistant_text)
    return frames


def chunk_text(text: str, size: int) -> list[str]:
    return [text[index:index + size] for index in range(0, len(text), size)] or [""]


def preview_item(item: dict) -> str:
    parts = item.get("content", [])
    for part in parts:
        if part.get("type") in ["text", "reasoning"]:
            return str(part.get("text", ""))[:80]
        if part.get("type") == "tool_call":
            return f"tool: {part.get('name', '')}"
    return item.get("kind", "")


def empty_stats() -> dict:
    return {
        "turnCount": 0,
        "usage": {
            "inputTokens": 0,
            "outputTokens": 0,
            "totalTokens": 0,
        },
    }


def accumulate_stats(stats: dict, message: str, response: str) -> dict:
    usage = stats.setdefault("usage", {})
    input_tokens = max(1, len(message.split()))
    output_tokens = max(1, len(response.split()))
    usage["inputTokens"] = int(usage.get("inputTokens", 0)) + input_tokens
    usage["outputTokens"] = int(usage.get("outputTokens", 0)) + output_tokens
    usage["totalTokens"] = int(usage.get("totalTokens", 0)) + input_tokens + output_tokens
    stats["turnCount"] = int(stats.get("turnCount", 0)) + 1
    return stats


def safe_path(relative_path: str) -> Path:
    target = (ROOT / relative_path).resolve()
    root = ROOT.resolve()
    if target != root and root not in target.parents:
        raise ValueError("Path escapes the user runtime root.")
    return target


def safe_file_name(name: str) -> str:
    cleaned = name.strip()
    if not cleaned or cleaned in [".", ".."] or "/" in cleaned or "\\" in cleaned:
        raise ValueError("Invalid file name.")
    return cleaned


ensure_layout()
with lock:
    save_state(load_state())

server = ThreadingHTTPServer(("0.0.0.0", PORT), Handler)
print(f"mock Runtime Host v1 listening on {PORT} for user {USER_ID}", flush=True)
server.serve_forever()
