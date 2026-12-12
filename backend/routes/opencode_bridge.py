"""HTTP endpoint OpenCode plugin tools park on (see opencode_bridge).

Registered in the deferred *generation* route group: bridge calls only
ever happen mid-generation, after the group has loaded for the
``/generate-code`` socket. The per-session token is the only credential,
compared in constant time and never logged; tool arguments can carry
auxiliary credentials, so nothing about a call is echoed back here.
"""

import asyncio
from typing import Any

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel, Field

from agent.providers.opencode_bridge import find_bridge_session

router = APIRouter()

BRIDGE_TOOL_TIMEOUT_SECONDS = 900.0


class BridgeToolRequest(BaseModel):
    # Named exactly as the generated plugin sends it; an alias here only
    # produced a pydantic warning and no effect.
    callId: str
    tool: str
    arguments: dict[str, Any] = Field(default_factory=dict)


@router.post("/api/opencode-bridge/tool")
async def bridge_tool(request: BridgeToolRequest, http_request: Request) -> Any:
    token = http_request.headers.get("x-shot2code-bridge-token", "")
    session = find_bridge_session(token)
    if session is None:
        raise HTTPException(status_code=401, detail="unknown bridge token")

    try:
        return await asyncio.wait_for(
            session.bridge_tool_call(
                request.callId, request.tool, request.arguments
            ),
            timeout=BRIDGE_TOOL_TIMEOUT_SECONDS,
        )
    except asyncio.TimeoutError:
        raise HTTPException(status_code=504, detail="tool bridge timed out")
    except asyncio.CancelledError:
        raise
    except Exception:
        # Generic on purpose: the failure detail a plugin receives becomes
        # part of the model's context, and call arguments are not ours to echo.
        raise HTTPException(status_code=500, detail="tool bridge failed")
