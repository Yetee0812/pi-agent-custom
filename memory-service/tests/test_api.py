from __future__ import annotations

from datetime import datetime, timezone
from types import SimpleNamespace
from typing import Any

from fastapi.testclient import TestClient

from app.config import Settings
from app.graphiti_client import MemoryGraphClient
from app.main import create_app
from app.ontology import ENTITY_TYPES


class FakeDriver:
    def __init__(self) -> None:
        self.queries: list[tuple[str, dict[str, Any]]] = []

    async def execute_query(self, cypher: str, **kwargs: Any) -> tuple[list[dict[str, Any]], Any, Any]:
        self.queries.append((cypher, kwargs))
        if "RETURN 1 AS ok" in cypher:
            return ([{"ok": 1}], None, None)
        if "MATCH (n:Entity" in cypher:
            return (
                [
                    {
                        "uuid": "node_father",
                        "name": "张建国",
                        "labels": ["Entity", "FamilyMember"],
                        "summary": "爸爸，高血压",
                        "created_at": datetime(2026, 12, 1, tzinfo=timezone.utc),
                    }
                ],
                None,
                None,
            )
        if "MATCH (s:Entity" in cypher:
            return (
                [
                    {
                        "uuid": "edge_1",
                        "name": "TAKES_MEDICATION",
                        "fact": "张建国每日服用氨氯地平 10mg",
                        "source_node_uuid": "node_father",
                        "source_name": "张建国",
                        "target_node_uuid": "node_med",
                        "target_name": "氨氯地平",
                        "valid_at": datetime(2026, 12, 2, tzinfo=timezone.utc),
                        "invalid_at": None,
                        "created_at": datetime(2026, 12, 2, tzinfo=timezone.utc),
                    }
                ],
                None,
                None,
            )
        return ([], None, None)


class FakeGraphiti:
    def __init__(self) -> None:
        self.driver = FakeDriver()
        self.added: list[dict[str, Any]] = []
        self.removed: list[tuple[str, str | None]] = []
        self.built_indices = 0
        self.edges_to_return: list[Any] = [
            SimpleNamespace(
                uuid="edge_active",
                name="TAKES_MEDICATION",
                fact="张建国目前每日早餐后服用氨氯地平 10mg",
                source_node_uuid="node_father",
                target_node_uuid="node_med",
                valid_at=datetime(2026, 12, 2, tzinfo=timezone.utc),
                invalid_at=None,
                created_at=datetime(2026, 12, 2, tzinfo=timezone.utc),
                expired_at=None,
                episodes=["ep_1"],
                attributes={"dosage": "10mg"},
            ),
            SimpleNamespace(
                uuid="edge_old",
                name="TAKES_MEDICATION",
                fact="张建国曾每日服用氨氯地平 5mg",
                source_node_uuid="node_father",
                target_node_uuid="node_med",
                valid_at=datetime(2025, 1, 1, tzinfo=timezone.utc),
                invalid_at=datetime(2026, 12, 2, tzinfo=timezone.utc),
                created_at=datetime(2025, 1, 1, tzinfo=timezone.utc),
                expired_at=None,
                episodes=["ep_0"],
                attributes={"dosage": "5mg"},
            ),
        ]

    async def build_indices_and_constraints(self) -> None:
        self.built_indices += 1

    async def add_episode(self, **kwargs: Any) -> Any:
        self.added.append(kwargs)
        ep_uuid = kwargs.get("uuid") or f"ep_{len(self.added)}"
        return SimpleNamespace(
            episode=SimpleNamespace(uuid=ep_uuid),
            nodes=[SimpleNamespace(uuid="node_father")],
            edges=[self.edges_to_return[0]],
        )

    async def remove_episode(self, episode_uuid: str, group_id: str | None = None) -> None:
        self.removed.append((episode_uuid, group_id))

    async def search(self, **kwargs: Any) -> list[Any]:
        return list(self.edges_to_return)

    async def close(self) -> None:
        return None


def test_full_memory_service_endpoints() -> None:
    cfg = Settings(MEMORY_SERVICE_TOKEN="secret-123")
    fake = FakeGraphiti()
    client_wrapper = MemoryGraphClient(cfg, graphiti_instance=fake)
    app = create_app(cfg, graph_client=client_wrapper)
    headers = {"Authorization": "Bearer secret-123"}

    with TestClient(app) as client:
        # 1. Health reports graph_ready=True
        health = client.get("/health").json()
        assert health["graph_ready"] is True

        # 2. Add episode injects custom ontology and canonical entity roster instructions
        ep_res = client.post(
            "/v1/episodes",
            headers=headers,
            json={
                "name": "bp_update",
                "type": "json",
                "body": {"entity": "张建国", "medication": "氨氯地平 10mg"},
                "reference_time": "2026-12-02T10:00:00Z",
                "entity_roster": [
                    {
                        "entity_id": "ent_father",
                        "canonical_name": "张建国",
                        "display_label": "爸爸",
                        "aliases": ["爸", "老爸"],
                    }
                ],
            },
        )
        assert ep_res.status_code == 200
        ep_body = ep_res.json()
        assert ep_body["episode_uuid"] == "ep_1"
        assert ep_body["edges_count"] == 1
        assert fake.added[0]["entity_types"] == ENTITY_TYPES
        assert "张建国" in fake.added[0]["custom_extraction_instructions"]
        assert "ent_father" in fake.added[0]["custom_extraction_instructions"]

        # 3. Search filters invalid_at when valid_only=True and includes all when False
        search_valid = client.post(
            "/v1/search",
            headers=headers,
            json={"query": "爸爸吃什么降压药", "valid_only": True, "num_results": 5},
        )
        assert search_valid.status_code == 200
        assert search_valid.json()["count"] == 1
        assert search_valid.json()["results"][0]["uuid"] == "edge_active"

        search_all = client.post(
            "/v1/search",
            headers=headers,
            json={"query": "爸爸吃什么降压药", "valid_only": False, "num_results": 5},
        )
        assert search_all.status_code == 200
        assert search_all.json()["count"] == 2

        # 4. Graph overview returns nodes & edges
        overview = client.get("/v1/graph/overview?limit=50", headers=headers)
        assert overview.status_code == 200
        ov_body = overview.json()
        assert len(ov_body["nodes"]) == 1
        assert len(ov_body["edges"]) == 1

        # 5. Delete episode revokes by UUID
        del_res = client.delete("/v1/episodes/ep_1", headers=headers)
        assert del_res.status_code == 200
        assert del_res.json()["deleted"] is True
        assert fake.removed == [("ep_1", "family_main")]

        # 6. Rebuild clears & replays episodes
        rebuild_res = client.post(
            "/v1/admin/rebuild",
            headers=headers,
            json={
                "entity_roster": [{"entity_id": "ent_father", "canonical_name": "张建国"}],
                "episodes": [
                    {"name": "fact_1", "type": "json", "body": {"summary": "青霉素过敏"}},
                    {"name": "fact_2", "type": "json", "body": {"summary": "氨氯地平 10mg"}},
                ],
            },
        )
        assert rebuild_res.status_code == 200
        rb_body = rebuild_res.json()
        assert rb_body["total"] == 2
        assert rb_body["ingested_count"] == 2
        assert rb_body["failed_count"] == 0
        assert fake.built_indices >= 1
