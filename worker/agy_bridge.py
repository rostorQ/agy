#!/usr/bin/env python3
"""Local Agy Bridge Worker for Agy Hub.

Runs in the environment where `agy` CLI is installed and authenticated.
Uses Python standard library only (zero external dependencies).
"""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
import json
import mimetypes
import os
import re
import shutil
import signal
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from pathlib import Path
from typing import Any

HUB_URL = os.environ.get("AGY_HUB_URL", "http://127.0.0.1:7683").rstrip("/")
WORKER_TOKEN = os.environ.get("AGY_WORKER_TOKEN", "").strip()
WORKER_ID = os.environ.get("AGY_WORKER_ID", "agy-1").strip() or "agy-1"
WORKER_NAME = os.environ.get("AGY_WORKER_NAME", WORKER_ID).strip() or WORKER_ID
WORKER_DESC = os.environ.get("AGY_WORKER_DESC", "").strip()
AGY_BIN = os.environ.get("AGY_CLI_BIN", "agy").strip() or "agy"
AGY_MODEL = os.environ.get("AGY_MODEL", "").strip()
AGY_WORKDIR = os.environ.get("AGY_WORKDIR", "/workspace").strip() or "/workspace"
WORK_DIR = (
    os.environ.get("WORKSPACE_WORK_DIR")
    or os.environ.get("WORKSPACE_ARTIFACTS_DIR")
    or "/workspace/_work"
).strip()
UPLOAD_ARTIFACTS_ENV = os.environ.get("AGY_UPLOAD_ARTIFACTS", "auto").strip().lower()
SCAN_WORKDIR_ARTIFACTS = os.environ.get("AGY_SCAN_WORKDIR_ARTIFACTS", "true").strip().lower() not in (
    "0",
    "false",
    "no",
)
AUTO_APPROVE = os.environ.get("AGY_AUTO_APPROVE", "false").strip().lower() in ("1", "true", "yes")
POLL_INTERVAL = float(os.environ.get("AGY_POLL_INTERVAL", "2.5"))
JOB_TIMEOUT = int(os.environ.get("AGY_JOB_TIMEOUT", "1800"))
MAX_ARTIFACT_UPLOAD_BYTES = 25 * 1024 * 1024
HUB_BUSY_FILE = Path("/tmp/agy-hub-busy.json")

_stop_event = threading.Event()
_detected_resume_flag: str | None = None
_detected_approve_flag: str | None = None


def _set_hub_busy(busy: bool) -> None:
    try:
        if busy:
            HUB_BUSY_FILE.write_text(
                json.dumps({"busy": True, "pid": os.getpid(), "updated_at": int(time.time() * 1000)}),
                encoding="utf-8",
            )
        elif HUB_BUSY_FILE.exists():
            HUB_BUSY_FILE.unlink()
    except OSError:
        pass


def _get_approve_flag() -> str:
    global _detected_approve_flag
    if _detected_approve_flag is not None:
        return _detected_approve_flag
    flag = "--dangerously-skip-permissions"
    try:
        res = subprocess.run([AGY_BIN, "--help"], capture_output=True, text=True, timeout=5)
        help_text = (res.stdout or "") + "\n" + (res.stderr or "")
        for candidate in ("--dangerously-skip-permissions", "--yolo"):
            if candidate in help_text:
                flag = candidate
                break
    except Exception:
        pass
    _detected_approve_flag = flag
    return flag


def _get_resume_flag() -> str:
    global _detected_resume_flag
    if _detected_resume_flag is not None:
        return _detected_resume_flag
    flag = "--conversation"
    try:
        res = subprocess.run(
            [AGY_BIN, "--help"],
            capture_output=True,
            text=True,
            timeout=5,
        )
        help_text = (res.stdout or "") + "\n" + (res.stderr or "")
        for candidate in ("--conversation", "--resume", "--session-id"):
            if candidate in help_text:
                flag = candidate
                break
    except Exception:
        pass
    _detected_resume_flag = flag
    return flag


