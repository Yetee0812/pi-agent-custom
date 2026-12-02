from functools import lru_cache
from pydantic import Field, model_validator
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    """Runtime settings for memory-service, loaded from environment variables."""

    model_config = SettingsConfigDict(
        env_file=".env",
        env_file_encoding="utf-8",
        extra="ignore",
    )

    memory_service_host: str = Field(default="0.0.0.0", alias="MEMORY_SERVICE_HOST")
    memory_service_port: int = Field(default=8100, alias="MEMORY_SERVICE_PORT")
    memory_service_token: str = Field(default="", alias="MEMORY_SERVICE_TOKEN")
    allow_insecure_local: bool = Field(
        default=False, alias="MEMORY_SERVICE_ALLOW_INSECURE_LOCAL"
    )

    falkordb_host: str = Field(default="127.0.0.1", alias="FALKORDB_HOST")
    falkordb_port: int = Field(default=6379, alias="FALKORDB_PORT")
    falkordb_password: str = Field(default="family_local_dev", alias="FALKORDB_PASSWORD")
    falkordb_database: str = Field(default="family_main", alias="FALKORDB_DATABASE")

    graphiti_group_id: str = Field(default="family_main", alias="GRAPHITI_GROUP_ID")
    graphiti_llm_api_key: str = Field(default="", alias="GRAPHITI_LLM_API_KEY")
    graphiti_llm_base_url: str = Field(
        default="https://api.deepseek.com/v1", alias="GRAPHITI_LLM_BASE_URL"
    )
    graphiti_llm_model: str = Field(default="deepseek-flash", alias="GRAPHITI_LLM_MODEL")
    graphiti_llm_small_model: str = Field(
        default="deepseek-flash", alias="GRAPHITI_LLM_SMALL_MODEL"
    )

    openai_api_key: str = Field(default="", alias="OPENAI_API_KEY")
    graphiti_embedding_api_key: str = Field(
        default="", alias="GRAPHITI_EMBEDDING_API_KEY"
    )
    graphiti_embedding_base_url: str | None = Field(
        default=None, alias="GRAPHITI_EMBEDDING_BASE_URL"
    )
    graphiti_embedding_model: str = Field(
        default="text-embedding-3-large", alias="GRAPHITI_EMBEDDING_MODEL"
    )
    graphiti_embedding_dim: int = Field(default=1536, alias="GRAPHITI_EMBEDDING_DIM")

    @model_validator(mode="after")
    def _resolve_fallbacks(self) -> "Settings":
        if not self.graphiti_embedding_api_key and self.openai_api_key:
            self.graphiti_embedding_api_key = self.openai_api_key
        if self.graphiti_embedding_base_url == "":
            self.graphiti_embedding_base_url = None
        return self


@lru_cache(maxsize=1)
def get_settings() -> Settings:
    return Settings()
