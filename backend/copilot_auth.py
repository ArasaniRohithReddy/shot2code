"""Copilot credential discovery.

The Copilot SDK finds credentials on its own - an explicit token, then a stored
``copilot`` CLI login, then a ``gh auth login``. That means shot2code can often
generate with no configuration at all, but only if we can tell up front whether
those credentials exist. Probing spawns the bundled CLI, so the answer is cached
and refreshed only on request.
"""

import asyncio
import hashlib
from dataclasses import dataclass
from typing import Optional

import copilot

from config import COPILOT_GITHUB_TOKEN


_cached_available: Optional[bool] = None
_cached_login: Optional[str] = None
_cached_models: list[dict[str, object]] = []
_token_snapshots: dict[str, "CopilotAuthSnapshot"] = {}
_probe_lock = asyncio.Lock()
COPILOT_PROBE_TIMEOUT_SECONDS = 30
COPILOT_STOP_TIMEOUT_SECONDS = 5


@dataclass(frozen=True)
class CopilotAuthSnapshot:
    available: bool
    login: str | None
    models: list[dict[str, object]]


async def _inspect_client(client: "copilot.CopilotClient") -> CopilotAuthSnapshot:
    await client.start()
    status = await client.get_auth_status()
    available = bool(getattr(status, "isAuthenticated", False))
    return CopilotAuthSnapshot(
        available=available,
        login=getattr(status, "login", None),
        models=await _collect_models(client) if available else [],
    )


async def _stop_client(client: "copilot.CopilotClient") -> None:
    try:
        await asyncio.wait_for(
            client.stop(),
            timeout=COPILOT_STOP_TIMEOUT_SECONDS,
        )
    except Exception:
        pass


def _inspect_copilot_sync(
    github_token: str | None,
    *,
    use_logged_in_user: bool,
) -> CopilotAuthSnapshot:
    """Run SDK process discovery on a worker loop, never FastAPI's loop."""

    async def run() -> CopilotAuthSnapshot:
        client = copilot.CopilotClient(
            github_token=github_token,
            use_logged_in_user=use_logged_in_user,
            log_level="error",
        )
        try:
            return await asyncio.wait_for(
                _inspect_client(client),
                timeout=COPILOT_PROBE_TIMEOUT_SECONDS,
            )
        finally:
            await _stop_client(client)

    return asyncio.run(run())


async def _inspect_copilot_off_loop(
    github_token: str | None,
    *,
    use_logged_in_user: bool,
) -> CopilotAuthSnapshot:
    return await asyncio.wait_for(
        asyncio.to_thread(
            _inspect_copilot_sync,
            github_token,
            use_logged_in_user=use_logged_in_user,
        ),
        timeout=COPILOT_PROBE_TIMEOUT_SECONDS + COPILOT_STOP_TIMEOUT_SECONDS + 1,
    )


async def probe_copilot_auth(force: bool = False) -> bool:
    """Return whether usable Copilot credentials exist, caching the result."""
    global _cached_available, _cached_login, _cached_models

    if _cached_available is not None and not force:
        return _cached_available

    async with _probe_lock:
        if _cached_available is not None and not force:
            return _cached_available

        try:
            snapshot = await _inspect_copilot_off_loop(
                COPILOT_GITHUB_TOKEN,
                use_logged_in_user=not COPILOT_GITHUB_TOKEN,
            )

            # Publish the cache atomically. The startup probe runs in the
            # background; setting `_cached_available` before list_models()
            # finished let /api/capabilities report "signed in" with an empty
            # list, and Settings never fetched again.
            _cached_models = snapshot.models
            _cached_login = snapshot.login
            _cached_available = snapshot.available
        except TimeoutError:
            print("[copilot] auth probe timed out")
            _cached_available = False
            _cached_login = None
            _cached_models = []
        except Exception as exc:
            print(f"[copilot] auth probe failed: {type(exc).__name__}")
            _cached_available = False
            _cached_login = None
            _cached_models = []

    return _cached_available


async def get_copilot_snapshot(
    github_token: str | None = None,
    force: bool = False,
) -> CopilotAuthSnapshot:
    """Inspect the effective credential without persisting or logging a token."""
    if not github_token:
        await probe_copilot_auth(force=force)
        return CopilotAuthSnapshot(
            available=bool(_cached_available),
            login=_cached_login,
            models=list(_cached_models),
        )

    fingerprint = hashlib.sha256(github_token.encode("utf-8")).hexdigest()
    if not force and fingerprint in _token_snapshots:
        return _token_snapshots[fingerprint]

    async with _probe_lock:
        if not force and fingerprint in _token_snapshots:
            return _token_snapshots[fingerprint]

        try:
            snapshot = await _inspect_copilot_off_loop(
                github_token,
                use_logged_in_user=False,
            )
            _token_snapshots[fingerprint] = snapshot
            return snapshot
        except TimeoutError:
            print("[copilot] token auth probe timed out")
            return CopilotAuthSnapshot(available=False, login=None, models=[])
        except Exception as exc:
            print(f"[copilot] token auth probe failed: {type(exc).__name__}")
            return CopilotAuthSnapshot(available=False, login=None, models=[])


async def _collect_models(client: "copilot.CopilotClient") -> list[dict[str, object]]:
    """Model ids the signed-in account can use, with vision support flagged."""
    models: list[dict[str, object]] = []
    try:
        for model in await client.list_models():
            model_id = getattr(model, "id", None) or getattr(model, "name", None)
            if not model_id:
                continue
            supports = getattr(getattr(model, "capabilities", None), "supports", None)
            models.append(
                {
                    "id": model_id,
                    "name": str(getattr(model, "name", "") or ""),
                    # screenshot-to-code is useless without image input, so the
                    # UI needs to distinguish these.
                    "vision": bool(getattr(supports, "vision", False)),
                }
            )
    except Exception as exc:
        print(f"[copilot] listing models failed: {exc}")
    return models


def copilot_models() -> list[dict[str, object]]:
    """Models captured by the last successful probe."""
    return list(_cached_models)


def is_copilot_available() -> bool:
    """Last probed result. False until :func:`probe_copilot_auth` has run."""
    return bool(_cached_available)


def copilot_login() -> Optional[str]:
    """GitHub login the last probe authenticated as, if any."""
    return _cached_login
