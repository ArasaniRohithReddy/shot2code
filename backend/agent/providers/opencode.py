# pyright: reportUnknownVariableType=false, reportUnknownMemberType=false
"""OpenCode (local service) provider.

OpenCode is an *agent runtime* like the Copilot SDK: given a session it owns
its own loop, its own tools and its own system prompt. Letting it drive a
shot2code generation with its built-in file/shell tools would edit the user's
disk outside the engine's file state, preview streaming and run recording, so
this provider deliberately runs the session the other way round:

* a throwaway session location in a temp directory,
* targeted permission denies for the dangerous tools (shell, file edits,
  web fetch/search, external directories, subagents, user questions) - a
  blanket ``*`` deny was tried first and rejects every generation with a
  spurious ``provider.free-limit`` 429 on a live V2 service, while targeted
  denies generate normally and still execute no tool,
* shot2code's flattened system+user prompt and screenshot attachments as the
  single user message,
* text deltas streamed back as ``assistant_delta``/``thinking_delta`` events,
  and the finished reply read back from the session messages as the turn text.

Canonical tools bridge the same way Copilot's do: a generated V2 plugin
(``ctx.tool.transform``) registers shot2code's tool definitions inside the
session location, and each call parks on an HTTP bridge future owned here
until the engine executes it (see ``opencode_bridge``). OpenCode's own
built-in shell/edit/web tools stay denied by the permission ruleset above -
their output cannot be bounded or previewed, exactly as with Copilot's
built-ins. If the plugin does not verify active, the session falls back to
the tool-less text path (complete HTML in the reply, engine-finalized) so a
plugin-loading failure degrades quality instead of failing the run.

The free-tier pool this provider exists for is OpenCode's own: its models are
listed as free for a limited time, some with daily request limits, and they
require the OpenCode client - which is why this talks to the local service
rather than the hosted inference endpoint. The catalog copy says exactly
that; never "permanently free".
"""

import asyncio
import base64
import json
import shutil
import tempfile
import uuid
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Optional

import httpx
from openai.types.chat import ChatCompletionMessageParam

from agent.providers.base import (
    EventSink,
    ExecutedToolCall,
    ProviderSession,
    ProviderTurn,
    StreamEvent,
)
from agent.providers.opencode_bridge import (
    register_bridge_session,
    tool_result_to_bridge_payload,
    unregister_bridge_session,
)
from agent.tools import CanonicalToolDefinition, ToolCall
from fs_logging.agent_runs import AgentRunRecorder
from integrations.copilot_sdk import summarize_tool_output
from skills.store import (
    MAX_SKILL_FILES,
    MAX_SKILL_TOTAL_BYTES,
    SKILL_NAME_PATTERN,
    TEXT_EXTENSIONS,
)
from opencode_client import (
    OpencodeEndpoint,
    OpencodeGenerationError,
    OpencodeUnavailableError,
    discover_opencode_endpoint,
    make_client,
    stream_events,
)
from provider_errors import redact_secrets
from video import extract_evenly_spaced_frames


# OpenCode sessions accept data: file attachments, but unbounded prompts are
# how image limits get blown (the Copilot provider caps at five for the same
# reason). Keep first/last attachments when trimming: start/end states.
_MAX_ATTACHMENTS = 5

_UNAVAILABLE_MESSAGE = (
    "OpenCode models run through a local OpenCode service, and none was "
    "found on this machine. Install OpenCode (https://opencode.ai) and run "
    "it once so its background service registers itself, or set "
    "OPENCODE_BASE_URL to a running `opencode serve` instance, then try again."
)

# Verified live against the V2.4.4 service (2026-12): a blanket
# ``{"action": "*", "effect": "deny"}`` ruleset makes *every* generation fail
# within a second with ``provider.free-limit`` (429), while the same session
# with default permissions - or with only these targeted denies - completes
# normally through the CLI-identical agent path. The upstream mechanism is
# opaque, so the ruleset denies each dangerous action by name and leaves the
# agent's own read-only defaults (read/glob/grep/skill in the throwaway
# location) alone. ``external_directory`` denied is what confines reads to
# the session location.
_SESSION_PERMISSIONS: list[dict[str, str]] = [
    {"action": "shell", "resource": "*", "effect": "deny"},
    {"action": "edit", "resource": "*", "effect": "deny"},
    {"action": "webfetch", "resource": "*", "effect": "deny"},
    {"action": "websearch", "resource": "*", "effect": "deny"},
    {"action": "external_directory", "resource": "*", "effect": "deny"},
    {"action": "subagent", "resource": "*", "effect": "deny"},
    {"action": "question", "resource": "*", "effect": "deny"},
]

