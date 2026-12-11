# pyright: reportUnknownVariableType=false, reportUnknownMemberType=false
"""OpenCode (local service) provider.

OpenCode is an *agent runtime* like the Copilot SDK: given a session it owns
its own loop, its own tools and its own system prompt. Letting it drive a
shot2code generation with its built-in file/shell tools would edit the user's
disk outside the engine's file state, preview streaming and run recording, so
this provider deliberately runs the session the other way round:

* a throwaway session location in a temp directory,
* a deny-all session permission ruleset, so no OpenCode tool (edit, bash,
  web fetch, ...) can execute - verified live against the V2 API, the model
  call still happens,
* shot2code's flattened system+user prompt and screenshot attachments as the
  single user message,
* text deltas streamed back as ``assistant_delta``/``thinking_delta`` events,
  and the finished reply read back from the session messages as the turn text.

The engine then finalizes a tool-less turn exactly as it does for a native
model that answers in text: the single-file HTML in the reply becomes the
preview. That makes this a faithful *generation* path, but it is not the full
tool loop: shot2code's canonical tools (create_file/edit_file, image
generation, web search, screenshot preview) are not available to an OpenCode
variant in this phase, and multi-file stacks degrade to the primary file.
Bridging OpenCode's plugin tool registry back into the engine (the analogue
of ``github_copilot.py``'s parked futures) is the documented follow-up; see
AGENTS.md.

The free-tier pool this provider exists for is OpenCode's own: its models are
listed as free for a limited time, some with daily request limits, and they
require the OpenCode client - which is why this talks to the local service
rather than the hosted inference endpoint. The catalog copy says exactly
that; never "permanently free".
"""

import asyncio
import base64
import shutil
import tempfile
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
from fs_logging.agent_runs import AgentRunRecorder
from opencode_client import (
    OpencodeEndpoint,
    OpencodeGenerationError,
    OpencodeUnavailableError,
    discover_opencode_endpoint,
    make_client,
    stream_events,
)
from provider_errors import category_action, classify_error_text, redact_secrets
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

_RUNTIME_NOTE = """

---
Runtime note from shot2code: you are answering inside shot2code, not in a
code editor. You have no file, shell or search tools in this session and tool
calls will be refused, so do not attempt any. Ignore any instruction above
that tells you to call a tool. Reply with the complete result as your message
text: for a website, the full self-contained HTML document (starting with
<!DOCTYPE html>), with no surrounding explanation of tool usage."""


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
    prompt = "\n\n".join(
        part for part in (system_text, user_text) if part
    ) + _RUNTIME_NOTE
    return prompt, _cap_attachments(files)


