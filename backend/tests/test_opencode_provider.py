"""OpenCode local-service provider: discovery, catalog and session bridge.

The live service cannot be a test dependency, so HTTP is faked with an
httpx MockTransport and the SSE feed is replaced with a canned async
iterator. What these pin down is shot2code's contract: discovery never
returns a password, the catalog only offers vision models the running
service still lists (with hedged free-tier wording), sessions bridge
canonical tools through parked plugin calls, and dangerous built-ins stay
denied unless explicitly opted in.
"""

import base64
import json
from typing import Any

import httpx
import pytest

import opencode_client
from agent.providers import opencode as opencode_provider_module
from agent.providers.factory import create_provider_session
from agent.providers.base import ExecutedToolCall
from agent.providers.opencode import (
    OpencodeProviderSession,
    _assistant_text_and_error,
    build_opencode_prompt,
    render_opencode_plugin,
)
from agent.tools import CanonicalToolDefinition, ToolCall, ToolExecutionResult
from integrations.config import parse_opencode_selection_id
from llm import Llm
from model_catalog import (
    OPENCODE_FREE_MODELS_NOTE,
    LiveOpencodeModel,
    ModelRunSpec,
    ProviderCredentials,
    build_catalog,
    filter_run_specs,
    parse_model_selections,
)
from routes.generate_code import ModelSelectionStage
from opencode_client import (
    OpencodeEndpoint,
    OpencodeGenerationError,
    OpencodeUnavailableError,
    discover_opencode_endpoint,
    is_offerable_service_vision_model,
)


FAKE_ENDPOINT = OpencodeEndpoint(
    base_url="http://127.0.0.1:4096", password="test-password", version="2.0.0"
)

MODEL_PAYLOAD: dict[str, Any] = {
    "data": [
        {
            "id": "muse-ember-1.1-free",
            "providerID": "opencode",
            "name": "Muse Ember 1.1 Free",
            "type": "chat",
            "enabled": True,
            "capabilities": {"input": ["text", "image", "video"], "tools": True},
            "cost": [{"input": 0, "output": 0}],
        },
        {
            "id": "big-pickle",
            "providerID": "opencode",
            "name": "Big Pickle",
            "type": "chat",
            "enabled": True,
            "capabilities": {"input": ["text"], "tools": True},
            "cost": [{"input": 0, "output": 0}],
        },
        {
            "id": "brand-new-vision-free",
            "providerID": "opencode",
            "name": "Brand New Vision Free",
            "type": "chat",
            "enabled": True,
            "capabilities": {"input": ["text", "image"], "tools": True},
            "cost": [{"input": 0, "output": 0}],
        },
        {
            "id": "priced-vision",
            "providerID": "opencode",
            "name": "Priced Vision",
            "type": "chat",
            "enabled": True,
            "capabilities": {"input": ["text", "image"], "tools": True},
            "cost": [{"input": 2, "output": 10}],
        },
        {
            "id": "someone-elses-model",
            "providerID": "anthropic",
            "name": "Someone Else's",
            "type": "chat",
            "enabled": True,
            "capabilities": {"input": ["text", "image"], "tools": True},
            "cost": [{"input": 3, "output": 15}],
        },
    ]
}


def _mock_client_factory(calls: list[httpx.Request], payloads: dict[str, Any]):
    def handler(request: httpx.Request) -> httpx.Response:
        calls.append(request)
        key = f"{request.method} {request.url.path}"
        if key in payloads:
            status, body = payloads[key]
            return httpx.Response(status, json=body) if body is not None else httpx.Response(status)
        return httpx.Response(404, json={"message": "no fixture"})

    transport = httpx.MockTransport(handler)

    def make_client(endpoint: OpencodeEndpoint, *, timeout: float = 900.0) -> httpx.AsyncClient:
        return httpx.AsyncClient(
            base_url=endpoint.base_url,
            headers=endpoint.headers(),
            transport=transport,
            timeout=timeout,
        )

    return make_client