_RUNTIME_NOTE = """

---
Runtime note from shot2code: you are answering inside shot2code, not in a
code editor. You have no file, shell or search tools in this session and tool
calls will be refused, so do not attempt any. Ignore any instruction above
that tells you to call a tool. Reply with the complete result as your message
text: for a website, the full self-contained HTML document (starting with
<!DOCTYPE html>), with no surrounding explanation of tool usage."""

_TOOLS_RUNTIME_NOTE = """

---
Runtime note from shot2code: you are answering inside shot2code, not in a
code editor. The tools available to you are shot2code's own (create_file,
edit_file, and the search/image/preview tools when listed): use them to
build the result - create_file writes the page the user previews and
exports. Shell commands and your own file/web tools are disabled in this
session; do not attempt them."""

_TOOLS_BUILTIN_RUNTIME_NOTE = """

---
Runtime note from shot2code: you are answering inside shot2code, not in a
code editor. The tools available to you are shot2code's own (create_file,
edit_file, and the search/image/preview tools when listed) plus your own
built-in tools, which the user explicitly enabled for this run: use
shot2code's tools for the page itself (create_file writes what the user
previews and exports), and your built-ins only for supporting work."""


def _runtime_note(*, tools_active: bool, builtin_tools_enabled: bool) -> str:
    if not tools_active:
        return _RUNTIME_NOTE
    if builtin_tools_enabled:
        return _TOOLS_BUILTIN_RUNTIME_NOTE
    return _TOOLS_RUNTIME_NOTE

_TAG_TEXT = "text"
_TAG_THINKING = "thinking"
_TAG_TOOL = "tool"
_TAG_EXTERNAL = "external"
_TAG_DONE = "done"

_PLUGIN_ID = "shot2code-tools"


@dataclass
class _PendingToolCall:
    """A bridged tool call parked until the engine answers (Copilot-style)."""

    tool_call: ToolCall
    future: "asyncio.Future[dict[str, Any]]"


def _split_data_url(url: str) -> Optional[tuple[str, str]]:
    """(mime_type, base64_data) for a data: URL, else None."""
    if not url.startswith("data:"):
        return None
    try:
        header, data = url.split(",", 1)
    except ValueError:
        return None
    mime_type = header[5:].split(";")[0] or "image/png"
    return mime_type, data


def _cap_attachments(files: list[dict[str, Any]]) -> list[dict[str, Any]]:
    if len(files) <= _MAX_ATTACHMENTS:
        return files
    keep = _MAX_ATTACHMENTS
    step = (len(files) - 1) / (keep - 1)
    return [files[round(i * step)] for i in range(keep)]


def build_opencode_prompt(
    messages: list[ChatCompletionMessageParam],
    *,
    tools_available: bool = False,
) -> tuple[str, list[dict[str, Any]]]:
    """Flatten shot2code messages into one session prompt plus attachments.

    Mirrors the Copilot provider's flattening: system text becomes a leading
    block (OpenCode sessions have no replaceable system message on this
    path), image data URLs ride as ``files``, a video is sampled into frames,
    and remote image URLs degrade to a text reference rather than vanishing.
    """
    system_chunks: list[str] = []
    text_chunks: list[str] = []
    files: list[dict[str, Any]] = []
    image_index = 0

    for message in messages:
        role = message.get("role", "user")
        content = message.get("content", "")
        if isinstance(content, str):
            (system_chunks if role == "system" else text_chunks).append(content)
            continue
        if not isinstance(content, list):
            continue
        for part in content:
            if not isinstance(part, dict):
                continue
            if part.get("type") == "text":
                text = part.get("text", "")
                target = system_chunks if role == "system" else text_chunks
                if text:
                    target.append(text)
            elif part.get("type") == "image_url":
                url = (part.get("image_url") or {}).get("url", "")
                if not url:
                    continue
                decoded = _split_data_url(url)
                if decoded is None:
                    image_index += 1
                    text_chunks.append(f"[image {image_index}: {url}]")
                    continue
                mime_type, data = decoded
                if mime_type.startswith("video/"):
                    frames = extract_evenly_spaced_frames(base64.b64decode(data))
                    if not frames:
                        text_chunks.append(
                            "[a video was provided but could not be decoded]"
                        )
                        continue
                    text_chunks.append(
                        f"The following {len(frames)} images are frames sampled "
                        "in order from a screen recording. Treat them as a "
                        "sequence showing how the interface changes over time."
                    )
                    for frame in frames:
                        files.append(
                            {
                                "uri": "data:image/png;base64,"
                                + base64.b64encode(frame).decode("ascii")
                            }
                        )
                    continue
                image_index += 1
                files.append({"uri": url})

    user_text = "\n\n".join(chunk for chunk in text_chunks if chunk)
    system_text = "\n\n".join(chunk for chunk in system_chunks if chunk)
    note = _TOOLS_RUNTIME_NOTE if tools_available else _RUNTIME_NOTE
    prompt = "\n\n".join(part for part in (system_text, user_text) if part) + note
    return prompt, _cap_attachments(files)