def _error_message(error_type: str, message: str, status: int | None) -> str:
    """User wording for a failed OpenCode session, classified like others."""
    text = f"{error_type} {message}"
    category = classify_error_text(text, status)
    headline = "OpenCode could not finish this generation."
    if category == "quota":
        headline = (
            "OpenCode is rate limiting or out of quota right now. Its "
            "free-tier models are offered for a limited time and some carry "
            "daily request limits (see https://opencode.ai/docs/zen/)."
        )
    elif category == "model":
        headline = "OpenCode does not offer the requested model here."
    safe_detail = redact_secrets(" ".join(message.split()))[:300]
    action = category_action(category)
    detail = f" ({safe_detail})" if safe_detail else ""
    return f"{headline} {action}{detail}"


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
    return OpencodeGenerationError(
        _error_message(error_type, message, response.status_code),
        detail=f"{context}: HTTP {response.status_code}",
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
            err_type = error.get("type")
            err_status = error.get("status")
            failure = OpencodeGenerationError(
                _error_message(
                    err_type if isinstance(err_type, str) else "",
                    err_message if isinstance(err_message, str) else "",
                    err_status if isinstance(err_status, int) else None,
                )
            )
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
        recorder: Optional[AgentRunRecorder] = None,
        endpoint: Optional[OpencodeEndpoint] = None,
        location_dir: Optional[str] = None,
    ):
        # The service's own model id, discovered at runtime - never a
        # shot2code enum value (there are no OpenCode members to curate).
        self._model_id = model_id
        self._recorder = recorder
        self._endpoint = endpoint
        self._prompt, self._files = build_opencode_prompt(prompt_messages)
        self._location_dir = location_dir
        self._owns_location = location_dir is None
        self._session_id: Optional[str] = None
        self._stream_task: Optional[asyncio.Task[None]] = None
        self._cost_usd: Optional[float] = None
        self._started = False

    async def _resolve_endpoint(self) -> OpencodeEndpoint:
        if self._endpoint is not None:
            return self._endpoint
        endpoint = discover_opencode_endpoint()
        if endpoint is None:
            raise OpencodeUnavailableError(_UNAVAILABLE_MESSAGE)
        return endpoint

    async def _collect_deltas(
        self,
        endpoint: OpencodeEndpoint,
        session_id: str,
        on_event: EventSink,
        streamed_text: list[str],
        streamed_reasoning: list[str],
    ) -> None:
        """Best-effort live text; the session messages remain authoritative."""
        try:
            async for event in stream_events(endpoint, session_id):
                event_type = event.get("type")
                data = event.get("data")
                if not isinstance(data, dict):
                    continue
                delta = data.get("delta")
                if not isinstance(delta, str) or not delta:
                    continue
                if event_type == "session.text.delta":
                    streamed_text.append(delta)
                    await on_event(StreamEvent(type="assistant_delta", text=delta))
                elif event_type == "session.reasoning.delta":
                    streamed_reasoning.append(delta)
                    await on_event(StreamEvent(type="thinking_delta", text=delta))
        except asyncio.CancelledError:
            raise
        except Exception:
            # A dropped event stream must not fail a generation the session
            # itself completed; messages are fetched authoritatively below.
            return

    async def stream_turn(self, on_event: EventSink) -> ProviderTurn:
        if self._started:
            raise OpencodeGenerationError(
                "OpenCode sessions run a single generation turn."
            )
        self._started = True
        endpoint = await self._resolve_endpoint()
        provider_id, model_id = "opencode", self._model_id

        if self._location_dir is None:
            self._location_dir = tempfile.mkdtemp(prefix="shot2code-opencode-")

        streamed_text: list[str] = []
        streamed_reasoning: list[str] = []

        async with make_client(endpoint) as client:
            created = await client.post(
                "/api/session",
                json={
                    "title": "shot2code generation",
                    "location": {"directory": self._location_dir},
                    "model": {"providerID": provider_id, "id": model_id},
                    # Deny every OpenCode tool: this session must only talk.
                    # shot2code owns files, previews and tool execution.
                    "permissions": [
                        {"action": "*", "resource": "*", "effect": "deny"}
                    ],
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

            self._stream_task = asyncio.ensure_future(
                self._collect_deltas(
                    endpoint, session_id, on_event, streamed_text, streamed_reasoning
                )
            )
            # Give the subscription a moment to attach; live-only events have
            # no replay, and the messages fetch below is the safety net.
            await asyncio.sleep(0.25)

            prompt_body: dict[str, Any] = {"text": self._prompt}
            if self._files:
                prompt_body["files"] = self._files
            prompted = await client.post(
                f"/api/session/{session_id}/prompt", json=prompt_body
            )
            if prompted.status_code >= 400:
                raise _generation_error_from_http(prompted, "sending the prompt")

            waited = await client.post(
                f"/api/experimental/session/{session_id}/wait", json={}
            )
            if waited.status_code >= 400:
                raise _generation_error_from_http(waited, "waiting for the reply")

            messages_response = await client.get(
                f"/api/session/{session_id}/message"
            )
            if messages_response.status_code >= 400:
                raise _generation_error_from_http(
                    messages_response, "reading the reply"
                )
            try:
                session_response = await client.get(f"/api/session/{session_id}")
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

        if self._stream_task is not None:
            self._stream_task.cancel()
            try:
                await self._stream_task
            except (asyncio.CancelledError, Exception):
                pass
            self._stream_task = None

        assistant_text, failure = _assistant_text_and_error(
            messages_response.json()
        )
        if failure is not None:
            raise failure

        emitted = "".join(streamed_text)
        if assistant_text and not emitted:
            await on_event(
                StreamEvent(type="assistant_delta", text=assistant_text)
            )
        elif assistant_text.startswith(emitted) and len(assistant_text) > len(emitted):
            await on_event(
                StreamEvent(
                    type="assistant_delta", text=assistant_text[len(emitted) :]
                )
            )

        if self._recorder is not None:
            self._recorder.record_llm_response(assistant_text, [], None)
        return ProviderTurn(
            assistant_text=assistant_text, tool_calls=[], assistant_turn=None
        )

    async def append_tool_results(
        self,
        turn: ProviderTurn,
        executed_tool_calls: list[ExecutedToolCall],
    ) -> None:
        # No tool calls are ever issued on this path (see module docstring),
        # so the engine never calls this; tolerate it rather than failing a
        # finished generation.
        return None

    def total_cost_usd(self) -> Optional[float]:
        # The session reports its own USD cost (0 for the free-tier pool);
        # unknown until the turn completes.
        return self._cost_usd

    async def close(self) -> None:
        if self._stream_task is not None and not self._stream_task.done():
            self._stream_task.cancel()
            try:
                await self._stream_task
            except (asyncio.CancelledError, Exception):
                pass
            self._stream_task = None
        if self._endpoint is not None or self._session_id is not None:
            endpoint = self._endpoint or discover_opencode_endpoint()
            if endpoint is not None and self._session_id is not None:
                try:
                    async with make_client(
                        endpoint, timeout=5.0
                    ) as client:
                        await client.delete(f"/api/session/{self._session_id}")
                except Exception:
                    pass
        if self._owns_location and self._location_dir:
            shutil.rmtree(Path(self._location_dir), ignore_errors=True)
            self._location_dir = None
        print(
            "[TOKEN USAGE] provider=opencode "
            f"model={self._model_id} "
            f"cost_usd={self._cost_usd}"
        )