def _extract_error_from_event(obj: dict[str, Any]) -> str | None:
    event_type = str(obj.get("type") or obj.get("event") or "").lower()
    if event_type == "error":
        err = obj.get("error") or obj.get("message") or obj.get("detail")
        if isinstance(err, dict):
            return str(err.get("message") or err.get("error") or err)
        if err:
            return str(err)
    if isinstance(obj.get("error"), str) and obj["error"].strip():
        return obj["error"].strip()
    if isinstance(obj.get("error"), dict):
        msg = obj["error"].get("message") or obj["error"].get("error")
        if isinstance(msg, str) and msg.strip():
            return msg.strip()
    res = obj.get("result")
    if isinstance(res, dict):
        status_str = str(res.get("status") or "").upper()
        err = res.get("error") or res.get("error_message")
        if isinstance(err, dict):
            err = err.get("message") or err.get("error")
        if isinstance(err, str) and err.strip():
            return err.strip()
        if status_str in ("ERROR", "FAILED", "FAILURE"):
            return str(res.get("message") or f"agy status={status_str}")
    return None


def _is_remote_hub() -> bool:
    if UPLOAD_ARTIFACTS_ENV in ("1", "true", "yes"):
        return True
    if UPLOAD_ARTIFACTS_ENV in ("0", "false", "no"):
        return False
    parsed = urllib.parse.urlparse(HUB_URL)
    host = (parsed.hostname or "").lower()
    return host not in ("127.0.0.1", "localhost", "::1")


def _log(msg: str) -> None:
    ts = time.strftime("%Y-%m-%d %H:%M:%S")
    print(f"[{ts}] [agy-bridge:{WORKER_ID}] {msg}", flush=True)


def _api_request(method: str, path: str, body: dict[str, Any] | None = None) -> dict[str, Any]:
    url = f"{HUB_URL}{path}"
    data = json.dumps(body, ensure_ascii=False).encode("utf-8") if body is not None else None
    req = urllib.request.Request(
        url,
        data=data,
        method=method,
        headers={
            "Authorization": f"Bearer {WORKER_TOKEN}",
            "Content-Type": "application/json",
            "User-Agent": "agy-hub-bridge/1.0",
        },
    )
    with urllib.request.urlopen(req, timeout=20) as resp:
        raw = resp.read().decode("utf-8")
        return json.loads(raw) if raw else {}


def _extract_text_from_value(val: Any) -> str | None:
    if isinstance(val, str):
        return val if val.strip() else None
    if isinstance(val, list):
        parts: list[str] = []
        for item in val:
            if isinstance(item, str):
                parts.append(item)
            elif isinstance(item, dict):
                txt = (
                    item.get("text")
                    or item.get("content")
                    or item.get("response")
                    or item.get("output")
                )
                if isinstance(txt, str):
                    parts.append(txt)
        joined = "".join(parts)
        return joined if joined.strip() else None
    if isinstance(val, dict):
        for key in (
            "response",
            "text",
            "output",
            "content",
            "result",
            "markdown",
            "final_response",
            "message",
        ):
            if key in val:
                extracted = _extract_text_from_value(val[key])
                if extracted:
                    return extracted
        if "structured_output" in val and val["structured_output"] is not None:
            try:
                return "```json\n" + json.dumps(
                    val["structured_output"], ensure_ascii=False, indent=2
                ) + "\n```"
            except Exception:
                return str(val["structured_output"])
    return None


def _extract_conv_id(obj: dict[str, Any]) -> str | None:
    for key in ("conversation_id", "conversationId", "session_id", "sessionId"):
        val = obj.get(key)
        if isinstance(val, str) and val.strip():
            return val.strip()
    for nested_key in ("init", "result", "step_update", "message", "data", "payload"):
        nested = obj.get(nested_key)
        if isinstance(nested, dict):
            for key in ("conversation_id", "conversationId", "session_id", "sessionId"):
                val = nested.get(key)
                if isinstance(val, str) and val.strip():
                    return val.strip()
    return None


