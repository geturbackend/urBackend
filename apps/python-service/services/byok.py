"""BYOK (Bring Your Own Key) resolution and AI generation rate limiting."""

import datetime
import logging

from fastapi import HTTPException
from langchain_groq import ChatGroq
from langchain_openai import ChatOpenAI

from config import settings
from dependencies import redis_client
from services.transit_crypto import decrypt_transit

logger = logging.getLogger("services.byok")


def is_openai_model(model: str) -> bool:
    """Return True if the model ID targets OpenAI's direct API rather than Groq."""
    return model == "gpt-6-luna" or (model.startswith("gpt-") and "/" not in model)


def _build_llm(provider: str, api_key: str, model: str) -> ChatOpenAI | ChatGroq:
    if provider == "openai":
        return ChatOpenAI(
            api_key=api_key,
            model=model,
            temperature=0,
        )
    return ChatGroq(
        api_key=api_key,
        model_name=model,
        temperature=0,
    )

FREE_TIER_LIMIT = 5
PRO_TIER_LIMIT = 20

CC_FREE_TIER_LIMIT = 1
CC_PRO_TIER_LIMIT = 5

LUA_RATE_LIMIT = """
local count = redis.call('INCR', KEYS[1])
local ttl = redis.call('TTL', KEYS[1])
if count == 1 or ttl == -1 then
    redis.call('EXPIRE', KEYS[1], ARGV[1])
    ttl = tonumber(ARGV[1])
end
return {count, ttl}
"""

LUA_CHECK_LIMIT = """
local count = tonumber(redis.call('GET', KEYS[1]) or '0')
local ttl = redis.call('TTL', KEYS[1])
return {count, ttl}
"""


async def resolve_ai_client(
    developer_id: str | None,
    plan: str | None,
    encrypted_byok: dict | None,
    feature: str = "query-builder",
    increment: bool = True,
    model: str = "qwen/qwen3.6-27b",
) -> ChatOpenAI | ChatGroq:
    """Resolve the appropriate AI client based on BYOK, model provider, and plan.

    Resolution order:
        1. BYOK key present for the target provider → decrypt, use developer's key, no rate limit
        2. Pro plan, no BYOK → platform key, 20 sessions/month limit
        3. Free plan, no BYOK → platform key, 5 sessions/month limit
    """
    provider = "openai" if is_openai_model(model) else "groq"
    byok_field = "openaiKey" if provider == "openai" else "groqKey"
    provider_label = "OpenAI" if provider == "openai" else "Groq"
    platform_key = settings.OPENAI_API_KEY if provider == "openai" else settings.GROQ_API_KEY

    has_byok = bool(encrypted_byok and encrypted_byok.get(byok_field))
    logger.info("Resolving AI client | provider=%s, feature=%s, dev_id=%s, plan=%s, has_byok=%s, increment=%s", provider, feature, developer_id, plan, has_byok, increment)

    # ── 1. Try BYOK ──
    if has_byok:
        logger.info("🔑 Attempting to decrypt BYOK %s key for developer_id=%s...", provider_label, developer_id)
        try:
            decrypted_key = decrypt_transit(encrypted_byok[byok_field])
            logger.info("✅ BYOK %s key decrypted successfully. Initializing client (model=%s)...", provider_label, model)
            return _build_llm(provider, decrypted_key, model)
        except Exception as e:
            logger.warning("❌ BYOK decryption/init failed for developer_id=%s: %s", developer_id, e)
            if isinstance(e, ValueError) and "INTERNAL_PAYLOAD_KEY" in str(e):
                raise HTTPException(status_code=500, detail=str(e)) from e
            raise HTTPException(status_code=401, detail=f"Invalid BYOK {provider_label} key provided") from e

    # ── 2. Platform key guard ──
    if not platform_key:
        logger.error("❌ Platform %s key is not configured in settings", provider_label)
        raise HTTPException(
            status_code=500, detail=f"Platform {provider_label} key not configured"
        )

    # ── 3. Platform key atomic rate limit ──
    if not developer_id:
        logger.warning("❌ developer_id missing for platform key rate limiting")
        raise HTTPException(
            status_code=400,
            detail="developer_id is required for platform key rate limiting"
        )

    if feature == "collection-creator":
        limit = CC_PRO_TIER_LIMIT if plan == "pro" else CC_FREE_TIER_LIMIT
        key_prefix = "ai:cc:count"
    else:
        limit = PRO_TIER_LIMIT if plan == "pro" else FREE_TIER_LIMIT
        key_prefix = "ai:gen:count"

    month = datetime.datetime.now(datetime.UTC).strftime("%Y-%m")
    key = f"{key_prefix}:{developer_id}:{month}"

    logger.info("🏢 Using Platform %s key. Checking Redis rate limit at '%s' (limit=%d/month, increment=%s)...", provider_label, key, limit, increment)

    if increment:
        count, ttl = await redis_client.eval(LUA_RATE_LIMIT, 1, key, 32 * 86400)
    else:
        count, ttl = await redis_client.eval(LUA_CHECK_LIMIT, 1, key)

    logger.info("📊 Monthly usage for developer_id=%s: %d/%d (TTL: %ds remaining in window)", developer_id, count, limit, ttl)

    if count > limit:
        tier_name = "Pro" if plan == "pro" else "Free"
        feature_name = "Schema Designs" if feature == "collection-creator" else "AI usages"
        upgrade_msg = (
            f"Add your own {provider_label} key in Settings to get unlimited usage."
            if plan == "pro"
            else f"Upgrade to Pro or add your own {provider_label} key in Settings."
        )
        logger.warning("🚫 Rate limit exceeded for developer_id=%s: %d > %d allowed in %s tier", developer_id, count, limit, tier_name)
        raise HTTPException(
            status_code=403,
            detail=f"{tier_name} tier limit reached ({limit} {feature_name}/month). {upgrade_msg}",
        )

    # ── 4. Return platform client ──
    logger.info("✅ Rate limit check passed for developer_id=%s. Initializing Platform %s client (model=%s)...", developer_id, provider_label, model)
    return _build_llm(provider, platform_key, model)

