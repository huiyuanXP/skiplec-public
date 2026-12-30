"""Probe a stored Endpoint through the self-hosted configuration routes and gateway."""

from unittest.mock import patch

from app.auth.local_mode import ensure_local_user
from app.core.config import settings
from app.gateway.core import PreparedChat


def test_selected_endpoint_serves_catalog_and_model_probe(client, self_hosted_edition, store_endpoint):
    ensure_local_user()
    uid = settings.LOCAL_USER_CLERK_ID
    store_endpoint(uid, "active", is_active=True, model_ids=["shared"])
    store_endpoint(uid, "selected", api_key="selected-test-key", model_ids=["shared"])
    url = "/api/config/endpoints"
    listing = client.get(url).json()
    assert listing["active_endpoint_id"] == "active"
    assert {item["endpoint_id"] for item in listing["endpoints"]} == {"active", "selected", "openrouter"}

    with (
        patch("app.gateway.endpoints.validate_provider_base_url"),
        patch("app.gateway.protocols.list_models", return_value=[{"id": "shared"}]) as catalog,
        patch.object(PreparedChat, "complete", autospec=True, return_value={"choices": []}) as complete,
    ):
        response = client.post(f"{url}/selected/test", json={"model": "shared"})
    assert response.status_code == 200 and response.json()["success"], response.text
    catalog.assert_called_once()
    complete.assert_called_once()
    for endpoint in (catalog.call_args.args[0], complete.call_args.args[0].endpoint):
        assert (endpoint.provider_id, endpoint.api_key) == ("selected", "selected-test-key")