def _flatten_prompt_parts(
    messages: list[ChatCompletionMessageParam],
) -> tuple[str, str, list[dict[str, Any]]]:
    """System/user text and attachments, without either runtime note.

    The note is chosen at send time, once plugin verification knows whether
    bridged tools will actually be there.
    """
    prompt, files = build_opencode_prompt(messages)
    base = prompt[: -len(_RUNTIME_NOTE)] if prompt.endswith(_RUNTIME_NOTE) else prompt
    parts = base.split("\n\n", 1)
    system_text = parts[0] if len(parts) > 1 else ""
    user_text = parts[1] if len(parts) > 1 else base
    return system_text, user_text, files


def render_opencode_plugin(
    tools: list[CanonicalToolDefinition],
    bridge_url: str,
    bridge_token: str,
) -> str:
    """The per-session V2 plugin source registering shot2code's tools.

    Each executor parks on the HTTP bridge (``opencode_bridge``) and returns
    the engine's result as tool content - text plus file parts for
    multimodal results (screenshots, generated images). ``codemode`` stays
    off so models see ordinary function tools named exactly like the
    canonical definitions every other provider gets.
    """
    tool_specs = [
        {
            "name": tool.name,
            "description": tool.description,
            "parameters": tool.parameters,
        }
        for tool in tools
    ]
    return (
        'import { Plugin } from "@opencode/plugin"\n'
        f"const BRIDGE_URL = {json.dumps(bridge_url)}\n"
        f"const BRIDGE_TOKEN = {json.dumps(bridge_token)}\n"
        f"const TOOLS = {json.dumps(tool_specs)}\n"
        """
async function callTool(name, input, context) {
  const response = await fetch(`${BRIDGE_URL}/api/opencode-bridge/tool`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-shot2code-bridge-token": BRIDGE_TOKEN,
    },
    body: JSON.stringify({ callId: context.id, tool: name, arguments: input ?? {} }),
    signal: context.signal,
  })
  if (!response.ok) {
    throw new Error(`shot2code tool bridge failed (${response.status})`)
  }
  const data = await response.json()
  const content = [{ type: "text", text: data.text ?? "" }]
  for (const file of data.files ?? []) {
    content.push({ type: "file", uri: file.uri, mime: file.mime, name: file.name })
  }
  return { content }
}

export default Plugin.define({
  id: "shot2code-tools",
  async setup(ctx) {
    await ctx.tool.transform((editor) => {
      for (const tool of TOOLS) {
        editor.add({
          name: tool.name,
          description: tool.description,
          input: tool.parameters,
          options: { codemode: false },
          execute: async (input, context) => callTool(tool.name, input, context),
        })
      }
    })
  },
})
"""
    )


def _copy_enabled_skills(location_dir: str, skill_directories: list[str]) -> int:
    """Copy shot2code's enabled skills into the session location.

    OpenCode discovers skills per location from ``.opencode/skills`` (plus
    the user's global skills, which keep working untouched), so shot2code's
    own enabled skills travel the same way Copilot receives them via
    ``skill_directories``. Bounded by the skills store's own limits and
    fail-soft per skill: a bad copy must never fail a generation.
    Returns how many skills were copied.
    """
    copied = 0
    for raw_dir in skill_directories:
        try:
            src = Path(raw_dir)
            name = src.name
            if not SKILL_NAME_PATTERN.fullmatch(name):
                continue
            if not (src / "SKILL.md").is_file():
                continue
            files = [p for p in src.rglob("*") if p.is_file()]
            if not files or len(files) > MAX_SKILL_FILES:
                continue
            total = 0
            plan: list[tuple[Path, Path]] = []
            valid = True
            for file in files:
                relative = file.relative_to(src)
                if relative.suffix.lower() not in TEXT_EXTENSIONS:
                    valid = False
                    break
                total += file.stat().st_size
                if total > MAX_SKILL_TOTAL_BYTES:
                    valid = False
                    break
                plan.append((file, Path(location_dir) / ".opencode" / "skills" / name / relative))
            if not valid:
                continue
            for source_file, target in plan:
                target.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(source_file, target)
            copied += 1
        except Exception as exc:
            print(f"[opencode] skill copy skipped a directory: {type(exc).__name__}")
            continue
    return copied