class TestDiscovery:
    def test_env_override_wins(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        monkeypatch.setenv("OPENCODE_BASE_URL", "http://127.0.0.1:7777/")
        monkeypatch.setenv("OPENCODE_PASSWORD", "pw")
        endpoint = discover_opencode_endpoint()
        assert endpoint is not None
        assert endpoint.base_url == "http://127.0.0.1:7777"
        assert endpoint.password == "pw"

    def test_registration_file_is_parsed(
        self, monkeypatch: pytest.MonkeyPatch, tmp_path: Any
    ) -> None:
        monkeypatch.delenv("OPENCODE_BASE_URL", raising=False)
        state_dir = tmp_path / "opencode"
        state_dir.mkdir(parents=True)
        (state_dir / "service.json").write_text(
            json.dumps(
                {
                    "url": "http://127.0.0.1:28894",
                    "password": "s3cret",
                    "version": "2.4.4",
                    "pid": 123,
                }
            ),
            encoding="utf-8",
        )
        monkeypatch.setenv("XDG_STATE_HOME", str(tmp_path))
        endpoint = discover_opencode_endpoint()
        assert endpoint is not None
        assert endpoint.base_url == "http://127.0.0.1:28894"
        assert endpoint.version == "2.4.4"
        # The password is usable for auth but never part of the repr surface
        # the catalog/logs print.
        header = endpoint.headers()["Authorization"]
        scheme, token = header.split(" ", 1)
        assert scheme == "Basic"
        assert base64.b64decode(token).decode() == "opencode:s3cret"

    def test_malformed_registration_is_ignored(
        self, monkeypatch: pytest.MonkeyPatch, tmp_path: Any
    ) -> None:
        monkeypatch.delenv("OPENCODE_BASE_URL", raising=False)
        state_dir = tmp_path / "opencode"
        state_dir.mkdir(parents=True)
        (state_dir / "service.json").write_text("{not json", encoding="utf-8")
        monkeypatch.setenv("XDG_STATE_HOME", str(tmp_path))
        monkeypatch.setattr(
            opencode_client,
            "_registration_candidates",
            lambda: [state_dir / "service.json"],
        )
        assert discover_opencode_endpoint() is None

    async def test_snapshot_parses_models_and_vision(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        calls: list[httpx.Request] = []
        monkeypatch.setattr(
            opencode_client,
            "make_client",
            _mock_client_factory(calls, {"GET /api/model": (200, MODEL_PAYLOAD)}),
        )
        snapshot = await opencode_client.get_opencode_snapshot(
            force=True, endpoint=FAKE_ENDPOINT
        )
        assert snapshot.available is True
        by_id = {model.id: model for model in snapshot.models}
        assert by_id["muse-ember-1.1-free"].vision is True
        assert by_id["big-pickle"].vision is False
        assert by_id["someone-elses-model"].provider_id == "anthropic"
        # The dynamic guardrails: vision + tools + chat + enabled for every
        # provider the service lists (connected providers bill their own
        # accounts), plus $0-only for the service's own free pool - a priced
        # model under the `opencode` provider itself is never offerable,
        # while the same-priced model from a connected provider is.
        offerable = {
            (model.provider_id, model.id)
            for model in snapshot.models
            if is_offerable_service_vision_model(model)
        }
        assert offerable == {
            ("opencode", "muse-ember-1.1-free"),
            ("opencode", "brand-new-vision-free"),
            ("anthropic", "someone-elses-model"),
        }
        assert by_id["priced-vision"].free is False


class TestCatalog:
    def _catalog(self, **overrides: Any) -> Any:
        credentials = ProviderCredentials(
            opencode_available=True,
            opencode_version="2.4.4",
            opencode_models=(
                LiveOpencodeModel(id="muse-ember-1.1-free", name="Muse Ember 1.1 Free"),
                LiveOpencodeModel(
                    id="brand-new-vision-free", name="Brand New Vision Free"
                ),
            ),
            **overrides,
        )
        return build_catalog(credentials)

    def test_live_models_are_offered_dynamically_without_curation(self) -> None:
        # The point of the design: a model id shot2code has never seen is
        # offerable the moment the service lists it, with the service's own
        # display name. No enum entry, no table to maintain.
        catalog = self._catalog()
        provider = next(p for p in catalog.providers if p.id == "opencode")
        assert provider.available is True
        assert provider.credential_source == "local"
        assert provider.source_kind == "discovered"
        assert [m.id for m in provider.models] == [
            "opencode/brand-new-vision-free",
            "opencode/muse-ember-1.1-free",
        ]
        by_id = {m.id: m for m in provider.models}
        new_model = by_id["opencode/brand-new-vision-free"]
        assert new_model.label == "Brand New Vision Free"
        assert new_model.provider == "opencode"
        assert new_model.runtime == "opencode"
        assert new_model.wire_model == "brand-new-vision-free"
        assert new_model.supports_video is False
        # The neutral template is internal only.
        assert new_model.model is not None

    def test_connected_provider_models_are_offered_with_their_provider(
        self,
    ) -> None:
        # A provider connected via OpenCode `/connect` lists its models
        # through the same service; they appear under the OpenCode group
        # with provider-qualified identities (billed by that provider).
        from model_catalog import ProviderCredentials as _Creds

        catalog = build_catalog(
            _Creds(
                opencode_available=True,
                opencode_version="2.4.4",
                opencode_models=(
                    LiveOpencodeModel(
                        id="claude-sonnet-4-5",
                        name="Claude Sonnet 4.5",
                        provider_id="anthropic",
                    ),
                ),
            )
        )
        provider = next(p for p in catalog.providers if p.id == "opencode")
        [model] = provider.models
        assert model.id == "opencode/anthropic/claude-sonnet-4-5"
        assert model.label == "Claude Sonnet 4.5"
        assert model.family == "anthropic · Claude Sonnet 4.5"
        assert model.runtime == "opencode"
        assert model.wire_model == "claude-sonnet-4-5"
        assert model.model is not None

    def test_unavailable_service_offers_nothing(self) -> None:
        catalog = build_catalog(ProviderCredentials())
        provider = next(p for p in catalog.providers if p.id == "opencode")
        assert provider.available is False
        assert provider.models == ()
        assert provider.credential_source is None
        assert "OPENCODE_BASE_URL" in provider.detail

    def test_free_tier_wording_is_hedged_and_attributed(self) -> None:
        # Mirrors the web-search allowance tests: the number may age, the
        # hedging may not disappear.
        assert "limited time" in OPENCODE_FREE_MODELS_NOTE
        assert "https://opencode.ai/docs/zen/" in OPENCODE_FREE_MODELS_NOTE
        lowered = OPENCODE_FREE_MODELS_NOTE.lower()
        assert "permanently free" not in lowered
        assert "unlimited" not in lowered
        catalog = self._catalog()
        provider = next(p for p in catalog.providers if p.id == "opencode")
        assert OPENCODE_FREE_MODELS_NOTE in provider.detail

    def test_selection_is_dropped_with_reason_when_service_is_gone(self) -> None:
        specs, unknown = parse_model_selections(
            ["opencode/muse-ember-1.1-free"]
        )
        assert unknown == ()
        result = filter_run_specs(
            specs, build_catalog(ProviderCredentials())
        )
        assert result.specs == ()
        assert result.dropped[0].reason == (
            "no local OpenCode service configured"
        )

    def test_retired_model_is_dropped_when_service_no_longer_lists_it(
        self,
    ) -> None:
        specs, _unknown = parse_model_selections(
            ["opencode/retired-model-free"]
        )
        result = filter_run_specs(specs, self._catalog())
        assert result.specs == ()
        assert "not offering this model right now" in result.dropped[0].reason


class TestModelIdentity:
    def test_selection_id_round_trips_a_discovered_model_id(self) -> None:
        # Legacy free-pool shape (saved selections from the free-only catalog).
        assert parse_opencode_selection_id("opencode/brand-new-vision-free") == (
            "opencode",
            "brand-new-vision-free",
        )
        # Connected-provider shape: provider segment + encoded model id.
        assert parse_opencode_selection_id(
            "opencode/anthropic/claude-sonnet-4-5"
        ) == ("anthropic", "claude-sonnet-4-5")
        assert parse_opencode_selection_id("opencode/") is None
        assert parse_opencode_selection_id("gpt-5.5 (high thinking)") is None
        specs, unknown = parse_model_selections(
            ["opencode/brand-new-vision-free"]
        )
        assert unknown == ()
        assert specs[0].is_opencode is True
        assert specs[0].runtime == "opencode"
        assert specs[0].wire_model == "brand-new-vision-free"
        assert specs[0].opencode_provider_id == "opencode"
        assert specs[0].selection_id == "opencode/brand-new-vision-free"

        connected, unknown_connected = parse_model_selections(
            ["opencode/anthropic/claude-sonnet-4-5"]
        )
        assert unknown_connected == ()
        assert connected[0].opencode_provider_id == "anthropic"
        assert connected[0].wire_model == "claude-sonnet-4-5"
        assert connected[0].selection_id == "opencode/anthropic/claude-sonnet-4-5"

    def test_factory_builds_a_session_without_any_key(self) -> None:
        session = create_provider_session(
            model=Llm.GPT_5_5_NONE,
            prompt_messages=[{"role": "user", "content": "hi"}],
            should_generate_images=False,
            openai_api_key=None,
            openai_base_url=None,
            anthropic_api_key=None,
            gemini_api_key=None,
            replicate_api_key=None,
            opencode_model_ref=("opencode", "brand-new-vision-free"),
        )
        assert isinstance(session, OpencodeProviderSession)


class TestPromptFlattening:
    def test_system_text_and_image_data_url(self) -> None:
        prompt, files = build_opencode_prompt(
            [
                {"role": "system", "content": "SYS"},
                {
                    "role": "user",
                    "content": [
                        {"type": "text", "text": "look"},
                        {
                            "type": "image_url",
                            "image_url": {"url": "data:image/png;base64,AAA"},
                        },
                    ],
                },
            ]
        )
        assert prompt.startswith("SYS")
        assert "look" in prompt
        # The runtime note must override tool instructions in the prompt.
        assert "no file, shell or search tools" in prompt
        assert files == [{"uri": "data:image/png;base64,AAA"}]

    def test_remote_image_degrades_to_a_reference(self) -> None:
        prompt, files = build_opencode_prompt(
            [
                {
                    "role": "user",
                    "content": [
                        {
                            "type": "image_url",
                            "image_url": {"url": "https://example.com/a.png"},
                        }
                    ],
                }
            ]
        )
        assert files == []
        assert "[image 1: https://example.com/a.png]" in prompt

    def test_attachments_are_capped(self) -> None:
        messages: list[Any] = [
            {
                "role": "user",
                "content": [
                    {
                        "type": "image_url",
                        "image_url": {"url": f"data:image/png;base64,{i}"},
                    }
                    for i in range(9)
                ],
            }
        ]
        _, files = build_opencode_prompt(messages)  # type: ignore[arg-type]
        assert len(files) == 5
        assert files[0]["uri"].endswith(",0")
        assert files[-1]["uri"].endswith(",8")

    def test_video_is_flattened_to_frames(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        monkeypatch.setattr(
            opencode_provider_module,
            "extract_evenly_spaced_frames",
            lambda _data: [b"frame-one"],
        )
        prompt, files = build_opencode_prompt(
            [
                {
                    "role": "user",
                    "content": [
                        {
                            "type": "image_url",
                            "image_url": {"url": "data:video/mp4;base64,AAAA"},
                        }
                    ],
                }
            ]
        )
        assert "frames sampled" in prompt
        assert files == [
            {
                "uri": "data:image/png;base64,"
                + base64.b64encode(b"frame-one").decode()
            }
        ]


def _session_payloads(messages_body: Any) -> dict[str, Any]:
    return {
        "POST /api/session": (
            200,
            {"data": {"id": "ses_test123", "cost": 0}},
        ),
        "POST /api/session/ses_test123/prompt": (200, {"data": {"id": "msg_1"}}),
        "POST /api/experimental/session/ses_test123/wait": (204, None),
        "GET /api/session/ses_test123/message": (200, messages_body),
        "GET /api/session/ses_test123": (200, {"data": {"cost": 0}}),
        "DELETE /api/session/ses_test123": (204, None),
    }


async def _no_events(*_args: Any, **_kwargs: Any) -> Any:
    if False:
        yield {}  # pragma: no cover - makes this an async generator


class TestProviderTurn:
    async def test_successful_turn_streams_and_returns_text(
        self, monkeypatch: pytest.MonkeyPatch, tmp_path: Any
    ) -> None:
        calls: list[httpx.Request] = []
        html = "<!DOCTYPE html><html><body>hi</body></html>"
        monkeypatch.setattr(
            opencode_provider_module,
            "make_client",
            _mock_client_factory(
                calls,
                _session_payloads(
                    {
                        "data": [
                            {"type": "user", "text": "build it"},
                            {
                                "type": "assistant",
                                "finish": "stop",
                                "content": [
                                    {"type": "reasoning", "text": "thinking"},
                                    {"type": "text", "text": html},
                                ],
                            },
                        ]
                    }
                ),
            ),
        )
        monkeypatch.setattr(
            opencode_provider_module, "stream_events", _no_events
        )

        session = OpencodeProviderSession(
            model_id="muse-ember-1.1-free",
            prompt_messages=[
                {"role": "system", "content": "SYS"},
                {
                    "role": "user",
                    "content": [
                        {"type": "text", "text": "build it"},
                        {
                            "type": "image_url",
                            "image_url": {"url": "data:image/png;base64,AAA"},
                        },
                    ],
                },
            ],
            endpoint=FAKE_ENDPOINT,
            location_dir=str(tmp_path),
        )
        events: list[Any] = []

        async def on_event(event: Any) -> None:
            events.append(event)

        turn = await session.stream_turn(on_event)
        assert turn.tool_calls == []
        assert turn.assistant_text == html
        assert session.total_cost_usd() == 0.0
        assert [e.text for e in events if e.type == "assistant_delta"] == [html]

        by_key = {f"{r.method} {r.url.path}": r for r in calls}
        create_body = json.loads(by_key["POST /api/session"].content)
        assert create_body["model"] == {
            "providerID": "opencode",
            "id": "muse-ember-1.1-free",
        }
        # Dangerous tools are denied by name; a blanket "*" deny must never
        # come back (it makes the live service fail every generation with a
        # spurious free-limit 429 - verified against V2.4.4).
        permissions = create_body["permissions"]
        denied_actions = {
            rule["action"] for rule in permissions if rule["effect"] == "deny"
        }
        assert denied_actions == {
            "shell",
            "edit",
            "webfetch",
            "websearch",
            "external_directory",
            "subagent",
            "question",
        }
        assert "*" not in denied_actions
        prompt_body = json.loads(
            by_key["POST /api/session/ses_test123/prompt"].content
        )
        assert "SYS" in prompt_body["text"]
        assert prompt_body["files"] == [{"uri": "data:image/png;base64,AAA"}]
        await session.close()

    async def test_free_limit_failure_is_classified_with_hedged_wording(
        self, monkeypatch: pytest.MonkeyPatch, tmp_path: Any
    ) -> None:
        calls: list[httpx.Request] = []
        monkeypatch.setattr(
            opencode_provider_module,
            "make_client",
            _mock_client_factory(
                calls,
                _session_payloads(
                    {
                        "data": [
                            {
                                "type": "idle",
                                "outcome": "failed",
                                "error": {
                                    "type": "provider.free-limit",
                                    "message": "Free usage limit reached.",
                                    "status": 429,
                                },
                            }
                        ]
                    }
                ),
            ),
        )
        monkeypatch.setattr(
            opencode_provider_module, "stream_events", _no_events
        )
        session = OpencodeProviderSession(
            model_id="muse-ember-1.1-free",
            prompt_messages=[{"role": "user", "content": "hi"}],
            endpoint=FAKE_ENDPOINT,
            location_dir=str(tmp_path),
        )

        async def on_event(_event: Any) -> None:
            return None

        with pytest.raises(OpencodeGenerationError) as raised:
            await session.stream_turn(on_event)
        # The provider carries only the upstream wording; provider_errors
        # composes the user-facing message (with the hedged free-tier note)
        # exactly once - composing in both places nested it in the UI.
        assert str(raised.value) == "Free usage limit reached."
        from provider_errors import classify_provider_error

        info = classify_provider_error(raised.value, "opencode")
        assert info.category == "quota"
        assert info.message.count("rate limiting or out of quota") == 1
        assert "limited time" in info.message
        assert "opencode.ai/docs/zen" in info.message
        assert "Free usage limit reached." in info.message
        await session.close()

    async def test_missing_service_fails_before_any_http(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        monkeypatch.setattr(
            opencode_provider_module,
            "discover_opencode_endpoint",
            lambda: None,
        )
        session = OpencodeProviderSession(
            model_id="muse-ember-1.1-free",
            prompt_messages=[{"role": "user", "content": "hi"}],
        )

        async def on_event(_event: Any) -> None:
            return None

        with pytest.raises(OpencodeUnavailableError) as raised:
            await session.stream_turn(on_event)
        assert "OPENCODE_BASE_URL" in str(raised.value)


class TestGenerationSelectionCounts:
    """One pick must run one variant; no pick runs the automatic lineup.

    Regression: the generation-side catalog used to be built without the
    OpenCode fields, so a single explicit OpenCode pick filtered out and
    the stage silently fell back to four automatic variants.
    """

    def _stage(self) -> ModelSelectionStage:
        from unittest.mock import AsyncMock

        return ModelSelectionStage(AsyncMock())

    _OPENCODE_FIELDS: dict[str, Any] = {
        "opencode_available": True,
        "opencode_version": "2.4.4",
        "opencode_models": (
            LiveOpencodeModel(id="muse-ember-1.1-free", name="Muse Ember 1.1 Free"),
        ),
    }

    async def test_single_opencode_pick_runs_exactly_one_variant(self) -> None:
        selection = await self._stage().select_models(
            generation_type="create",
            input_mode="image",
            openai_api_key="key",
            anthropic_api_key="key",
            gemini_api_key="key",
            selected_specs=[ModelRunSpec.opencode("opencode", "muse-ember-1.1-free")],
            **self._OPENCODE_FIELDS,
        )
        assert [spec.selection_id for spec in selection.specs] == [
            "opencode/muse-ember-1.1-free"
        ]
        assert selection.specs[0].is_opencode is True

    async def test_no_pick_runs_four_automatic_variants(self) -> None:
        selection = await self._stage().select_models(
            generation_type="create",
            input_mode="image",
            openai_api_key="key",
            anthropic_api_key="key",
            gemini_api_key="key",
            **self._OPENCODE_FIELDS,
        )
        assert len(selection.specs) == 4
        assert all(not spec.is_opencode for spec in selection.specs)

    async def test_pick_without_service_falls_back_and_says_so(self) -> None:
        selection = await self._stage().select_models(
            generation_type="create",
            input_mode="image",
            openai_api_key="key",
            anthropic_api_key="key",
            gemini_api_key="key",
            selected_specs=[ModelRunSpec.opencode("opencode", "muse-ember-1.1-free")],
        )
        assert len(selection.specs) == 4
        assert "Fell back to automatic model selection." in selection.notices
        # The skipped pick is named in the notice (the auto path reports
        # dropped ids there, not in ModelSelection.dropped).
        assert any(
            "opencode/muse-ember-1.1-free" in notice
            and "no local OpenCode service configured" in notice
            for notice in selection.notices
        )


class TestBuiltinOptIns:
    def test_permissions_deny_dangerous_tools_by_default(self) -> None:
        session = OpencodeProviderSession(
            model_id="muse-ember-1.1-free", prompt_messages=[]
        )
        actions = {rule["action"] for rule in session._permissions()}
        assert {"shell", "edit", "webfetch", "websearch"} <= actions
        assert "*" not in actions

    def test_opt_ins_lift_only_their_own_denies(self) -> None:
        session = OpencodeProviderSession(
            model_id="muse-ember-1.1-free",
            prompt_messages=[],
            builtin_tools_enabled=True,
        )
        actions = {rule["action"] for rule in session._permissions()}
        assert "shell" not in actions and "edit" not in actions
        # Web fetch is a separate opt-in and stays denied here.
        assert "webfetch" in actions and "websearch" in actions

        fetch_session = OpencodeProviderSession(
            model_id="muse-ember-1.1-free",
            prompt_messages=[],
            builtin_tools_enabled=True,
            builtin_web_fetch_enabled=True,
        )
        fetch_actions = {rule["action"] for rule in fetch_session._permissions()}
        assert "webfetch" not in fetch_actions
        # Questioning the user mid-run can only hang a headless generation.
        assert "question" in fetch_actions


class TestPluginBridge:
    def test_rendered_plugin_registers_canonical_tools(self) -> None:
        source = render_opencode_plugin(
            [
                CanonicalToolDefinition(
                    name="create_file",
                    description="Create it.",
                    parameters={"type": "object", "properties": {}},
                )
            ],
            "http://127.0.0.1:7001",
            "tok123",
        )
        assert '"name": "create_file"' in source
        assert "http://127.0.0.1:7001" in source
        assert "tok123" in source
        assert "shot2code-tools" in source
        assert "codemode: false" in source

    async def test_bridged_tool_call_round_trips_through_the_engine(
        self, monkeypatch: pytest.MonkeyPatch, tmp_path: Any
    ) -> None:
        import asyncio

        state: dict[str, Any] = {"tool_done": False, "prompt_body": None}
        calls: list[httpx.Request] = []

        def handler(request: httpx.Request) -> httpx.Response:
            calls.append(request)
            path = request.url.path
            if request.method == "POST" and path == "/api/session":
                return httpx.Response(200, json={"data": {"id": "ses_bridge"}})
            if request.method == "GET" and path == "/api/plugin":
                return httpx.Response(
                    200,
                    json={
                        "data": [
                            {
                                "id": "shot2code-tools",
                                "state": {"status": "active"},
                            }
                        ]
                    },
                )
            if request.method == "POST" and path.endswith("/prompt"):
                state["prompt_body"] = json.loads(request.content)
                return httpx.Response(200, json={"data": {"id": "msg_1"}})
            if request.method == "GET" and path.endswith("/message"):
                if not state["tool_done"]:
                    return httpx.Response(
                        200, json={"data": [{"type": "user", "text": "build"}]}
                    )
                return httpx.Response(
                    200,
                    json={
                        "data": [
                            {
                                "type": "assistant",
                                "finish": "stop",
                                "content": [{"type": "text", "text": "created"}],
                            }
                        ]
                    },
                )
            if request.method == "GET" and path == "/api/session/ses_bridge":
                return httpx.Response(200, json={"data": {"cost": 0}})
            if request.method == "DELETE":
                return httpx.Response(204)
            return httpx.Response(404, json={"message": "no fixture"})

        transport = httpx.MockTransport(handler)

        def make_client(endpoint: Any, *, timeout: float = 900.0) -> httpx.AsyncClient:
            return httpx.AsyncClient(
                base_url=endpoint.base_url,
                headers=endpoint.headers(),
                transport=transport,
                timeout=timeout,
            )

        monkeypatch.setattr(opencode_provider_module, "make_client", make_client)
        monkeypatch.setattr(opencode_provider_module, "stream_events", _no_events)

        session = OpencodeProviderSession(
            model_id="muse-ember-1.1-free",
            prompt_messages=[
                {"role": "system", "content": "SYS"},
                {"role": "user", "content": "build it"},
            ],
            endpoint=FAKE_ENDPOINT,
            location_dir=str(tmp_path),
            tools=[
                CanonicalToolDefinition(
                    name="create_file",
                    description="Create the file.",
                    parameters={"type": "object", "properties": {}},
                )
            ],
            backend_base_url="http://127.0.0.1:7001",
        )
        events: list[Any] = []

        async def on_event(event: Any) -> None:
            events.append(event)

        bridge_task = asyncio.create_task(
            session.bridge_tool_call(
                "call-1", "create_file", {"content": "<html>hi</html>"}
            )
        )
        turn = await session.stream_turn(on_event)
        assert [(c.id, c.name) for c in turn.tool_calls] == [
            ("call-1", "create_file")
        ]
        assert turn.tool_calls[0].arguments == {"content": "<html>hi</html>"}
        # Plugin was written into the session location before prompting.
        plugin_file = (
            tmp_path / ".opencode" / "plugins" / "shot2code-tools" / "index.ts"
        )
        assert plugin_file.is_file()
        assert "create_file" in plugin_file.read_text(encoding="utf-8")
        assert "shot2code's own" in state["prompt_body"]["text"]

        await session.append_tool_results(
            turn,
            [
                ExecutedToolCall(
                    tool_call=turn.tool_calls[0],
                    result=ToolExecutionResult(
                        ok=True,
                        result={"path": "index.html"},
                        summary={"ok": True},
                    ),
                )
            ],
        )
        payload = await asyncio.wait_for(bridge_task, timeout=5)
        assert "index.html" in payload["text"]

        state["tool_done"] = True
        final_turn = await asyncio.wait_for(
            session.stream_turn(on_event), timeout=15
        )
        assert final_turn.tool_calls == []
        assert final_turn.assistant_text == "created"
        await session.close()


class TestExternalToolSurfacing:
    async def test_builtin_tool_events_surface_canonical_ones_do_not(self) -> None:
        session = OpencodeProviderSession(
            model_id="muse-ember-1.1-free",
            prompt_messages=[],
            tools=[
                CanonicalToolDefinition(
                    name="create_file",
                    description="Create.",
                    parameters={"type": "object", "properties": {}},
                )
            ],
        )
        # Bridged canonical tool: reported by the engine via the bridge, not here.
        await session._on_tool_input_started({"id": "c1", "name": "create_file"})
        assert session._queue.empty()

        # Built-in shell: surfaced as an external tool for the activity feed.
        await session._on_tool_input_started({"id": "b1", "name": "shell"})
        tag, event = session._queue.get_nowait()
        assert tag == "external"
        assert event.type == "external_tool_start"
        assert event.tool_display_name == "OpenCode · shell"

        await session._on_tool_finished(
            {
                "id": "b1",
                "content": [{"type": "text", "text": "MAQH-3833\r\n"}],
            },
            ok=True,
        )
        tag, event = session._queue.get_nowait()
        assert tag == "external"
        assert event.type == "external_tool_result"
        assert event.tool_ok is True
        assert "MAQH-3833" in event.text

        # A finish for a canonical (non-external) call is ignored.
        await session._on_tool_finished({"id": "c1", "content": []}, ok=True)
        assert session._queue.empty()


class TestStreamEventsParams:
    async def test_types_are_repeated_params_not_comma_joined(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        """Regression: `?types=a,b` is a 400 on the live service.

        The whole comma string parses as one enum value, so the SSE feed
        died silently and every delta arrived via the message poller -
        including tool events, which therefore never surfaced.
        """
        from urllib.parse import parse_qs

        seen_urls: list[str] = []

        def handler(request: httpx.Request) -> httpx.Response:
            seen_urls.append(str(request.url))
            body = "\n\n".join(
                [
                    'data: {"type":"session.text.delta","data":{"sessionID":"ses_other","delta":"no"}}',
                    'data: {"type":"session.text.delta","data":{"sessionID":"ses_ours","delta":"hi"}}',
                    'data: {"type":"session.tool.input.started","data":{"sessionID":"ses_ours","id":"c1","name":"shell"}}',
                ]
            )
            return httpx.Response(200, content=body)

        transport = httpx.MockTransport(handler)

        def make_client(endpoint: Any, *, timeout: float = 900.0) -> httpx.AsyncClient:
            return httpx.AsyncClient(
                base_url=endpoint.base_url,
                headers=endpoint.headers(),
                transport=transport,
                timeout=timeout,
            )

        monkeypatch.setattr(opencode_client, "make_client", make_client)
        events = [
            event
            async for event in opencode_client.stream_events(
                FAKE_ENDPOINT, "ses_ours"
            )
        ]
        assert [e["type"] for e in events] == [
            "session.text.delta",
            "session.tool.input.started",
        ]
        query = parse_qs(seen_urls[0].split("?", 1)[1])
        assert len(query["types"]) == 7
        assert "session.tool.input.started" in query["types"]


class TestMcpAndSkillsInjection:
    def test_mcp_config_converts_only_trusted_write_allowed_servers(self) -> None:
        from integrations.config import McpServerSettings
        from integrations.copilot_sdk import build_opencode_mcp_config

        result = build_opencode_mcp_config(
            [
                McpServerSettings(
                    id="1",
                    key="probe",
                    name="Probe",
                    enabled=True,
                    trusted=True,
                    transport="stdio",
                    command="python",
                    args=("-m", "probe"),
                    env={"TOKEN": "x"},
                    working_directory="/tmp/work",
                    timeout_ms=5000,
                    allow_write_tools=True,
                ),
                McpServerSettings(
                    id="2",
                    key="docs",
                    name="Docs",
                    enabled=True,
                    trusted=True,
                    transport="http",
                    url="https://example.com/mcp",
                    headers={"Authorization": "Bearer y"},
                    allow_write_tools=True,
                ),
                # Trusted but read-only: OpenCode has no per-tool gate, so it
                # must not be injected (would silently gain write tools).
                McpServerSettings(
                    id="3",
                    key="readonly",
                    name="Readonly",
                    enabled=True,
                    trusted=True,
                    transport="http",
                    url="https://example.com/ro",
                    allow_write_tools=False,
                ),
                McpServerSettings(
                    id="4",
                    key="untrusted",
                    name="Untrusted",
                    enabled=True,
                    trusted=False,
                    transport="stdio",
                    command="python",
                    allow_write_tools=True,
                ),
            ]
        )
        assert result["probe"] == {
            "type": "local",
            "command": ["python", "-m", "probe"],
            "environment": {"TOKEN": "x"},
            "disabled": False,
            "cwd": "/tmp/work",
            "timeout": {"execution": 5000},
        }
        assert result["docs"]["type"] == "remote"
        assert result["docs"]["oauth"] is False
        assert "readonly" not in result
        assert "untrusted" not in result

    def test_write_mcp_config_round_trips(self, tmp_path: Any) -> None:
        from agent.providers.opencode import _write_mcp_config

        path = _write_mcp_config(
            str(tmp_path), {"probe": {"type": "local", "command": ["python"]}}
        )
        parsed = json.loads(path.read_text(encoding="utf-8"))
        assert parsed["mcp"]["probe"]["type"] == "local"

    def test_copy_enabled_skills_bounds_and_name_validation(
        self, tmp_path: Any
    ) -> None:
        from agent.providers.opencode import _copy_enabled_skills

        good = tmp_path / "src-good" / "probe-skill"
        good.mkdir(parents=True)
        (good / "SKILL.md").write_text(
            "---\nname: probe-skill\ndescription: Probe.\n---\nBody\n",
            encoding="utf-8",
        )
        (good / "notes.txt").write_text("notes", encoding="utf-8")

        binary = tmp_path / "src-binary" / "binary-skill"
        binary.mkdir(parents=True)
        (binary / "SKILL.md").write_text(
            "---\nname: binary-skill\ndescription: Binary.\n---\nBody\n",
            encoding="utf-8",
        )
        (binary / "payload.exe").write_bytes(b"MZ")

        dest_root = tmp_path / "loc"
        dest_root.mkdir()
        copied = _copy_enabled_skills(
            str(dest_root), [str(good), str(binary), str(tmp_path / "missing")]
        )
        assert copied == 1
        assert (
            dest_root / ".opencode" / "skills" / "probe-skill" / "SKILL.md"
        ).is_file()
        assert not (dest_root / ".opencode" / "skills" / "binary-skill").exists()


class TestMessageParsing:
    def test_text_parts_join_and_tool_parts_are_ignored(self) -> None:
        text, failure = _assistant_text_and_error(
            {
                "data": [
                    {
                        "type": "assistant",
                        "content": [
                            {"type": "text", "text": "<html>"},
                            {"type": "tool", "name": "write"},
                            {"type": "text", "text": "</html>"},
                        ],
                    }
                ]
            }
        )
        assert text == "<html></html>"
        assert failure is None

    def test_unknown_shape_is_empty_not_an_error(self) -> None:
        text, failure = _assistant_text_and_error({"unexpected": True})
        assert text == ""
        assert failure is None
