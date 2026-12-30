"""Chaptered agents receive only loopback gateway credentials; Endpoint URLs are validated by the gateway."""

from dataclasses import replace
from unittest.mock import patch

import pytest

from app.core.config import settings
from app.gateway import endpoints as gateway_endpoints
from app.gateway import protocols as gateway_protocols
from app.gateway.billing import CallAttribution
from app.gateway.core import prepare_chat
from app.gateway.errors import GatewayRequestError
from app.kernel import recipe_runner
from app.note_generation.chaptered import pipeline as pipeline_mod
from app.note_generation.chaptered import recipe as chaptered_recipe
from tests.note_generation.test_chaptered_writer import FakeAgent, _outline, _outline_reply, _slides_task

USER = "clerk_chaptered_test"
PRIVATE_URL = "http://169.254.169.254/v1"


def test_hosted_gateway_rejects_a_private_endpoint_before_any_transport(chapter_endpoint, monkeypatch):
    monkeypatch.setattr(settings, "APP_MODE", "clerk")
    monkeypatch.setattr(
        gateway_endpoints,
        "get_endpoint_config",
        lambda *_: replace(chapter_endpoint, base_url=PRIVATE_URL),
    )
    with patch.object(gateway_protocols, "new_client") as transport:
        with pytest.raises(GatewayRequestError, match="HTTPS"):
            prepare_chat(USER, "custom", "m", attribution=CallAttribution("note_generation"))
        transport.assert_not_called()


def test_local_mode_allows_a_private_agent_gateway_endpoint(chapter_endpoint, monkeypatch):
    monkeypatch.setattr(
        gateway_endpoints,
        "get_endpoint_config",
        lambda *_: replace(chapter_endpoint, base_url=PRIVATE_URL),
    )

    prepared = prepare_chat(USER, "custom", "m", attribution=CallAttribution("note_generation"))

    assert prepared.endpoint.base_url == PRIVATE_URL


@pytest.mark.usefixtures("chapter_endpoint")
def test_generate_chaptered_note_passes_only_gateway_credentials_to_the_node_agent(tmp_path):
    _slides_task(tmp_path)
    agent = FakeAgent({"Intro": ["## Intro\n\na"], "Graphs": ["## Graphs\n\nb"]})
    fake_outline = lambda *a, **k: (_outline_reply(_outline()), pipeline_mod.Usage())  # noqa: E731

    with (
        patch.object(recipe_runner, "run_agent_stream", agent.stream),
        patch.object(recipe_runner, "complete", fake_outline),
    ):
        pipeline_mod.generate_chaptered_note(
            str(tmp_path), clerk_user_id=USER, retry_wait=0, convert_images=False
        )

    assert all("provider" not in payload for payload in agent.calls)
    assert agent.envs
    for env in agent.envs:
        assert set(env) == {"GATEWAY_API_KEY", "GATEWAY_BASE_URL"}
        assert env["GATEWAY_API_KEY"].startswith("gw_")
        assert env["GATEWAY_BASE_URL"].startswith("http://127.0.0.1:")
        assert "provider-key" not in env.values()


def test_chapter_stops_when_endpoint_is_disabled_after_agent_start(
    self_hosted_edition, store_endpoint, created_test_user, tmp_path
):
    import httpx

    from app.gateway.agent_server import release_agent
    from app.gateway.errors import GatewayNotFoundError
    from app.llm.endpoint_config_service import set_endpoint_enabled
    from app.shared.agents_bridge import AgentBridgeError
    from tests.note_generation.test_chaptered_writer import TEXTS, _index

    uid = f"clerk_{created_test_user}"
    store_endpoint(uid, "writer", model_ids=["m"])
    options = recipe_runner.RunOptions(
        model="m",
        effort="medium",
        endpoint="writer",
        clerk_user_id=uid,
        concurrency=1,
        retry_wait=0,
    )
    inputs = chaptered_recipe.NoteInputs(
        index=_index(), texts=TEXTS, aliases={}, language="English", reuse=False
    )

    def agent(*args, **kwargs):
        with httpx.Client(trust_env=False) as client:
            response = client.post(
                f"{env['GATEWAY_BASE_URL']}/chat/completions",
                headers={"Authorization": f"Bearer {env['GATEWAY_API_KEY']}"},
                json={"model": "m", "messages": [{"role": "user", "content": "Write"}]},
            )
        assert response.status_code == 404
        raise AgentBridgeError("Agent CLI could not finish")

    with pipeline_mod.note_run(str(tmp_path), options) as run:
        env = run.agent_env()
        set_endpoint_enabled(uid, "writer", False)
        try:
            with (
                patch.object(recipe_runner, "run_agent_stream", side_effect=agent) as run_agent,
                patch("app.gateway.protocols.new_client") as upstream,
                pytest.raises(GatewayNotFoundError, match="Endpoint 'writer' is disabled"),
            ):
                outline = _outline()
                run.execute(inputs, given={"outline": outline}, until="chapters")
            run_agent.assert_called_once()
            upstream.assert_not_called()
        finally:
            release_agent(env["GATEWAY_API_KEY"])
