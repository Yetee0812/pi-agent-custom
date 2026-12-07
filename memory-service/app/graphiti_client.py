"""Graphiti + FalkorDB client wrapper for the family long-term memory service."""

from __future__ import annotations

import json
import logging
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any

from app.config import Settings
from app.ontology import ENTITY_TYPES

logger = logging.getLogger(__name__)


@dataclass(frozen=True)
class GraphHealthStatus:
    ready: bool
    backend: str
    database: str
    group_id: str
    embedding_model: str
    embedding_dim: int
    detail: str


class GraphNotReadyError(RuntimeError):
    """Raised when a graph operation is requested while Graphiti/FalkorDB is unavailable."""


def _iso_or_none(value: Any) -> str | None:
    if value is None:
        return None
    if isinstance(value, datetime):
        if value.tzinfo is None:
            return value.replace(tzinfo=timezone.utc).isoformat()
        return value.isoformat()
    return str(value)


def _parse_reference_time(raw: str | datetime | None) -> datetime:
    if raw is None:
        return datetime.now(timezone.utc)
    if isinstance(raw, datetime):
        return raw if raw.tzinfo is not None else raw.replace(tzinfo=timezone.utc)
    text = raw.strip()
    if text.endswith("Z"):
        text = text[:-1] + "+00:00"
    try:
        dt = datetime.fromisoformat(text)
    except ValueError:
        return datetime.now(timezone.utc)
    return dt if dt.tzinfo is not None else dt.replace(tzinfo=timezone.utc)


def build_roster_instructions(
    entity_roster: list[dict[str, Any]] | None,
    extra_instructions: str | None = None,
) -> str | None:
    """Build deterministic extraction instructions for canonical alias disambiguation."""
    sections: list[str] = []
    if entity_roster:
        lines = [
            "Canonical family entity roster (ALWAYS resolve aliases to the canonical_name "
            "and attach canonical_entity_id when creating or updating FamilyMember nodes):"
        ]
        for item in entity_roster:
            canonical = str(item.get("canonical_name") or "").strip()
            if not canonical:
                continue
            label = str(item.get("display_label") or "").strip()
            entity_id = str(item.get("entity_id") or "").strip()
            entity_type = str(item.get("entity_type") or "person").strip()
            aliases = [
                str(a).strip()
                for a in (item.get("aliases") or [])
                if str(a).strip()
            ]
            meta_parts: list[str] = []
            if label:
                meta_parts.append(f"称呼: {label}")
            if aliases:
                meta_parts.append(f"别名: {', '.join(aliases)}")
            if entity_id:
                meta_parts.append(f"id={entity_id}")
            if entity_type and entity_type != "person":
                meta_parts.append(f"type={entity_type}")
            meta = f" [{'; '.join(meta_parts)}]" if meta_parts else ""
            lines.append(f"- {canonical}{meta}")
        if len(lines) > 1:
            sections.append("\n".join(lines))

    sections.append(
        "Privacy guardrail: never store full ID numbers, bank card numbers, or full policy numbers; "
        "keep only masked identifiers (e.g. last 4 digits)."
    )

    if extra_instructions and extra_instructions.strip():
        sections.append(extra_instructions.strip())

    return "\n\n".join(sections) if sections else None


def serialize_edge(edge: Any) -> dict[str, Any]:
    """Serialize a Graphiti EntityEdge (or dict-like edge) into JSON-safe dict."""
    if isinstance(edge, dict):
        return {
            "uuid": str(edge.get("uuid", "")),
            "name": str(edge.get("name", "")),
            "fact": str(edge.get("fact", "")),
            "source_node_uuid": str(edge.get("source_node_uuid", "")),
            "target_node_uuid": str(edge.get("target_node_uuid", "")),
            "valid_at": _iso_or_none(edge.get("valid_at")),
            "invalid_at": _iso_or_none(edge.get("invalid_at")),
            "created_at": _iso_or_none(edge.get("created_at")),
            "expired_at": _iso_or_none(edge.get("expired_at")),
            "episodes": list(edge.get("episodes") or []),
            "attributes": dict(edge.get("attributes") or {}),
        }
    return {
        "uuid": str(getattr(edge, "uuid", "")),
        "name": str(getattr(edge, "name", "")),
        "fact": str(getattr(edge, "fact", "")),
        "source_node_uuid": str(getattr(edge, "source_node_uuid", "")),
        "target_node_uuid": str(getattr(edge, "target_node_uuid", "")),
        "valid_at": _iso_or_none(getattr(edge, "valid_at", None)),
        "invalid_at": _iso_or_none(getattr(edge, "invalid_at", None)),
        "created_at": _iso_or_none(getattr(edge, "created_at", None)),
        "expired_at": _iso_or_none(getattr(edge, "expired_at", None)),
        "episodes": list(getattr(edge, "episodes", None) or []),
        "attributes": dict(getattr(edge, "attributes", None) or {}),
    }


