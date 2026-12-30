"""A slow model catalog must leave the API event loop available to other requests."""

import asyncio
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Event, Thread

import httpx
import pytest


@pytest.fixture
def slow_catalog():
    connected = Event()
    release = Event()

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            connected.set()
            # Bound the wait even when the API event loop is blocked.
            release.wait(timeout=5)
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(b'{"data": [{"id": "catalog-model"}]}')

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        thread = Thread(target=server.serve_forever, kwargs={"poll_interval": 0.05})
        thread.start()
        try:
            yield f"http://127.0.0.1:{server.server_port}/v1", connected, release
        finally:
            release.set()
            server.shutdown()
            thread.join()


@pytest.mark.asyncio
@pytest.mark.usefixtures("self_hosted_edition", "provider_admin")
async def test_api_responds_while_catalog_waits(unified_authenticated_client, slow_catalog):
    base_url, connected, release = slow_catalog
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=unified_authenticated_client.app),
        base_url="http://testserver",
        cookies=dict(unified_authenticated_client.cookies),
    ) as client:
        saved = await client.post(
            "/api/config/endpoints",
            json={
                "endpoint_id": "slow",
                "display_name": "Slow catalog",
                "driver": "openai_chat",
                "base_url": base_url,
                "api_key": "test-key",
                "is_active": True,
            },
        )
        assert saved.status_code == 200, saved.text
        assert saved.json()["is_active"] is True

        pending = asyncio.create_task(client.get("/api/config/available-models"))
        try:
            assert await asyncio.to_thread(connected.wait, 5)
            health, endpoints = await asyncio.gather(client.get("/api/health"), client.get("/api/config/endpoints"))
            assert health.status_code == 200
            assert endpoints.status_code == 200
            assert endpoints.json()["active_endpoint_id"] == "slow"
            assert not pending.done()
        finally:
            release.set()
            response = await pending

        assert response.status_code == 200, response.text
        assert [model["id"] for model in response.json()["endpoint_models"]] == ["catalog-model"]


@pytest.mark.asyncio
@pytest.mark.usefixtures("self_hosted_edition", "provider_admin")
async def test_repeated_saves_of_a_new_endpoint_all_succeed(unified_authenticated_client):
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=unified_authenticated_client.app), base_url="http://testserver",
        cookies=dict(unified_authenticated_client.cookies),
    ) as client:
        ids = [f"clicked-{index}" for index in range(2)]
        for endpoint_id in ids:
            body = {"endpoint_id": endpoint_id, "display_name": endpoint_id, "base_url": "http://127.0.0.1:9/v1"}
            save = [client.post("/api/config/endpoints", json={**body, "is_active": True}) for _ in range(3)]
            assert [response.status_code for response in await asyncio.gather(*save)] == [200] * 3

        stored = (await client.get("/api/config/endpoints")).json()["endpoints"]
        assert sorted(row["endpoint_id"] for row in stored if row["endpoint_id"] in ids) == ids
        assert [row["endpoint_id"] for row in stored if row["is_active"]] == [ids[-1]]
