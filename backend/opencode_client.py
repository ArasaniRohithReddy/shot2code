"""Discovery and HTTP access for the user's local OpenCode service.

OpenCode V2 ships TypeScript SDKs: ``@opencode/sdk`` embeds a host in-process
and ``@opencode/client`` is a generated HTTP client for the same API. The
shot2code backend is Python, so the supported boundary from here is that HTTP
API (``https://opencode.ai/docs/build/api``) against the background service the
user already runs - the same process ``opencode`` / ``opencode api`` talk to.

Discovery mirrors what the JS client's ``Service`` API does:

* ``OPENCODE_BASE_URL`` (and optional ``OPENCODE_PASSWORD``) wins when set,
  which is how a packaged or remote ``opencode serve`` is pointed at.
* Otherwise the service registration file left by ``opencode serve
  --service`` is read: ``$XDG_STATE_HOME/opencode/service.json`` or
  ``~/.local/state/opencode/service.json`` (its Windows home is the same
  ``.local\\state`` tree). It carries ``url`` and a per-install ``password``.
* Authentication is HTTP Basic ``opencode:<password>`` (verified against a
  live V2 service); a server registered without a password gets no header.

Nothing here ever returns or logs the password. The model probe is a single
bounded GET so it is safe to call from a request handler, unlike the Copilot
probe which spawns a CLI process.
"""

from __future__ import annotations

import asyncio
import base64
import json
import os
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, AsyncIterator, Optional, cast

import httpx


PROBE_TIMEOUT_SECONDS = 3.0
GENERATION_TIMEOUT_SECONDS = 900.0

_DISCOVERY_CACHE: Optional["OpencodeSnapshot"] = None
_probe_lock = asyncio.Lock()


class OpencodeUnavailableError(Exception):
    """No usable local OpenCode service could be found.

    The message is shown verbatim to end users (variantError), so it must say
    what to do next and must never contain a URL password or stack detail.
    """


class OpencodeGenerationError(Exception):
    """The local OpenCode service ran the session but the model failed.

    Carries the safe, user-facing wording only; upstream payloads are folded
    into ``detail`` after secret redaction in the provider module.
    """

    def __init__(self, message: str, *, detail: str = "") -> None:
        super().__init__(message)
        self.detail = detail


@dataclass(frozen=True)
class OpencodeEndpoint:
    base_url: str
    password: Optional[str] = None
    version: Optional[str] = None

    def headers(self) -> dict[str, str]:
        if not self.password:
            return {}
        token = base64.b64encode(f"opencode:{self.password}".encode()).decode()
        return {"Authorization": f"Basic {token}"}


@dataclass(frozen=True)
class OpencodeModelInfo:
    id: str
    provider_id: str
    vision: bool
    name: str = ""
    tools: bool = False
    chat: bool = False
    enabled: bool = True
    # Every published cost tier is $0 input and output. This is the guardrail
    # that scopes dynamic discovery to OpenCode's free-tier pool: the moment
    # OpenCode prices a model, it drops out of the picker on its own instead
    # of surprising the user with a bill.
    free: bool = False


def is_offerable_service_vision_model(model: OpencodeModelInfo) -> bool:
    """Whether a live service model may be offered for generation.

    Discovery is dynamic (no curated list to keep current), so the filter
    carries the whole policy: it takes image input, reports tool calling,
    is a chat type, and is enabled - for *every* provider the user connected
    in OpenCode (``/connect``), whose models bill to that provider's own
    account. The service's own ``opencode`` provider is the one exception:
    only its $0 free-tier models are offered (every published cost tier
    zero), so a Zen model OpenCode starts charging for drops out instead of
    surprising anyone with a bill.
    """
    if not (model.vision and model.tools and model.chat and model.enabled):
        return False
    if model.provider_id == "opencode":
        return model.free
    return True


# Backwards-compatible name for the free-pool-only reading used by early
# callers/tests; new code should use the service-wide filter above.
def is_offerable_free_vision_model(model: OpencodeModelInfo) -> bool:
    return model.provider_id == "opencode" and is_offerable_service_vision_model(
        model
    )


