# pyright: reportUnknownVariableType=false, reportUnknownMemberType=false
"""Parked-tool-call registry for OpenCode plugin tools.

The OpenCode side of the bridge is a generated V2 plugin running *inside*
the user's OpenCode server. Its tool executors cannot touch shot2code's
engine directly, so each canonical tool call is POSTed to
``/api/opencode-bridge/tool`` and parks there on a future owned by the
provider session - the same pattern ``github_copilot.py`` uses with SDK
handler callbacks, transported over HTTP instead of in-process.

Sessions register under a per-session bearer token embedded in their
generated plugin file (which lives only in that session's throwaway temp
location and is deleted on close). The registry itself holds no secrets
and logs nothing about call arguments, which can carry credentials for
auxiliary tools.
"""

from __future__ import annotations

import base64
import json
from typing import Any, Dict, List, Protocol

from agent.tools import ToolExecutionResult


class BridgeToolSession(Protocol):
    """What the route needs from a live OpenCode provider session."""

    async def bridge_tool_call(
        self, call_id: str, name: str, arguments: Dict[str, Any]
    ) -> Dict[str, Any]:
        ...


_sessions: Dict[str, BridgeToolSession] = {}


def register_bridge_session(token: str, session: BridgeToolSession) -> None:
    _sessions[token] = session


def unregister_bridge_session(token: str) -> None:
    _sessions.pop(token, None)


def get_bridge_session(token: str) -> BridgeToolSession | None:
    return _sessions.get(token)


def find_bridge_session(token: str) -> BridgeToolSession | None:
    """Constant-time token lookup for the HTTP boundary (no oracle)."""
    import hmac

    for known_token, session in list(_sessions.items()):
        if hmac.compare_digest(known_token, token):
            return session
    return None


def tool_result_to_bridge_payload(result: ToolExecutionResult) -> Dict[str, Any]:
    """Engine tool result -> the JSON the plugin turns into tool content.

    Text mirrors the Copilot bridge (the result payload as JSON); multimodal
    parts become file content for the model - inline bytes as a ``data:``
    URI, public URLs as-is, exactly the two sources ``ToolMultimodalPart``
    allows.
    """
    payload = getattr(result, "result", None)
    try:
        text = json.dumps(payload, ensure_ascii=False)
    except (TypeError, ValueError):
        text = str(payload)

    files: List[Dict[str, Any]] = []
    for part in getattr(result, "multimodal_parts", None) or []:
        data_bytes: bytes | None = getattr(part, "data", None)
        mime_type = getattr(part, "mime_type", "image/png")
        if data_bytes is not None:
            uri = (
                f"data:{mime_type};base64,"
                + base64.b64encode(data_bytes).decode("ascii")
            )
        else:
            uri = getattr(part, "image_url", None)
            if not uri:
                continue
        files.append(
            {
                "uri": uri,
                "mime": mime_type,
                "name": getattr(part, "display_name", "image"),
            }
        )
    return {"text": text, "files": files}
