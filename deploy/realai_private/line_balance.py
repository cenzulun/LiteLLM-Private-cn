"""Selection policies for the healthy candidates of a published canvas."""
from __future__ import annotations

import asyncio
import hashlib
import json
import sqlite3
import time
from collections.abc import Mapping, Sequence
from typing import Final

from litellm.caching.affinity_cache import claim_affinity_pin
from litellm.constants import SESSION_ID_GENERATED_METADATA_KEY
from litellm.router_utils.pre_call_checks.deployment_affinity_check import DeploymentAffinityCheck

from realai_private.routing_telemetry import record_decision

SESSION_TTL: Final = 3600
_pressure_at = float("-inf")
_pressure: dict[str, float] = {}
_pressure_lock = asyncio.Lock()


async def live_pressure() -> Mapping[str, float]:
    from realai_private.direct_monitor import collector, pressure_scores

    global _pressure_at, _pressure
    if time.monotonic() - _pressure_at >= 5:
        async with _pressure_lock:
            if time.monotonic() - _pressure_at >= 5:
                try:
                    _pressure = await asyncio.to_thread(pressure_scores, collector.settings, require_enabled=False)
                except (sqlite3.Error, OSError, ValueError):
                    _pressure = {}
                _pressure_at = time.monotonic()
    return _pressure


def session_cache_key(namespace: str, request: Mapping[str, object]) -> str | None:
    caller = DeploymentAffinityCheck.get_user_key_from_request_kwargs(request)
    if not caller:
        return None
    # The proxy authenticates and attaches caller metadata before the router sees it.
    metadata = tuple(value for name in ("litellm_metadata", "metadata")
                     if isinstance(value := request.get(name), Mapping))
    session = next((value["session_id"] for value in metadata
                    if isinstance(value.get("session_id"), str) and not value.get(SESSION_ID_GENERATED_METADATA_KEY)), None)
    headers = request.get("proxy_server_request")
    if session is None and isinstance(headers, Mapping) and isinstance(raw := headers.get("headers"), Mapping):
        session = next((value for key, value in raw.items()
                        if str(key).lower() in ("x-session-id", "x-litellm-session-id") and isinstance(value, str)), None)
    if session is None or not 1 <= len(session.strip()) <= 256:
        return None
    digest = hashlib.sha256(json.dumps([namespace, caller, session.strip()]).encode()).hexdigest()
    return f"realai:line-session:{digest}"


def balance_info(model: str, candidates: Sequence[Mapping[str, object]]) -> Mapping[str, object]:
    if not candidates:
        return {}
    info = candidates[0].get("model_info")
    if not isinstance(info, Mapping) or info.get("realai_routing_line") != model:
        return {}
    if not str(info.get("id", "")).startswith(f"realai-line-{model}-"):
        return {}
    return info


async def balance_candidates(model, candidates, request, cache):
    """Return the healthy shortlist, session key and pressure decision for the selector."""
    info = balance_info(model, candidates)
    key = session_cache_key(model, request) if info.get("realai_session_affinity") else None
    if key:
        pin = await cache.async_get_cache(key=key, local_only=False)
        existing = pin.get("model_id") if isinstance(pin, Mapping) else None
        if existing is not None:
            pinned = [row for row in candidates if deployment_id(row) == existing]
            if pinned:
                return pinned, key, ("session_affinity", None)
    if info.get("realai_smart_balance"):
        pressure = await live_pressure()
        scores = [pressure.get("deployment:" + str(row["model_info"].get("realai_source_deployment")))
                  for row in candidates]
        if scores and all(score is not None for score in scores):
            lowest = min(scores)
            return [row for row, score in zip(candidates, scores) if score == lowest], key, ("pressure", lowest)
        return candidates, key, ("least_busy_no_pressure", None)
    return candidates, key, None


def deployment_id(row: object) -> str:
    info = row.get("model_info") if isinstance(row, Mapping) else None
    return str(info.get("id") or "") if isinstance(info, Mapping) else ""


async def finish_balance(picked, candidates, key, decision, cache):
    if not picked:
        return picked
    if key and (identifier := deployment_id(picked)):
        ids = tuple(dict.fromkeys(deployment_id(row) for row in candidates))
        winner = await claim_affinity_pin(
            cache, key, {"model_id": identifier}, SESSION_TTL,
            eligible_values=tuple({"model_id": value} for value in ids if value),
        )
        winner_id = winner.get("model_id") if isinstance(winner, Mapping) else None
        if winner_id and winner_id != identifier:
            picked = next((row for row in candidates if deployment_id(row) == winner_id), picked)
            decision = ("session_affinity", None)
    if decision:
        record_decision(picked, *decision)
    return picked


async def prefer_session_deployment(model, candidates, request, cache):
    """Supply a preferred replica to strategies implemented inside the Rust core."""
    if len(candidates) < 2 or not balance_info(model, candidates).get("realai_session_affinity"):
        return None
    if request.get("_target_order") is not None:
        return None
    shortlist, key, decision = await balance_candidates(model, candidates, request, cache)
    if decision and decision[0] == "session_affinity":
        picked = await finish_balance(shortlist[0], candidates, key, decision, cache)
        return deployment_id(picked)
    if key and balance_info(model, candidates).get("realai_shuffle_balance"):
        from litellm.router_strategy.simple_shuffle import simple_shuffle

        picked = simple_shuffle(lambda _: None, candidates, model, request)
        picked = await finish_balance(picked, candidates, key, None, cache)
        return deployment_id(picked)
    return None