def _extract_stream_event(obj: dict[str, Any]) -> tuple[str | None, str | None, str | None]:
    """Returns (conversation_id, delta_text, final_text) from a stream-json event."""
    conv_id = _extract_conv_id(obj)
    event_type = str(obj.get("type") or obj.get("event") or "").lower()

    # Ignore echoed user/system prompt events
    role = str(obj.get("role") or "").lower()
    if role in ("user", "system"):
        return conv_id, None, None

    # Incremental text delta formats
    if isinstance(obj.get("text_delta"), str) and obj["text_delta"]:
        return conv_id, obj["text_delta"], None
    if isinstance(obj.get("delta"), str) and obj["delta"]:
        return conv_id, obj["delta"], None
    if isinstance(obj.get("delta"), dict):
        delta_txt = obj["delta"].get("text") or obj["delta"].get("content")
        if isinstance(delta_txt, str) and delta_txt:
            return conv_id, delta_txt, None

    # Streaming chunk flag: {"type": "message", "role": "assistant", "content": "...", "delta": true}
    if obj.get("delta") is True:
        chunk_txt = obj.get("content") or obj.get("text") or obj.get("response")
        if isinstance(chunk_txt, str) and chunk_txt:
            return conv_id, chunk_txt, None

    if event_type in ("text", "content", "token", "assistant_delta", "message_delta", "text_delta"):
        text = obj.get("text") or obj.get("content")
        if isinstance(text, str) and text:
            return conv_id, text, None

    # Antigravity CLI terminal result envelope:
    # {"event": "result", "result": {"conversation_id": "...", "status": "SUCCESS", "response": "..."}}
    if event_type in ("result", "final", "done", "complete", "assistant", "message"):
        for key in ("result", "response", "text", "content", "output", "data", "payload"):
            if key in obj:
                extracted = _extract_text_from_value(obj[key])
                if extracted:
                    return conv_id, None, extracted

    # Step updates may carry incremental assistant text/response (ignore raw tool output)
    if event_type == "step_update" and isinstance(obj.get("step_update"), dict):
        su = obj["step_update"]
        if isinstance(su.get("text_delta"), str) and su["text_delta"]:
            return conv_id, su["text_delta"], None
        if isinstance(su.get("delta"), str) and su["delta"]:
            return conv_id, su["delta"], None
        for key in ("response", "text", "markdown", "final_response"):
            if key in su:
                partial = _extract_text_from_value(su[key])
                if partial:
                    return conv_id, None, partial

    # Nested message object (e.g. {"message": {"role": "assistant", "content": ...}})
    if isinstance(obj.get("message"), dict):
        msg = obj["message"]
        msg_role = str(msg.get("role") or "").lower()
        if msg_role not in ("user", "system"):
            extracted = _extract_text_from_value(msg)
            if extracted:
                return conv_id, None, extracted

    # Top-level result dict without explicit event_type
    if isinstance(obj.get("result"), dict):
        extracted = _extract_text_from_value(obj["result"])
        if extracted:
            return conv_id, None, extracted

    return conv_id, None, None