@dataclass(frozen=True)
class OpencodeSnapshot:
    """One cached answer to "is a local OpenCode service usable right now"."""

    available: bool
    version: Optional[str] = None
    models: tuple[OpencodeModelInfo, ...] = field(default_factory=tuple)


def _registration_candidates() -> list[Path]:
    candidates: list[Path] = []
    xdg_state = os.environ.get("XDG_STATE_HOME", "").strip()
    if xdg_state:
        candidates.append(Path(xdg_state) / "opencode" / "service.json")
    candidates.append(Path.home() / ".local" / "state" / "opencode" / "service.json")
    # Older/secondary Windows installs have been observed here; harmless when
    # absent because every candidate is existence-checked below.
    local_app_data = os.environ.get("LOCALAPPDATA", "").strip()
    if local_app_data:
        candidates.append(Path(local_app_data) / "opencode" / "service.json")
    return candidates


def _endpoint_from_registration(path: Path) -> Optional[OpencodeEndpoint]:
    try:
        payload: Any = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    if not isinstance(payload, dict):
        return None
    url = cast(object, payload.get("url"))
    if not isinstance(url, str) or not url.strip():
        return None
    password = cast(object, payload.get("password"))
    version = cast(object, payload.get("version"))
    return OpencodeEndpoint(
        base_url=url.strip().rstrip("/"),
        password=password if isinstance(password, str) and password else None,
        version=version if isinstance(version, str) and version else None,
    )


def discover_opencode_endpoint() -> Optional[OpencodeEndpoint]:
    """The endpoint to talk to, or ``None`` when no service is registered."""
    base_url = os.environ.get("OPENCODE_BASE_URL", "").strip()
    if base_url:
        password = os.environ.get("OPENCODE_PASSWORD", "").strip() or None
        return OpencodeEndpoint(base_url=base_url.rstrip("/"), password=password)
    for candidate in _registration_candidates():
        if candidate.is_file():
            endpoint = _endpoint_from_registration(candidate)
            if endpoint is not None:
                return endpoint
    return None


def make_client(
    endpoint: OpencodeEndpoint, *, timeout: float = GENERATION_TIMEOUT_SECONDS
) -> httpx.AsyncClient:
    return httpx.AsyncClient(
        base_url=endpoint.base_url,
        headers=endpoint.headers(),
        timeout=timeout,
    )


def _parse_models(payload: Any) -> tuple[OpencodeModelInfo, ...]:
    """Flatten a ``GET /api/model`` body into the fields the catalog needs."""
    raw_payload: object = payload
    raw_items: object = (
        cast(dict[str, object], raw_payload).get("data")
        if isinstance(raw_payload, dict)
        else raw_payload
    )
    if not isinstance(raw_items, list):
        return ()
    items = cast(list[object], raw_items)
    models: list[OpencodeModelInfo] = []
    for item in items:
        if not isinstance(item, dict):
            continue
        model_id = cast(object, item.get("id"))
        provider_id = cast(object, item.get("providerID"))
        if not isinstance(model_id, str) or not isinstance(provider_id, str):
            continue
        capabilities = cast(object, item.get("capabilities"))
        inputs = (
            cast(object, capabilities.get("input"))
            if isinstance(capabilities, dict)
            else None
        )
        vision = isinstance(inputs, list) and "image" in inputs
        tools = (
            cast(object, capabilities.get("tools")) is True
            if isinstance(capabilities, dict)
            else False
        )
        name = cast(object, item.get("name"))
        models.append(
            OpencodeModelInfo(
                id=model_id,
                provider_id=provider_id,
                vision=vision,
                name=name if isinstance(name, str) else "",
                tools=tools,
                chat=cast(object, item.get("type")) == "chat",
                enabled=cast(object, item.get("enabled")) is not False,
                free=_is_free_model(cast(object, item.get("cost"))),
            )
        )
    return tuple(models)