def _write_mcp_config(location_dir: str, mcp_config: dict[str, Any]) -> Path:
    """Location config carrying shot2code's trusted MCP servers.

    Written as ``opencode.jsonc`` (plain JSON is valid JSONC) so the local
    service connects them for this session only; the throwaway location -
    and this file, with any env/header tokens - is deleted on close.
    """
    config_path = Path(location_dir) / "opencode.jsonc"
    config_path.write_text(
        json.dumps(
            {
                "$schema": "https://opencode.ai/config.json",
                "mcp": mcp_config,
            }
        ),
        encoding="utf-8",
    )
    return config_path


def _write_plugin(location_dir: str, source: str) -> Path:
    plugin_dir = (
        Path(location_dir) / ".opencode" / "plugins" / _PLUGIN_ID
    )
    plugin_dir.mkdir(parents=True, exist_ok=True)
    plugin_file = plugin_dir / "index.ts"
    plugin_file.write_text(source, encoding="utf-8")
    return plugin_file


def _upstream_message(message: str, fallback: str) -> str:
    """The service's own failure wording, redacted and bounded.

    Deliberately *only* the upstream text: ``provider_errors`` composes the
    user-facing headline, action and hedged free-tier note exactly once for
    every provider (see the OpenCode quota case there). Composing here as
    well nested the whole message inside itself in the UI.
    """
    safe = redact_secrets(" ".join(message.split()))[:300]
    return safe or fallback


def _generation_error_from_http(response: httpx.Response, context: str) -> OpencodeGenerationError:
    try:
        payload = response.json()
    except ValueError:
        payload = None
    message = ""
    error_type = ""
    if isinstance(payload, dict):
        raw = payload.get("message") or payload.get("error") or ""
        message = raw if isinstance(raw, str) else str(raw)
        tag = payload.get("_tag")
        error_type = tag if isinstance(tag, str) else ""
    if not message:
        message = f"{context} failed with HTTP {response.status_code}"
    safe = _upstream_message(message, f"HTTP {response.status_code}")
    # The tag rides in detail (which the classifier reads) without polluting
    # the message shown to the user.
    return OpencodeGenerationError(
        safe, detail=f"{context}: {error_type} {safe}".strip()
    )


def _assistant_text_and_error(
    messages: Any,
) -> tuple[str, Optional[OpencodeGenerationError]]:
    """Authoritative turn outcome from ``GET /api/session/:id/message``."""
    items = messages.get("data") if isinstance(messages, dict) else messages
    if not isinstance(items, list):
        return "", None
    text_parts: list[str] = []
    failure: Optional[OpencodeGenerationError] = None
    for item in items:
        if not isinstance(item, dict):
            continue
        error = item.get("error")
        is_failure = item.get("outcome") == "failed" or (
            item.get("type") == "assistant"
            and item.get("finish") == "error"
            and isinstance(error, dict)
        )
        if is_failure and isinstance(error, dict):
            err_message = error.get("message")
            safe = _upstream_message(
                err_message if isinstance(err_message, str) else "",
                "the OpenCode session failed",
            )
            failure = OpencodeGenerationError(safe, detail=safe)
            continue
        if item.get("type") != "assistant":
            continue
        for part in item.get("content") or []:
            if isinstance(part, dict) and part.get("type") == "text":
                text = part.get("text")
                if isinstance(text, str) and text:
                    text_parts.append(text)
    return "".join(text_parts), failure


