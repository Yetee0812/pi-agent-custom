from fastapi.testclient import TestClient

from app.config import Settings
from app.main import create_app
from app.ontology import ENTITY_TYPES


def test_health_endpoint() -> None:
    app = create_app(Settings(MEMORY_SERVICE_TOKEN="test-secret-token"))
    with TestClient(app) as client:
        res = client.get("/health")
    assert res.status_code == 200
    body = res.json()
    assert body["status"] == "ok"
    assert body["group_id"] == "family_main"
    assert body["embedding_model"] == "text-embedding-3-large"
    assert body["embedding_dim"] == 1536
    assert set(body["ontology_entities"]) == set(ENTITY_TYPES.keys())


def test_v1_routes_require_bearer_token() -> None:
    app = create_app(Settings(MEMORY_SERVICE_TOKEN="test-secret-token"))
    with TestClient(app) as client:
        res_missing = client.post("/v1/search", json={"query": "爸爸过敏"})
        assert res_missing.status_code == 401

        res_wrong = client.post(
            "/v1/search",
            json={"query": "爸爸过敏"},
            headers={"Authorization": "Bearer wrong-token"},
        )
        assert res_wrong.status_code == 401

        # Without LLM/Embedding API keys, Graphiti degrades cleanly with 503
        res_ok = client.post(
            "/v1/search",
            json={"query": "爸爸过敏"},
            headers={"Authorization": "Bearer test-secret-token"},
        )
        assert res_ok.status_code == 503


def test_v1_routes_fail_closed_when_token_missing() -> None:
    app = create_app(Settings(MEMORY_SERVICE_TOKEN=""))
    with TestClient(app) as client:
        res = client.post("/v1/search", json={"query": "test"})
        assert res.status_code == 503