def _is_free_model(cost: object) -> bool:
    """True only when the service publishes cost tiers at $0 across the board.

    A model with no published tiers cannot be proven free, so it is not
    offered: dynamic discovery must never guess a price of zero.
    """
    if not isinstance(cost, list) or not cost:
        return False
    for tier in cast(list[object], cost):
        if not isinstance(tier, dict):
            return False
        tier_map = cast(dict[str, object], tier)
        if cast(object, tier_map.get("input")) != 0:
            return False
        if cast(object, tier_map.get("output")) != 0:
            return False
    return True


async def _probe_endpoint(endpoint: OpencodeEndpoint) -> OpencodeSnapshot:
    async with make_client(endpoint, timeout=PROBE_TIMEOUT_SECONDS) as client:
        response = await client.get("/api/model")
        response.raise_for_status()
        payload = response.json()
    return OpencodeSnapshot(
        available=True,
        version=endpoint.version,
        models=_parse_models(payload),
    )


async def get_opencode_snapshot(
    *, force: bool = False, endpoint: Optional[OpencodeEndpoint] = None
) -> OpencodeSnapshot:
    """Whether the local service answers, and which models it lists.

    Cached like the Copilot probe; ``force`` (the Settings refresh) re-probes.
    An explicitly-passed endpoint always probes fresh so tests and a changed
    ``OPENCODE_BASE_URL`` never see a stale discovery.
    """
    global _DISCOVERY_CACHE
    if endpoint is None and _DISCOVERY_CACHE is not None and not force:
        return _DISCOVERY_CACHE

    async with _probe_lock:
        if endpoint is None and _DISCOVERY_CACHE is not None and not force:
            return _DISCOVERY_CACHE
        resolved = endpoint or discover_opencode_endpoint()
        if resolved is None:
            snapshot = OpencodeSnapshot(available=False)
        else:
            try:
                snapshot = await _probe_endpoint(resolved)
            except Exception as exc:
                print(f"[opencode] local service probe failed: {type(exc).__name__}")
                snapshot = OpencodeSnapshot(available=False)
        if endpoint is None:
            _DISCOVERY_CACHE = snapshot
        return snapshot


async def probe_opencode(force: bool = False) -> bool:
    """Startup/capabilities probe: is a local OpenCode service usable."""
    return (await get_opencode_snapshot(force=force)).available


def is_opencode_available() -> bool:
    """Last probed result. False until :func:`get_opencode_snapshot` ran."""
    return bool(_DISCOVERY_CACHE and _DISCOVERY_CACHE.available)


async def stream_events(
    endpoint: OpencodeEndpoint,
    session_id: str,
    *,
    types: tuple[str, ...] = (
        "session.text.delta",
        "session.reasoning.delta",
        "session.execution.succeeded",
        "session.execution.failed",
        "session.tool.input.started",
        "session.tool.success",
        "session.tool.failed",
    ),
) -> AsyncIterator[dict[str, Any]]:
    """One filtered SSE subscription, yielded as parsed event objects.

    Live-only with no replay (the API contract): callers must subscribe
    before prompting the session. This is a best-effort feed - the provider
    treats the session messages as authoritative and tolerates this ending.
    """
    # Repeated query params, NOT comma-joined: verified live against
    # V2.4.4 - `?types=a,b` is rejected (400 InvalidRequestError, the whole
    # string parsed as one enum value) while `?types=a&types=b` streams.
    # The comma form silently killed this feed (collector swallows stream
    # errors by design) and every delta arrived via the message poller.
    params = [("types", event_type) for event_type in types]
    async with make_client(endpoint) as client:
        async with client.stream(
            "GET", "/api/event", params=cast(Any, params)
        ) as response:
            response.raise_for_status()
            async for line in response.aiter_lines():
                if not line.startswith("data:"):
                    continue
                try:
                    event: Any = json.loads(line[len("data:") :].strip())
                except ValueError:
                    continue
                if not isinstance(event, dict):
                    continue
                data = cast(object, event.get("data"))
                if isinstance(data, dict) and data.get("sessionID") == session_id:
                    yield event