class OpencodeProviderSession(ProviderSession):
    def __init__(
        self,
        model_id: str,
        prompt_messages: list[ChatCompletionMessageParam],
        provider_id: str = "opencode",
        recorder: Optional[AgentRunRecorder] = None,
        endpoint: Optional[OpencodeEndpoint] = None,
        location_dir: Optional[str] = None,
        tools: Optional[list[CanonicalToolDefinition]] = None,
        backend_base_url: Optional[str] = None,
        skill_directories: Optional[list[str]] = None,
        mcp_config: Optional[dict[str, Any]] = None,
        builtin_tools_enabled: bool = False,
        builtin_web_fetch_enabled: bool = False,
    ):
        # The service's own model id, discovered at runtime - never a
        # shot2code enum value (there are no OpenCode members to curate).
        self._model_id = model_id
        self._provider_id = provider_id or "opencode"
        self._recorder = recorder
        self._endpoint = endpoint
        self._system_text, self._user_text, self._files = _flatten_prompt_parts(
            prompt_messages
        )
        self._tools = list(tools or [])
        self._skill_directories = list(skill_directories or [])
        self._mcp_config = dict(mcp_config or {})
        self._backend_base_url = (backend_base_url or "").rstrip("/") or None
        self._builtin_tools_enabled = builtin_tools_enabled
        self._builtin_web_fetch_enabled = builtin_web_fetch_enabled
        self._location_dir = location_dir
        self._owns_location = location_dir is None
        self._session_id: Optional[str] = None
        self._queue: "asyncio.Queue[tuple[str, Any]]" = asyncio.Queue()
        self._pending: dict[str, _PendingToolCall] = {}
        self._tool_names_by_id: dict[str, str] = {}
        self._external_tool_ids: set[str] = set()
        self._bridge_token: Optional[str] = None
        self._tools_active = False
        self._done_enqueued = False
        self._emitted_text: list[str] = []
        self._collect_task: Optional[asyncio.Task[None]] = None
        self._poll_task: Optional[asyncio.Task[None]] = None
        self._cost_usd: Optional[float] = None
        self._started = False
        self._finished = False

    async def _resolve_endpoint(self) -> OpencodeEndpoint:
        if self._endpoint is not None:
            return self._endpoint
        endpoint = discover_opencode_endpoint()
        if endpoint is None:
            raise OpencodeUnavailableError(_UNAVAILABLE_MESSAGE)
        return endpoint

    def _permissions(self) -> list[dict[str, str]]:
        """Dangerous-tool denies, lifted only for explicit built-in opt-ins.

        The blanket ``*`` deny is never used (see _SESSION_PERMISSIONS).
        ``question`` stays denied even with built-ins on: there is no user
        present mid-generation to answer it, so it could only hang the run.
        """
        rules = [dict(rule) for rule in _SESSION_PERMISSIONS]
        if self._builtin_tools_enabled or self._builtin_web_fetch_enabled:
            if self._builtin_tools_enabled:
                rules = [
                    rule
                    for rule in rules
                    if rule["action"]
                    not in {"shell", "edit", "external_directory", "subagent"}
                ]
            if self._builtin_web_fetch_enabled:
                rules = [
                    rule
                    for rule in rules
                    if rule["action"] not in {"webfetch", "websearch"}
                ]
        return rules

    async def _collect_deltas(
        self,
        endpoint: OpencodeEndpoint,
        session_id: str,
    ) -> None:
        """Best-effort live text into the queue; messages stay authoritative."""
        try:
            async for event in stream_events(endpoint, session_id):
                event_type = event.get("type")
                data = event.get("data")
                if not isinstance(data, dict):
                    continue
                if event_type in (
                    "session.execution.succeeded",
                    "session.execution.failed",
                ):
                    self._enqueue_done()
                    continue
                if event_type == "session.tool.input.started":
                    await self._on_tool_input_started(data)
                    continue
                if event_type in ("session.tool.success", "session.tool.failed"):
                    await self._on_tool_finished(data, ok=event_type.endswith("success"))
                    continue
                delta = data.get("delta")
                if not isinstance(delta, str) or not delta:
                    continue
                if event_type == "session.text.delta":
                    await self._queue.put((_TAG_TEXT, delta))
                elif event_type == "session.reasoning.delta":
                    await self._queue.put((_TAG_THINKING, delta))
        except asyncio.CancelledError:
            raise
        except Exception:
            # A dropped event stream must not fail a generation the session
            # itself completed; the poller below still detects the finish.
            return

    async def _on_tool_input_started(self, data: dict[str, Any]) -> None:
        """Surface OpenCode's own tool executions (shell/edit/…) in the feed.

        Bridged canonical tools are reported by the engine through the
        bridge queue, so they are skipped here by name - reporting both
        would double every create_file in the activity feed.
        """
        call_id = data.get("id")
        name = data.get("name")
        if not isinstance(call_id, str) or not isinstance(name, str) or not name:
            return
        self._tool_names_by_id[call_id] = name
        if name in {tool.name for tool in self._tools}:
            return
        self._external_tool_ids.add(call_id)
        await self._queue.put(
            (
                _TAG_EXTERNAL,
                StreamEvent(
                    type="external_tool_start",
                    tool_call_id=call_id,
                    tool_name=name,
                    tool_display_name=f"OpenCode · {name}",
                    tool_arguments={},
                ),
            )
        )

    async def _on_tool_finished(self, data: dict[str, Any], *, ok: bool) -> None:
        call_id = data.get("id")
        if not isinstance(call_id, str) or call_id not in self._external_tool_ids:
            return
        self._external_tool_ids.discard(call_id)
        name = self._tool_names_by_id.pop(call_id, "tool")
        if ok:
            text_parts = [
                part.get("text", "")
                for part in data.get("content") or []
                if isinstance(part, dict) and part.get("type") == "text"
            ]
            raw = "\n".join(str(part) for part in text_parts if part)
        else:
            error = data.get("error")
            message = error.get("message") if isinstance(error, dict) else None
            raw = str(message or "tool failed")
        await self._queue.put(
            (
                _TAG_EXTERNAL,
                StreamEvent(
                    type="external_tool_result",
                    text=summarize_tool_output(redact_secrets(raw)),
                    tool_call_id=call_id,
                    tool_name=name,
                    tool_display_name=f"OpenCode · {name}",
                    tool_ok=ok,
                ),
            )
        )

    def _enqueue_done(self) -> None:
        if not self._done_enqueued:
            self._done_enqueued = True
            self._queue.put_nowait((_TAG_DONE, None))

    async def _poll_for_finish(
        self, endpoint: OpencodeEndpoint, session_id: str
    ) -> None:
        """Done detection that does not depend on the SSE feed surviving."""
        try:
            async with make_client(endpoint, timeout=30.0) as client:
                while True:
                    await asyncio.sleep(2.0)
                    if self._done_enqueued:
                        return
                    try:
                        response = await client.get(
                            f"/api/session/{session_id}/message"
                        )
                    except Exception:
                        continue
                    if response.status_code >= 400:
                        continue
                    if _messages_terminal(response.json()):
                        self._enqueue_done()
                        return
        except asyncio.CancelledError:
            raise
        except Exception:
            return

    async def _verify_plugin_active(
        self, endpoint: OpencodeEndpoint, location_dir: str
    ) -> bool:
        """Whether the session location actually loaded our tool plugin."""
        try:
            async with make_client(endpoint, timeout=10.0) as client:
                for _ in range(10):
                    response = await client.get(
                        "/api/plugin",
                        params={"location[directory]": location_dir},
                    )
                    if response.status_code < 400:
                        payload = response.json()
                        items = (
                            payload.get("data")
                            if isinstance(payload, dict)
                            else payload
                        )
                        if isinstance(items, list):
                            for item in items:
                                if not isinstance(item, dict):
                                    continue
                                if item.get("id") != _PLUGIN_ID:
                                    continue
                                state = item.get("state")
                                if (
                                    isinstance(state, dict)
                                    and state.get("status") == "active"
                                ):
                                    return True
                    await asyncio.sleep(0.5)
        except Exception:
            return False
        return False

    async def _start(self) -> OpencodeEndpoint:
        endpoint = await self._resolve_endpoint()
        if self._location_dir is None:
            self._location_dir = tempfile.mkdtemp(prefix="shot2code-opencode-")

        if self._skill_directories:
            copied = _copy_enabled_skills(
                self._location_dir, self._skill_directories
            )
            if copied:
                print(f"[opencode] copied {copied} enabled skill(s) into session")

        if self._mcp_config:
            _write_mcp_config(self._location_dir, self._mcp_config)
            print(
                "[opencode] injected "
                f"{len(self._mcp_config)} trusted MCP server(s) into session"
            )

        bridge_wanted = bool(self._tools and self._backend_base_url)
        if bridge_wanted:
            self._bridge_token = uuid.uuid4().hex
            _write_plugin(
                self._location_dir,
                render_opencode_plugin(
                    self._tools,
                    self._backend_base_url or "",
                    self._bridge_token,
                ),
            )
            register_bridge_session(self._bridge_token, self)

        async with make_client(endpoint) as client:
            created = await client.post(
                "/api/session",
                json={
                    "title": "shot2code generation",
                    "location": {"directory": self._location_dir},
                    "model": {
                        "providerID": self._provider_id,
                        "id": self._model_id,
                    },
                    "permissions": self._permissions(),
                },
            )
            if created.status_code >= 400:
                raise _generation_error_from_http(created, "creating the session")
            payload = created.json()
            data = payload.get("data") if isinstance(payload, dict) else None
            session_id = data.get("id") if isinstance(data, dict) else None
            if not isinstance(session_id, str) or not session_id:
                raise OpencodeGenerationError(
                    "OpenCode started a session without an id; cannot continue."
                )
            self._session_id = session_id

        if bridge_wanted:
            # Verification is advisory only. The plugin list lags session
            # creation (verified live: empty right after create, yet the
            # model's first step already sees the tools), so gating the
            # prompt on it would randomly demote runs to text mode. Send the
            # tools prompt regardless; if the plugin truly never loaded, the
            # model adapts and replies with complete HTML text, which the
            # engine finalizes - degradation, not failure. The bridge token
            # stays registered until close for the same reason.
            self._tools_active = await self._verify_plugin_active(
                endpoint, self._location_dir
            )
            if not self._tools_active:
                print(
                    "[opencode] tool plugin not yet visible in plugin list; "
                    "proceeding with bridged tools anyway (see _start)"
                )
            self._tools_active = True

        self._collect_task = asyncio.ensure_future(
            self._collect_deltas(endpoint, session_id)
        )
        self._poll_task = asyncio.ensure_future(
            self._poll_for_finish(endpoint, session_id)
        )
        # Give the subscription a moment to attach; live-only events have
        # no replay, and the poller/messages are the safety net.
        await asyncio.sleep(0.25)

        note = _runtime_note(
            tools_active=self._tools_active,
            builtin_tools_enabled=self._builtin_tools_enabled,
        )
        prompt_text = (
            "\n\n".join(
                part for part in (self._system_text, self._user_text) if part
            )
            + note
        )
        prompt_body: dict[str, Any] = {"text": prompt_text}
        if self._files:
            prompt_body["files"] = self._files
        async with make_client(endpoint) as client:
            prompted = await client.post(
                f"/api/session/{session_id}/prompt", json=prompt_body
            )
            if prompted.status_code >= 400:
                raise _generation_error_from_http(prompted, "sending the prompt")
        return endpoint

    async def bridge_tool_call(
        self, call_id: str, name: str, arguments: dict[str, Any]
    ) -> dict[str, Any]:
        """Park one plugin tool call until the engine answers (bridge route)."""
        pending = _PendingToolCall(
            tool_call=ToolCall(id=call_id, name=name, arguments=arguments),
            future=asyncio.get_running_loop().create_future(),
        )
        self._pending[call_id] = pending
        await self._queue.put((_TAG_TOOL, pending))
        try:
            return await pending.future
        finally:
            self._pending.pop(call_id, None)

    async def stream_turn(self, on_event: EventSink) -> ProviderTurn:
        if not self._started:
            self._started = True
            await self._start()
        if self._finished:
            return ProviderTurn(assistant_text="", tool_calls=[], assistant_turn=None)

        turn_text_parts: list[str] = []
        while True:
            tag, payload = await self._queue.get()

            if tag == _TAG_TEXT:
                turn_text_parts.append(payload)
                self._emitted_text.append(payload)
                await on_event(StreamEvent(type="assistant_delta", text=payload))
                continue

            if tag == _TAG_THINKING:
                await on_event(StreamEvent(type="thinking_delta", text=payload))
                continue

            if tag == _TAG_EXTERNAL:
                # OpenCode's own built-in execution, reported (never run) here.
                await on_event(payload)
                continue

            if tag == _TAG_TOOL:
                pendings: list[_PendingToolCall] = [payload]
                while True:
                    try:
                        next_tag, next_payload = self._queue.get_nowait()
                    except asyncio.QueueEmpty:
                        break
                    if next_tag == _TAG_TOOL:
                        pendings.append(next_payload)
                        continue
                    self._queue.put_nowait((next_tag, next_payload))
                    break

                tool_calls = [pending.tool_call for pending in pendings]
                for tool_call in tool_calls:
                    await on_event(
                        StreamEvent(
                            type="tool_call_delta",
                            tool_call_id=tool_call.id,
                            tool_name=tool_call.name,
                            tool_arguments=tool_call.arguments,
                        )
                    )
                assistant_text = "".join(turn_text_parts)
                if self._recorder is not None:
                    self._recorder.record_llm_response(
                        assistant_text, tool_calls, None
                    )
                return ProviderTurn(
                    assistant_text=assistant_text,
                    tool_calls=tool_calls,
                    assistant_turn=pendings,
                )

            # _TAG_DONE: the agent loop has stopped (or failed). Messages are
            # authoritative for the final text and any provider error.
            self._finished = True
            assistant_text, failure = await self._fetch_final_text()
            if failure is not None:
                raise failure
            emitted_all = "".join(self._emitted_text)
            if assistant_text.startswith(emitted_all) and len(
                assistant_text
            ) > len(emitted_all):
                remainder = assistant_text[len(emitted_all) :]
                self._emitted_text.append(remainder)
                await on_event(
                    StreamEvent(type="assistant_delta", text=remainder)
                )
            elif assistant_text and not emitted_all:
                await on_event(
                    StreamEvent(type="assistant_delta", text=assistant_text)
                )
                self._emitted_text.append(assistant_text)
            if self._recorder is not None:
                self._recorder.record_llm_response(assistant_text, [], None)
            return ProviderTurn(
                assistant_text=assistant_text, tool_calls=[], assistant_turn=None
            )

    async def _fetch_final_text(
        self,
    ) -> tuple[str, Optional[OpencodeGenerationError]]:
        endpoint = await self._resolve_endpoint()
        assert self._session_id is not None
        async with make_client(endpoint) as client:
            messages_response = await client.get(
                f"/api/session/{self._session_id}/message"
            )
            if messages_response.status_code >= 400:
                raise _generation_error_from_http(
                    messages_response, "reading the reply"
                )
            try:
                session_response = await client.get(
                    f"/api/session/{self._session_id}"
                )
                if session_response.status_code < 400:
                    session_payload = session_response.json()
                    session_data = (
                        session_payload.get("data")
                        if isinstance(session_payload, dict)
                        else None
                    )
                    cost = (
                        session_data.get("cost")
                        if isinstance(session_data, dict)
                        else None
                    )
                    if isinstance(cost, (int, float)):
                        self._cost_usd = float(cost)
            except Exception:
                pass
        return _assistant_text_and_error(messages_response.json())

    async def append_tool_results(
        self,
        turn: ProviderTurn,
        executed_tool_calls: list[ExecutedToolCall],
    ) -> None:
        for executed in executed_tool_calls:
            pending = self._pending.pop(executed.tool_call.id, None)
            if pending is None:
                continue
            if not pending.future.done():
                # Releases the parked plugin executor so the OpenCode agent
                # loop continues with the result shot2code produced.
                pending.future.set_result(
                    tool_result_to_bridge_payload(executed.result)
                )

    def total_cost_usd(self) -> Optional[float]:
        # The session reports its own USD cost (0 for the free-tier pool);
        # unknown until the turn completes.
        return self._cost_usd

    async def close(self) -> None:
        for pending in self._pending.values():
            if not pending.future.done():
                pending.future.cancel()
        self._pending.clear()
        if self._bridge_token:
            unregister_bridge_session(self._bridge_token)
            self._bridge_token = None
        for task in (self._collect_task, self._poll_task):
            if task is not None and not task.done():
                task.cancel()
                try:
                    await task
                except (asyncio.CancelledError, Exception):
                    pass
        self._collect_task = None
        self._poll_task = None
        if self._endpoint is not None or self._session_id is not None:
            endpoint = self._endpoint or discover_opencode_endpoint()
            if endpoint is not None and self._session_id is not None:
                try:
                    async with make_client(endpoint, timeout=5.0) as client:
                        await client.delete(f"/api/session/{self._session_id}")
                except Exception:
                    pass
        if self._owns_location and self._location_dir:
            shutil.rmtree(Path(self._location_dir), ignore_errors=True)
            self._location_dir = None
        print(
            "[TOKEN USAGE] provider=opencode "
            f"model={self._provider_id}/{self._model_id} "
            f"cost_usd={self._cost_usd}"
        )


def _messages_terminal(payload: Any) -> bool:
    """Whether session messages show a finished (or failed) execution."""
    items = payload.get("data") if isinstance(payload, dict) else payload
    if not isinstance(items, list):
        return False
    for item in items:
        if not isinstance(item, dict):
            continue
        if item.get("type") == "assistant" and item.get("finish"):
            return True
        if item.get("outcome") == "failed":
            return True
    return False
