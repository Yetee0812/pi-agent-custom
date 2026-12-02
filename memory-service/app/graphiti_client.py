"""Graphiti + FalkorDB client wrapper (architecture scaffold; full wiring in PR 1)."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any

from app.config import Settings


@dataclass(frozen=True)
class GraphHealthStatus:
    ready: bool
    backend: str
    database: str
    group_id: str
    embedding_model: str
    embedding_dim: int
    detail: str


class MemoryGraphClient:
    """Thin lifecycle and RPC facade over `graphiti-core[falkordb]`."""

    def __init__(self, settings: Settings) -> None:
        self._settings = settings
        self._graphiti: Any = None
        self._ready = False
        self._detail = "scaffold_not_initialized"

    async def initialize(self) -> None:
        """Initialize FalkorDB driver and Graphiti indices (completed in PR 1)."""
        self._ready = False
        self._detail = "scaffold_mode_pending_pr1_graphiti_wiring"

    async def close(self) -> None:
        if self._graphiti is not None and hasattr(self._graphiti, "close"):
            await self._graphiti.close()
        self._graphiti = None
        self._ready = False

    async def health(self) -> GraphHealthStatus:
        return GraphHealthStatus(
            ready=self._ready,
            backend="falkordb",
            database=self._settings.falkordb_database,
            group_id=self._settings.graphiti_group_id,
            embedding_model=self._settings.graphiti_embedding_model,
            embedding_dim=self._settings.graphiti_embedding_dim,
            detail=self._detail,
        )
