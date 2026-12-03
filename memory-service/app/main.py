"""FastAPI entrypoint for the family long-term memory cognitive service."""

from __future__ import annotations

import secrets
from contextlib import asynccontextmanager
from typing import Annotated, Any, AsyncIterator, Literal

from fastapi import Depends, FastAPI, Header, HTTPException, Query, Request, status
from pydantic import BaseModel, Field

from app.config import Settings, get_settings
from app.graphiti_client import GraphNotReadyError, MemoryGraphClient
from app.ontology import ENTITY_TYPES


class EntityRosterItem(BaseModel):
    entity_id: str | None = None
    entity_type: str = "person"
    canonical_name: str
    display_label: str | None = None
    aliases: list[str] = Field(default_factory=list)


class EpisodeCreateRequest(BaseModel):
    name: str = Field(..., min_length=1)
    body: str | dict[str, Any]
    type: Literal["message", "text", "json"] = "text"
    source_description: str = "family_memory"
    reference_time: str | None = None
    entity_roster: list[EntityRosterItem] = Field(default_factory=list)
    custom_instructions: str | None = None
    uuid: str | None = None


class SearchRequest(BaseModel):
    query: str = Field(..., min_length=1)
    center_node_uuid: str | None = None
    valid_only: bool = True
    num_results: int = Field(default=10, ge=1, le=50)


class RebuildEpisodeItem(BaseModel):
    name: str
    body: str | dict[str, Any]
    type: Literal["message", "text", "json"] = "json"
    source_description: str = "sqlite_rebuild"
    reference_time: str | None = None
    uuid: str | None = None


class RebuildRequest(BaseModel):
    episodes: list[RebuildEpisodeItem] = Field(default_factory=list)
    entity_roster: list[EntityRosterItem] = Field(default_factory=list)


def create_app(
    settings: Settings | None = None,
    graph_client: MemoryGraphClient | None = None,
) -> FastAPI:
    cfg = settings or get_settings()

    @asynccontextmanager
    async def lifespan(app: FastAPI) -> AsyncIterator[None]:
        client = graph_client or MemoryGraphClient(cfg)
        app.state.settings = cfg
        app.state.graph_client = client
        await client.initialize()
        try:
            yield
        finally:
            if graph_client is None:
                await client.close()

    app = FastAPI(
        title="Family Memory Service",
        version="0.1.0",
        lifespan=lifespan,
    )

    def require_bearer_token(
        authorization: Annotated[str | None, Header()] = None,
    ) -> None:
        expected = cfg.memory_service_token
        if not expected:
            if cfg.allow_insecure_local:
                return
            raise HTTPException(
                status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                detail="MEMORY_SERVICE_TOKEN is not configured",
            )
        if not authorization or not authorization.startswith("Bearer "):
            raise HTTPException(
                status_code=status.HTTP_401_UNAUTHORIZED,
                detail="Missing Bearer token",
            )
        provided = authorization.removeprefix("Bearer ").strip()
        if not secrets.compare_digest(provided, expected):
            raise HTTPException(
                status_code=status.HTTP_401_UNAUTHORIZED,
                detail="Invalid Bearer token",
            )

    @app.get("/health")
    async def health(request: Request) -> dict[str, object]:
        graph_status = await request.app.state.graph_client.health()
        return {
            "status": "ok",
            "service": "memory-service",
            "graph_ready": graph_status.ready,
            "backend": graph_status.backend,
            "database": graph_status.database,
            "group_id": graph_status.group_id,
            "embedding_model": graph_status.embedding_model,
            "embedding_dim": graph_status.embedding_dim,
            "ontology_entities": sorted(ENTITY_TYPES.keys()),
            "detail": graph_status.detail,
        }

    @app.post("/v1/episodes", dependencies=[Depends(require_bearer_token)])
    async def create_episode(
        payload: EpisodeCreateRequest, request: Request
    ) -> dict[str, Any]:
        client: MemoryGraphClient = request.app.state.graph_client
        try:
            return await client.add_episode(
                name=payload.name,
                body=payload.body,
                episode_type=payload.type,
                source_description=payload.source_description,
                reference_time=payload.reference_time,
                entity_roster=[item.model_dump() for item in payload.entity_roster],
                custom_instructions=payload.custom_instructions,
                episode_uuid=payload.uuid,
            )
        except GraphNotReadyError as exc:
            raise HTTPException(
                status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                detail=str(exc),
            ) from exc

    @app.delete(
        "/v1/episodes/{episode_uuid}", dependencies=[Depends(require_bearer_token)]
    )
    async def delete_episode(episode_uuid: str, request: Request) -> dict[str, Any]:
        client: MemoryGraphClient = request.app.state.graph_client
        try:
            return await client.delete_episode(episode_uuid)
        except GraphNotReadyError as exc:
            raise HTTPException(
                status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                detail=str(exc),
            ) from exc

    @app.post("/v1/search", dependencies=[Depends(require_bearer_token)])
    async def search_memory(
        payload: SearchRequest, request: Request
    ) -> dict[str, Any]:
        client: MemoryGraphClient = request.app.state.graph_client
        try:
            return await client.search(
                query=payload.query,
                center_node_uuid=payload.center_node_uuid,
                valid_only=payload.valid_only,
                num_results=payload.num_results,
            )
        except GraphNotReadyError as exc:
            raise HTTPException(
                status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                detail=str(exc),
            ) from exc

    @app.get("/v1/graph/overview", dependencies=[Depends(require_bearer_token)])
    async def graph_overview(
        request: Request,
        limit: int = Query(default=200, ge=1, le=1000),
    ) -> dict[str, Any]:
        client: MemoryGraphClient = request.app.state.graph_client
        try:
            return await client.graph_overview(limit=limit)
        except GraphNotReadyError as exc:
            raise HTTPException(
                status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                detail=str(exc),
            ) from exc

    @app.post("/v1/admin/rebuild", dependencies=[Depends(require_bearer_token)])
    async def rebuild_graph(
        payload: RebuildRequest, request: Request
    ) -> dict[str, Any]:
        client: MemoryGraphClient = request.app.state.graph_client
        try:
            return await client.rebuild(
                episodes=[ep.model_dump() for ep in payload.episodes],
                entity_roster=[item.model_dump() for item in payload.entity_roster],
            )
        except GraphNotReadyError as exc:
            raise HTTPException(
                status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                detail=str(exc),
            ) from exc

    return app


app = create_app()