class MemoryGraphClient:
    """Thin lifecycle and RPC facade over `graphiti-core[falkordb]`."""

    def __init__(self, settings: Settings, graphiti_instance: Any = None) -> None:
        self._settings = settings
        self._graphiti: Any = graphiti_instance
        self._driver: Any = getattr(graphiti_instance, "driver", None)
        self._ready = graphiti_instance is not None
        self._detail = "injected_client_ready" if graphiti_instance is not None else "not_initialized"

    async def initialize(self) -> None:
        """Initialize FalkorDB driver, Graphiti client, and idempotent graph indices."""
        if self._graphiti is not None:
            self._ready = True
            self._detail = "ready"
            return

        cfg = self._settings
        if not cfg.graphiti_llm_api_key or not cfg.graphiti_embedding_api_key:
            self._ready = False
            self._detail = "missing_llm_or_embedding_api_key"
            logger.info("memory-service starting in degraded mode: %s", self._detail)
            return

        try:
            from graphiti_core import Graphiti
            from graphiti_core.cross_encoder.openai_reranker_client import (
                OpenAIRerankerClient,
            )
            from graphiti_core.driver.falkordb_driver import (
                FalkorDriver,
                FalkorDriverSession,
            )
            from graphiti_core.embedder.openai import (
                OpenAIEmbedder,
                OpenAIEmbedderConfig,
            )
            from graphiti_core.llm_client.config import LLMConfig
            from graphiti_core.llm_client.openai_generic_client import (
                OpenAIGenericClient,
            )

            def _sanitize_prop_val(val: Any) -> Any:
                if val is None or isinstance(val, (str, int, float, bool)):
                    return val
                if isinstance(val, dict):
                    return json.dumps(val, ensure_ascii=False)
                if isinstance(val, (list, tuple)):
                    cleaned = []
                    for item in val:
                        if item is None:
                            continue
                        if isinstance(item, (str, int, float, bool)):
                            cleaned.append(item)
                        else:
                            cleaned.append(json.dumps(item, ensure_ascii=False))
                    # FalkorDB requires homogeneous primitive arrays; coerce mixed types to str
                    if len(cleaned) > 1:
                        types = {type(x) for x in cleaned}
                        if len(types) > 1 and not types.issubset({int, float}):
                            cleaned = [str(x) for x in cleaned]
                    return cleaned
                return str(val)

            def _sanitize_falkor_params(params: Any) -> Any:
                if not isinstance(params, dict):
                    return params
                out: dict[str, Any] = {}
                for k, v in params.items():
                    if isinstance(v, list) and v and all(isinstance(item, dict) for item in v):
                        out[k] = [
                            {pk: _sanitize_prop_val(pv) for pk, pv in item.items()}
                            for item in v
                        ]
                    elif isinstance(v, dict):
                        out[k] = {pk: _sanitize_prop_val(pv) for pk, pv in v.items()}
                    else:
                        out[k] = _sanitize_prop_val(v)
                return out

            class _SafeFalkorSession(FalkorDriverSession):
                async def _query(self, cypher: str, params: Any) -> Any:
                    return await super()._query(cypher, _sanitize_falkor_params(params))

            class _SafeFalkorDriver(FalkorDriver):
                def session(self, database: str | None = None):
                    db_name = database or self._database
                    return _SafeFalkorSession(self.client.select_graph(db_name))

            driver = _SafeFalkorDriver(
                host=cfg.falkordb_host,
                port=cfg.falkordb_port,
                password=cfg.falkordb_password or None,
                database=cfg.falkordb_database,
            )
            llm_config = LLMConfig(
                api_key=cfg.graphiti_llm_api_key,
                model=cfg.graphiti_llm_model,
                small_model=cfg.graphiti_llm_small_model,
                base_url=cfg.graphiti_llm_base_url,
            )
            llm_client = OpenAIGenericClient(config=llm_config)
            embedder = OpenAIEmbedder(
                config=OpenAIEmbedderConfig(
                    api_key=cfg.graphiti_embedding_api_key,
                    embedding_model=cfg.graphiti_embedding_model,
                    embedding_dim=cfg.graphiti_embedding_dim,
                    base_url=cfg.graphiti_embedding_base_url,
                )
            )
            reranker = OpenAIRerankerClient(client=llm_client, config=llm_config)

            graphiti = Graphiti(
                graph_driver=driver,
                llm_client=llm_client,
                embedder=embedder,
                cross_encoder=reranker,
            )
            await graphiti.build_indices_and_constraints()

            self._driver = driver
            self._graphiti = graphiti
            self._ready = True
            self._detail = "ready"
        except Exception as exc:  # noqa: BLE001
            self._ready = False
            self._detail = f"init_failed: {exc}"
            logger.warning("Failed to initialize Graphiti/FalkorDB: %s", exc)

    async def close(self) -> None:
        if self._graphiti is not None and hasattr(self._graphiti, "close"):
            await self._graphiti.close()
        self._graphiti = None
        self._driver = None
        self._ready = False

    async def health(self) -> GraphHealthStatus:
        if self._ready and self._driver is not None and hasattr(self._driver, "execute_query"):
            try:
                await self._driver.execute_query("RETURN 1 AS ok")
            except Exception as exc:  # noqa: BLE001
                self._ready = False
                self._detail = f"falkordb_ping_failed: {exc}"
        return GraphHealthStatus(
            ready=self._ready,
            backend="falkordb",
            database=self._settings.falkordb_database,
            group_id=self._settings.graphiti_group_id,
            embedding_model=self._settings.graphiti_embedding_model,
            embedding_dim=self._settings.graphiti_embedding_dim,
            detail=self._detail,
        )

    async def _ensure_ready(self) -> Any:
        if not self._ready or self._graphiti is None:
            await self.initialize()
        if not self._ready or self._graphiti is None:
            raise GraphNotReadyError(f"Graphiti/FalkorDB is not ready ({self._detail})")
        return self._graphiti

    async def add_episode(
        self,
        *,
        name: str,
        body: str | dict[str, Any],
        episode_type: str = "text",
        source_description: str = "family_memory",
        reference_time: str | datetime | None = None,
        entity_roster: list[dict[str, Any]] | None = None,
        custom_instructions: str | None = None,
        episode_uuid: str | None = None,
    ) -> dict[str, Any]:
        from graphiti_core.nodes import EpisodeType

        graphiti = await self._ensure_ready()

        type_map = {
            "message": EpisodeType.message,
            "text": EpisodeType.text,
            "json": EpisodeType.json,
        }
        source = type_map.get(episode_type, EpisodeType.text)
        episode_body = body if isinstance(body, str) else json.dumps(body, ensure_ascii=False)
        ref_dt = _parse_reference_time(reference_time)
        instructions = build_roster_instructions(entity_roster, custom_instructions)

        result = await graphiti.add_episode(
            name=name,
            episode_body=episode_body,
            source_description=source_description,
            reference_time=ref_dt,
            source=source,
            group_id=self._settings.graphiti_group_id,
            uuid=episode_uuid,
            entity_types=ENTITY_TYPES,
            custom_extraction_instructions=instructions,
        )

        ep = getattr(result, "episode", None)
        resolved_uuid = str(
            getattr(ep, "uuid", None)
            or (result.get("episode_uuid") if isinstance(result, dict) else None)
            or episode_uuid
            or ""
        )
        raw_edges = (
            result.get("edges", [])
            if isinstance(result, dict)
            else list(getattr(result, "edges", None) or [])
        )
        raw_nodes = (
            result.get("nodes", [])
            if isinstance(result, dict)
            else list(getattr(result, "nodes", None) or [])
        )
        edges = [serialize_edge(e) for e in raw_edges]

        return {
            "episode_uuid": resolved_uuid,
            "nodes_count": len(raw_nodes),
            "edges_count": len(edges),
            "edges": edges,
        }

    async def delete_episode(self, episode_uuid: str) -> dict[str, Any]:
        graphiti = await self._ensure_ready()
        await graphiti.remove_episode(
            episode_uuid=episode_uuid,
            group_id=self._settings.graphiti_group_id,
        )
        return {"episode_uuid": episode_uuid, "deleted": True}

    async def search(
        self,
        *,
        query: str,
        center_node_uuid: str | None = None,
        valid_only: bool = True,
        num_results: int = 10,
    ) -> dict[str, Any]:
        graphiti = await self._ensure_ready()
        edges = await graphiti.search(
            query=query,
            center_node_uuid=center_node_uuid,
            group_ids=[self._settings.graphiti_group_id],
            num_results=num_results,
        )
        serialized = [serialize_edge(e) for e in (edges or [])]
        if valid_only:
            serialized = [
                e for e in serialized if e.get("invalid_at") is None and e.get("expired_at") is None
            ]
        return {
            "query": query,
            "group_id": self._settings.graphiti_group_id,
            "count": len(serialized),
            "results": serialized,
        }

    async def graph_overview(self, limit: int = 200) -> dict[str, Any]:
        graphiti = await self._ensure_ready()
        driver = self._driver or getattr(graphiti, "driver", None)
        if driver is None or not hasattr(driver, "execute_query"):
            return {
                "group_id": self._settings.graphiti_group_id,
                "nodes": [],
                "edges": [],
            }

        group_id = self._settings.graphiti_group_id
        nodes_res = await driver.execute_query(
            """
            MATCH (n:Entity {group_id: $group_id})
            RETURN n.uuid AS uuid, n.name AS name, labels(n) AS labels,
                   n.summary AS summary, n.created_at AS created_at
            LIMIT $limit
            """,
            group_id=group_id,
            limit=limit,
        )
        edges_res = await driver.execute_query(
            """
            MATCH (s:Entity {group_id: $group_id})-[r:RELATES_TO]->(t:Entity {group_id: $group_id})
            RETURN r.uuid AS uuid, r.name AS name, r.fact AS fact,
                   s.uuid AS source_node_uuid, s.name AS source_name,
                   t.uuid AS target_node_uuid, t.name AS target_name,
                   r.valid_at AS valid_at, r.invalid_at AS invalid_at,
                   r.created_at AS created_at
            LIMIT $limit
            """,
            group_id=group_id,
            limit=limit,
        )

        node_records = nodes_res[0] if isinstance(nodes_res, tuple) else (nodes_res or [])
        edge_records = edges_res[0] if isinstance(edges_res, tuple) else (edges_res or [])

        nodes = [
            {
                "uuid": str(r.get("uuid", "")),
                "name": str(r.get("name", "")),
                "labels": list(r.get("labels") or []),
                "summary": str(r.get("summary") or ""),
                "created_at": _iso_or_none(r.get("created_at")),
            }
            for r in node_records
            if isinstance(r, dict)
        ]
        edges = [
            {
                "uuid": str(r.get("uuid", "")),
                "name": str(r.get("name", "")),
                "fact": str(r.get("fact", "")),
                "source_node_uuid": str(r.get("source_node_uuid", "")),
                "source_name": str(r.get("source_name", "")),
                "target_node_uuid": str(r.get("target_node_uuid", "")),
                "target_name": str(r.get("target_name", "")),
                "valid_at": _iso_or_none(r.get("valid_at")),
                "invalid_at": _iso_or_none(r.get("invalid_at")),
                "created_at": _iso_or_none(r.get("created_at")),
            }
            for r in edge_records
            if isinstance(r, dict)
        ]

        return {
            "group_id": group_id,
            "nodes": nodes,
            "edges": edges,
        }

    async def rebuild(
        self,
        episodes: list[dict[str, Any]],
        entity_roster: list[dict[str, Any]] | None = None,
    ) -> dict[str, Any]:
        graphiti = await self._ensure_ready()
        driver = self._driver or getattr(graphiti, "driver", None)
        group_id = self._settings.graphiti_group_id

        if driver is not None:
            try:
                from graphiti_core.utils.maintenance.graph_data_operations import (
                    clear_data,
                )

                await clear_data(driver, group_ids=[group_id])
            except Exception as exc:  # noqa: BLE001
                logger.warning("clear_data failed during rebuild: %s", exc)
                if hasattr(driver, "execute_query"):
                    await driver.execute_query(
                        "MATCH (n {group_id: $group_id}) DETACH DELETE n",
                        group_id=group_id,
                    )

        if hasattr(graphiti, "build_indices_and_constraints"):
            await graphiti.build_indices_and_constraints()

        ingested: list[dict[str, Any]] = []
        failed: list[dict[str, str]] = []
        for idx, ep in enumerate(episodes):
            ep_name = str(ep.get("name") or f"rebuild_episode_{idx + 1}")
            try:
                res = await self.add_episode(
                    name=ep_name,
                    body=ep.get("body", ""),
                    episode_type=str(ep.get("type") or "json"),
                    source_description=str(ep.get("source_description") or "sqlite_rebuild"),
                    reference_time=ep.get("reference_time"),
                    entity_roster=entity_roster,
                    episode_uuid=ep.get("uuid"),
                )
                ingested.append({"name": ep_name, "episode_uuid": res["episode_uuid"]})
            except Exception as exc:  # noqa: BLE001
                failed.append({"name": ep_name, "error": str(exc)})

        return {
            "group_id": group_id,
            "total": len(episodes),
            "ingested_count": len(ingested),
            "failed_count": len(failed),
            "ingested": ingested,
            "failed": failed,
        }
