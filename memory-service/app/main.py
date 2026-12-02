"""FastAPI entrypoint for the family long-term memory cognitive service."""

from __future__ import annotations

import secrets
from contextlib import asynccontextmanager
from typing import Annotated, AsyncIterator

from fastapi import Depends, FastAPI, Header, HTTPException, Request, status

from app.config import Settings, get_settings
from app.graphiti_client import MemoryGraphClient
from app.ontology import ENTITY_TYPES


def create_app(settings: Settings | None = None) -> FastAPI:
    cfg = settings or get_settings()

    @asynccontextmanager
    async def lifespan(app: FastAPI) -> AsyncIterator[None]:
        client = MemoryGraphClient(cfg)
        app.state.settings = cfg
        app.state.graph_client = client
        await client.initialize()
        try:
            yield
        finally:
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
    async def create_episode() -> None:
        raise HTTPException(
            status_code=status.HTTP_501_NOT_IMPLEMENTED,
            detail="Implemented in PR 1 (Graphiti episode ingestion)",
        )

    @app.delete(
        "/v1/episodes/{episode_uuid}", dependencies=[Depends(require_bearer_token)]
    )
    async def delete_episode(episode_uuid: str) -> None:
        raise HTTPException(
            status_code=status.HTTP_501_NOT_IMPLEMENTED,
            detail=f"Implemented in PR 1 (revoke episode {episode_uuid})",
        )

    @app.post("/v1/search", dependencies=[Depends(require_bearer_token)])
    async def search_memory() -> None:
        raise HTTPException(
            status_code=status.HTTP_501_NOT_IMPLEMENTED,
            detail="Implemented in PR 1 (Graphiti hybrid search)",
        )

    @app.get("/v1/graph/overview", dependencies=[Depends(require_bearer_token)])
    async def graph_overview() -> None:
        raise HTTPException(
            status_code=status.HTTP_501_NOT_IMPLEMENTED,
            detail="Implemented in PR 1 (FalkorDB subgraph overview)",
        )

    @app.post("/v1/admin/rebuild", dependencies=[Depends(require_bearer_token)])
    async def rebuild_graph() -> None:
        raise HTTPException(
            status_code=status.HTTP_501_NOT_IMPLEMENTED,
            detail="Implemented in PR 5 (disaster recovery rebuild)",
        )

    return app


app = create_app()