def _download_remote_upload(filename: str) -> str | None:
    safe_name = Path(filename).name
    if not safe_name:
        return None
    local_dir = Path(WORK_DIR or (Path(AGY_WORKDIR) / "_work"))
    local_dir.mkdir(parents=True, exist_ok=True)
    dest = local_dir / safe_name

    url = f"{HUB_URL}/api/files/worker/upload/{urllib.parse.quote(safe_name)}"
    req = urllib.request.Request(
        url,
        method="GET",
        headers={
            "Authorization": f"Bearer {WORKER_TOKEN}",
            "User-Agent": "agy-hub-bridge/1.0",
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=30) as resp:
            dest.write_bytes(resp.read())
        return str(dest)
    except Exception as exc:
        _log(f"Failed to download remote attachment {safe_name}: {exc}")
        return None


def _upload_remote_artifact(path: Path, mime_type: str) -> dict[str, str] | None:
    try:
        size = path.stat().st_size
        if size > MAX_ARTIFACT_UPLOAD_BYTES:
            _log(f"Skipping artifact {path.name} (>25MB)")
            return None
        file_bytes = path.read_bytes()
    except OSError as exc:
        _log(f"Cannot read artifact {path}: {exc}")
        return None

    boundary = f"----AgyBridge{uuid.uuid4().hex}"
    parts: list[bytes] = []
    parts.append(
        (
            f"--{boundary}\r\n"
            f'Content-Disposition: form-data; name="worker_id"\r\n\r\n'
            f"{WORKER_ID}\r\n"
        ).encode("utf-8")
    )
    parts.append(
        (
            f"--{boundary}\r\n"
            f'Content-Disposition: form-data; name="file"; filename="{path.name}"\r\n'
            f"Content-Type: {mime_type}\r\n\r\n"
        ).encode("utf-8")
    )
    parts.append(file_bytes)
    parts.append(f"\r\n--{boundary}--\r\n".encode("utf-8"))
    body = b"".join(parts)

    req = urllib.request.Request(
        f"{HUB_URL}/api/files/worker/artifact",
        data=body,
        method="POST",
        headers={
            "Authorization": f"Bearer {WORKER_TOKEN}",
            "Content-Type": f"multipart/form-data; boundary={boundary}",
            "User-Agent": "agy-hub-bridge/1.0",
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=60) as resp:
            data = json.loads(resp.read().decode("utf-8"))
            return {
                "name": str(data.get("name") or path.name),
                "url": str(data.get("url") or ""),
                "mime_type": str(data.get("mime_type") or mime_type),
            }
    except Exception as exc:
        _log(f"Failed to upload remote artifact {path.name}: {exc}")
        return None


def _build_prompt(job: dict[str, Any]) -> str:
    prompt = str(job.get("prompt") or "").strip()
    attachments = job.get("attachments") or []
    if attachments:
        lines = ["\n\n[첨부 파일 경로]"]
        for att in attachments:
            saved_path = str(att.get("saved_path") or att.get("path") or "")
            name = str(att.get("name") or "file")
            if saved_path and Path(saved_path).is_file():
                lines.append(f"- {name}: {saved_path}")
            else:
                downloaded = _download_remote_upload(name)
                if downloaded:
                    lines.append(f"- {name}: {downloaded}")
        if len(lines) > 1:
            prompt += "\n".join(lines)
    return prompt


_SKIP_WORKDIR_NAMES = {
    ".git",
    ".venv",
    "venv",
    "node_modules",
    "__pycache__",
    "_work",
    "_uploads",
    "_artifacts",
    "dist",
    "build",
    "data",
}

_WORKDIR_ARTIFACT_EXTS = {
    ".html",
    ".htm",
    ".md",
    ".markdown",
    ".pdf",
    ".png",
    ".jpg",
    ".jpeg",
    ".webp",
    ".gif",
    ".svg",
    ".csv",
    ".tsv",
    ".json",
    ".txt",
    ".xml",
    ".zip",
    ".xlsx",
    ".docx",
    ".pptx",
}


def _collect_new_artifacts(since_epoch: float) -> list[dict[str, str]]:
    found: list[tuple[float, Path, str, bool]] = []  # (mtime, path, mime_type, from_work_dir)
    seen_resolved: set[Path] = set()

    work_base = Path(WORK_DIR).resolve() if WORK_DIR else None
    if work_base and work_base.is_dir():
        for path in work_base.rglob("*"):
            if not path.is_file():
                continue
            if any(part.startswith(".") for part in path.relative_to(work_base).parts):
                continue
            try:
                mtime = path.stat().st_mtime
            except OSError:
                continue
            if mtime >= since_epoch - 1.0:
                mime_type = mimetypes.guess_type(path.name)[0] or "application/octet-stream"
                rp = path.resolve()
                seen_resolved.add(rp)
                found.append((mtime, path, mime_type, True))

    # Also scan AGY_WORKDIR (shallow, depth <= 2) for newly created output files (e.g. .html, .md, .png, .pdf)
    workdir_base = Path(AGY_WORKDIR).resolve() if AGY_WORKDIR else None
    if SCAN_WORKDIR_ARTIFACTS and workdir_base and workdir_base.is_dir() and workdir_base != work_base:
        for root_str, dirs, files in os.walk(workdir_base):
            root_path = Path(root_str)
            rel_parts = root_path.relative_to(workdir_base).parts
            if len(rel_parts) >= 2:
                dirs[:] = []
            else:
                dirs[:] = [
                    d for d in dirs if not d.startswith(".") and d not in _SKIP_WORKDIR_NAMES
                ]
            for fname in files:
                if fname.startswith(".") or fname.lower().startswith(".env"):
                    continue
                ext = Path(fname).suffix.lower()
                if ext not in _WORKDIR_ARTIFACT_EXTS:
                    continue
                fpath = root_path / fname
                rp = fpath.resolve()
                if rp in seen_resolved:
                    continue
                try:
                    st = fpath.stat()
                except OSError:
                    continue
                if st.st_mtime >= since_epoch - 1.0 and st.st_size <= MAX_ARTIFACT_UPLOAD_BYTES:
                    mime_type = mimetypes.guess_type(fname)[0] or "application/octet-stream"
                    seen_resolved.add(rp)
                    found.append((st.st_mtime, fpath, mime_type, False))

    found.sort(key=lambda item: item[0], reverse=True)
    remote_mode = _is_remote_hub()
    results: list[dict[str, str]] = []
    for _, path, mime_type, from_work_dir in found[:10]:
        if remote_mode:
            uploaded = _upload_remote_artifact(path, mime_type)
            if uploaded and uploaded.get("url"):
                results.append(uploaded)
        elif work_base:
            if from_work_dir:
                rel = path.relative_to(work_base).as_posix()
            else:
                # Mirror newly created workdir output into WORK_DIR (_work) so Hub container sees it
                try:
                    work_base.mkdir(parents=True, exist_ok=True)
                    dest = work_base / path.name
                    shutil.copy2(path, dest)
                    rel = dest.relative_to(work_base).as_posix()
                except OSError as exc:
                    _log(f"Failed to copy workdir artifact {path.name}: {exc}")
                    continue
            quoted_rel = urllib.parse.quote(rel, safe="/")
            results.append(
                {
                    "name": path.name,
                    "url": f"/api/files/artifact/{quoted_rel}",
                    "mime_type": mime_type,
                }
            )
    return results


def _run_job(job: dict[str, Any]) -> None:
    job_id = int(job["id"])
    conv_id = str(job.get("conversation_id") or "").strip()
    effective_model = str(job.get("model") or "").strip() or AGY_MODEL
    full_prompt = _build_prompt(job)
    started_epoch = time.time()

    cmd = [AGY_BIN]
    if conv_id:
        cmd.extend([_get_resume_flag(), conv_id])
    if effective_model:
        cmd.extend(["--model", effective_model])
    if AUTO_APPROVE:
        cmd.append(_get_approve_flag())
    cmd.extend(["--output-format", "stream-json", "-p", full_prompt])

    _log(
        f"Starting job #{job_id} (model={effective_model or 'default'}, "
        f"conversation={conv_id or 'new'}, "
        f"resume_flag={_get_resume_flag() if conv_id else '-'})"
    )

    try:
        proc = subprocess.Popen(
            cmd,
            cwd=AGY_WORKDIR,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            bufsize=1,
        )
    except FileNotFoundError:
        err_msg = f"`{AGY_BIN}` 명령어를 찾을 수 없습니다. PATH 또는 AGY_CLI_BIN 환경 변수를 확인하세요."
        _log(f"Job #{job_id} failed: {err_msg}")
        _api_request(
            "POST",
            f"/api/agy/worker/jobs/{job_id}/complete",
            {
                "status": "failed",
                "output_markdown": "",
                "error_text": err_msg,
                "conversation_id": conv_id,
            },
        )
        return

    cancelled = threading.Event()
    timed_out = threading.Event()
    stderr_lines: list[str] = []

    def _read_stderr() -> None:
        assert proc.stderr is not None
        for line in proc.stderr:
            stderr_lines.append(line)

    def _watch_cancel_and_timeout() -> None:
        started = time.monotonic()
        while proc.poll() is None and not _stop_event.is_set():
            if time.monotonic() - started > JOB_TIMEOUT:
                timed_out.set()
                proc.terminate()
                break
            try:
                st = _api_request("GET", f"/api/agy/worker/jobs/{job_id}/status")
                if st.get("status") == "cancelling":
                    cancelled.set()
                    proc.terminate()
                    break
            except Exception:
                pass
            time.sleep(2.0)

    stderr_thread = threading.Thread(target=_read_stderr, daemon=True)
    watch_thread = threading.Thread(target=_watch_cancel_and_timeout, daemon=True)
    stderr_thread.start()
    watch_thread.start()

    chunks: list[str] = []
    final_override: str | None = None
    stream_error: str | None = None
    last_push = 0.0
    detected_conv_id = conv_id
    seen_event_shapes: list[str] = []

    assert proc.stdout is not None
    for raw_line in proc.stdout:
        line = raw_line.rstrip("\r\n")
        if not line:
            continue

        parsed = None
        if line.startswith("{"):
            try:
                parsed = json.loads(line)
            except json.JSONDecodeError:
                parsed = None

        if isinstance(parsed, dict):
            ev_name = str(parsed.get("event") or parsed.get("type") or "?")
            shape = f"{ev_name}:{','.join(sorted(parsed.keys()))}"
            if len(seen_event_shapes) < 12 and (not seen_event_shapes or seen_event_shapes[-1] != shape):
                seen_event_shapes.append(shape)
            ev_err = _extract_error_from_event(parsed)
            if ev_err:
                stream_error = ev_err
            ev_conv, delta, final_text = _extract_stream_event(parsed)
            if ev_conv:
                detected_conv_id = ev_conv
            if delta:
                chunks.append(delta)
            if final_text:
                final_override = final_text
        else:
            chunks.append(line + "\n")

        now = time.monotonic()
        if now - last_push >= 1.5:
            preview = final_override if final_override is not None else "".join(chunks)
            try:
                _api_request(
                    "POST",
                    f"/api/agy/worker/jobs/{job_id}/progress",
                    {
                        "output_markdown": preview,
                        "conversation_id": detected_conv_id or None,
                    },
                )
            except Exception as exc:
                _log(f"Progress push failed for job #{job_id}: {exc}")
            last_push = now

    exit_code = proc.wait()
    stderr_thread.join(timeout=3)

    output_markdown = (
        final_override.strip()
        if final_override is not None and final_override.strip()
        else "".join(chunks).strip()
    )
    stderr_text = "".join(stderr_lines).strip()

    if exit_code == 0 and not output_markdown:
        _log(
            f"Job #{job_id} exited 0 with empty output; "
            f"seen_events={seen_event_shapes} stderr_len={len(stderr_text)}"
        )

    if cancelled.is_set():
        final_status = "cancelled"
        error_text = "사용자가 작업을 취소했습니다."
    elif timed_out.is_set():
        final_status = "failed"
        error_text = f"실행 시간({JOB_TIMEOUT}초)을 초과하여 중단되었습니다."
    elif stream_error and not output_markdown:
        final_status = "failed"
        error_text = stream_error
    elif exit_code == 0:
        final_status = "done"
        error_text = ""
    else:
        final_status = "failed"
        error_text = (
            stream_error
            or stderr_text
            or f"agy 프로세스가 종료 코드 {exit_code}(으)로 실패했습니다."
        )

    new_artifacts = _collect_new_artifacts(started_epoch)

    _log(
        f"Finished job #{job_id} -> status={final_status} "
        f"(conv={detected_conv_id or '-'}, artifacts={len(new_artifacts)})"
    )
    _api_request(
        "POST",
        f"/api/agy/worker/jobs/{job_id}/complete",
        {
            "status": final_status,
            "output_markdown": output_markdown,
            "error_text": error_text,
            "conversation_id": detected_conv_id,
            "attachments": new_artifacts,
        },
    )


def _detect_available_models() -> list[str]:
    """Query `agy models` once at startup to report real available model slugs."""
    try:
        res = subprocess.run(
            [AGY_BIN, "models"],
            capture_output=True,
            text=True,
            timeout=8,
        )
        if res.returncode != 0:
            return []
        raw = (res.stdout or "").strip()
        if not raw:
            return []
        # Handle JSON list output if supported
        if raw.startswith("[") or raw.startswith("{"):
            try:
                data = json.loads(raw)
                items = data if isinstance(data, list) else data.get("models", [])
                out: list[str] = []
                for it in items:
                    if isinstance(it, str) and it.strip():
                        out.append(it.strip())
                    elif isinstance(it, dict):
                        slug = it.get("id") or it.get("name") or it.get("slug") or it.get("model")
                        if isinstance(slug, str) and slug.strip():
                            out.append(slug.strip())
                if out:
                    return list(dict.fromkeys(out))[:50]
            except json.JSONDecodeError:
                pass
        # Parse plain-text table/list lines (take first token that looks like a model id)
        found: list[str] = []
        for line in raw.splitlines():
            s = line.strip().lstrip("*-• ")
            if not s or s.startswith("#") or s.lower().startswith(("model", "available", "---", "===")):
                continue
            token = s.split()[0].strip(",:|()[]")
            if token and any(ch.isalpha() for ch in token) and len(token) <= 80:
                found.append(token)
        return list(dict.fromkeys(found))[:50]
    except Exception:
        return []


def _parse_reset_timestamp(text: str) -> str | None:
    """Parse reset timestamp (ISO, 'YYYY-MM-DD HH:MM KST/UTC', 'MM/DD HH:MM', or relative '2h 11m') to ISO8601."""
    if not text:
        return None
    clean = text.strip()
    if clean in ("-", "—", "N/A", "n/a", "none", "None", "미사용"):
        return None

    # 1. Full ISO8601
    m = re.search(r"(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?(?:Z|[+-]\d{2}:?\d{2})?)", clean)
    if m:
        return m.group(1)

    # 2. 'YYYY-MM-DD HH:MM' with optional KST / UTC / timezone
    m = re.search(r"(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2})(?::(\d{2}))?\s*(KST|UTC|GMT|[+-]\d{2}:?\d{2})?", clean, re.IGNORECASE)
    if m:
        date_s, hm_s, sec_s, tz_s = m.group(1), m.group(2), m.group(3) or "00", (m.group(4) or "").upper()
        if tz_s == "KST":
            offset = "+09:00"
        elif tz_s in ("UTC", "GMT"):
            offset = "+00:00"
        elif tz_s.startswith(("+", "-")):
            offset = tz_s if ":" in tz_s else f"{tz_s[:3]}:{tz_s[3:]}"
        else:
            local_off = datetime.now().astimezone().utcoffset() or timedelta(hours=9)
            total_min = int(local_off.total_seconds() // 60)
            sign = "+" if total_min >= 0 else "-"
            total_min = abs(total_min)
            offset = f"{sign}{total_min // 60:02d}:{total_min % 60:02d}"
        return f"{date_s}T{hm_s}:{sec_s}{offset}"

    # 3. Relative duration (e.g. '2d 9h', '2h 11m', '2일 9시간', '2시간 11분')
    days = hours = mins = 0
    matched_rel = False
    for pat, unit in (
        (r"(\d+)\s*(?:d|days?|일)\b", "d"),
        (r"(\d+)\s*(?:h|hrs?|hours?|시간)", "h"),
        (r"(\d+)\s*(?:m|mins?|minutes?|분)", "m"),
    ):
        rm = re.search(pat, clean, re.IGNORECASE)
        if rm:
            matched_rel = True
            val = int(rm.group(1))
            if unit == "d":
                days = val
            elif unit == "h":
                hours = val
            else:
                mins = val
    if matched_rel and (days or hours or mins):
        target = datetime.now().astimezone() + timedelta(days=days, hours=hours, minutes=mins)
        return target.isoformat(timespec="seconds")

    return None


def _parse_usage_output(raw: str) -> list[dict[str, Any]]:
    """Parse `agy usage` output (table, sectioned text, or JSON) into normalized quota buckets."""
    cleaned = re.sub(r"\x1b\[[0-9;]*[a-zA-Z]", "", raw or "").strip()
    if not cleaned:
        return []

    def _norm_group(s: str) -> str | None:
        low = s.lower()
        if "gemini" in low:
            return "Gemini"
        if any(k in low for k in ("claude", "gpt", "third-party", "third party", "external")):
            return "Claude·GPT"
        return None

    def _norm_window(s: str) -> str | None:
        low = s.lower()
        if any(k in low for k in ("five hour", "5 hour", "5-hour", "5h", "5시간")):
            return "5시간"
        if any(k in low for k in ("weekly", "week", "7d", "7 day", "주간")):
            return "주간"
        return None

    found: dict[tuple[str, str], dict[str, Any]] = {}

    # Try JSON first
    if cleaned.startswith("{") or cleaned.startswith("["):
        try:
            data = json.loads(cleaned)
            rows = data if isinstance(data, list) else (data.get("buckets") or data.get("usage") or data.get("limits") or [])
            if isinstance(rows, list):
                for item in rows:
                    if not isinstance(item, dict):
                        continue
                    grp = _norm_group(str(item.get("group") or item.get("model_group") or item.get("name") or ""))
                    win = _norm_window(str(item.get("window") or item.get("period") or item.get("limit_type") or ""))
                    pct_val = item.get("remaining_pct", item.get("remaining_percent", item.get("remaining")))
                    if grp and win and pct_val is not None:
                        pct = max(0.0, min(100.0, float(str(pct_val).replace("%", "").strip())))
                        reset_raw = str(item.get("reset_at") or item.get("resets_at") or item.get("reset") or "")
                        found[(grp, win)] = {
                            "group": grp,
                            "window": win,
                            "remaining_pct": round(pct, 2),
                            "used_count": 0,
                            "reset_at": _parse_reset_timestamp(reset_raw),
                        }
        except Exception:
            pass

    if not found:
        lines = cleaned.splitlines()
        current_group: str | None = None
        for idx, line in enumerate(lines):
            stripped = line.strip()
            if not stripped or re.fullmatch(r"[-=|+:\s]+", stripped):
                continue

            line_group = _norm_group(stripped)
            if line_group:
                current_group = line_group

            win = _norm_window(stripped)
            pct_m = re.search(r"(\d+(?:\.\d+)?)\s*%", stripped)
            if win and pct_m and current_group:
                pct = max(0.0, min(100.0, float(pct_m.group(1))))
                # Check reset time on the same line (after the %) or next line
                after_pct = stripped[pct_m.end():]
                reset_at = _parse_reset_timestamp(after_pct)
                if not reset_at and idx + 1 < len(lines):
                    nxt = lines[idx + 1].strip()
                    if "%" not in nxt and not _norm_window(nxt) and not _norm_group(nxt):
                        reset_at = _parse_reset_timestamp(nxt)
                found[(current_group, win)] = {
                    "group": current_group,
                    "window": win,
                    "remaining_pct": round(pct, 2),
                    "used_count": 0,
                    "reset_at": reset_at,
                }

    order = [("Gemini", "5시간"), ("Gemini", "주간"), ("Claude·GPT", "5시간"), ("Claude·GPT", "주간")]
    ordered = [found[k] for k in order if k in found]
    for k, v in found.items():
        if k not in order:
            ordered.append(v)
    return ordered


def _detect_usage_quota() -> list[dict[str, Any]]:
    """Query `agy usage` to report real remaining quota & reset schedule."""
    try:
        res = subprocess.run(
            [AGY_BIN, "usage"],
            capture_output=True,
            text=True,
            timeout=10,
        )
        if res.returncode != 0:
            return []
        raw = (res.stdout or "") + "\n" + (res.stderr or "")
        return _parse_usage_output(raw)
    except Exception:
        return []


def main() -> None:
    if not WORKER_TOKEN:
        print(
            "Error: AGY_WORKER_TOKEN 환경 변수가 필요합니다.\n"
            "Agy Hub 웹 UI → [보안 & 설정] → API 키 발급(agy:worker 권한) 후 설정하세요.",
            file=sys.stderr,
        )
        sys.exit(1)

    def _handle_sig(_signum: int, _frame: Any) -> None:
        _log("Shutdown signal received.")
        _stop_event.set()

    signal.signal(signal.SIGINT, _handle_sig)
    signal.signal(signal.SIGTERM, _handle_sig)

    available_models = _detect_available_models()
    usage_quota = _detect_usage_quota()
    last_quota_refresh = time.monotonic()
    quota_refresh_interval = 180.0
    _log(
        f"Connected to {HUB_URL} (id={WORKER_ID}, name={WORKER_NAME}, "
        f"bin={AGY_BIN}, workdir={AGY_WORKDIR}, models={len(available_models)}, quota={len(usage_quota)})"
    )

    claim_payload = {
        "worker_id": WORKER_ID,
        "display_name": WORKER_NAME,
        "workdir": AGY_WORKDIR,
        "description": WORKER_DESC,
        "model": AGY_MODEL,
        "available_models": available_models,
        "quota": usage_quota,
    }

    while not _stop_event.is_set():
        now_mono = time.monotonic()
        if now_mono - last_quota_refresh >= quota_refresh_interval:
            refreshed_quota = _detect_usage_quota()
            if refreshed_quota:
                claim_payload["quota"] = refreshed_quota
            last_quota_refresh = now_mono

        try:
            res = _api_request("POST", "/api/agy/worker/claim", claim_payload)
            job = res.get("job")
            if job:
                _set_hub_busy(True)
                try:
                    _run_job(job)
                finally:
                    _set_hub_busy(False)
                refreshed_quota = _detect_usage_quota()
                if refreshed_quota:
                    claim_payload["quota"] = refreshed_quota
                last_quota_refresh = time.monotonic()
                continue
        except urllib.error.HTTPError as exc:
            _log(f"HTTP error {exc.code}: {exc.reason}")
        except Exception as exc:
            _log(f"Poll error: {exc}")

        _stop_event.wait(POLL_INTERVAL)


if __name__ == "__main__":
    main()
