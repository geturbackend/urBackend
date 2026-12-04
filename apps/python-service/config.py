from pydantic import Field
from pydantic_settings import BaseSettings, SettingsConfigDict

class Settings(BaseSettings):
    INTERNAL_SECRET: str = Field(min_length=32)
    INTERNAL_PAYLOAD_KEY: str = Field(default="", pattern=r"^$|^[0-9a-fA-F]{64}$")  # 64-char hex for transit decryption
    GROQ_API_KEY: str = "" # Default empty, can be supplied via BYOK later
    OPENAI_API_KEY: str = "" # Default empty, can be supplied via BYOK later
    REDIS_URL: str = "redis://localhost:6379"

    model_config = SettingsConfigDict(env_file=".env", env_file_encoding="utf-8")

settings = Settings()
