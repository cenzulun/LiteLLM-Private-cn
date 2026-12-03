from __future__ import annotations

from collections.abc import Mapping, Sequence


def managed_line_ids(rows: Sequence[Mapping[str, object]]) -> list[str]:
    """Runtime clones belong to the persisted route reconciler, not DB model cleanup."""
    result = []
    for row in rows:
        info = row.get('model_info') or {}
        identifier = str(info.get('id', ''))
        line = info.get('realai_routing_line')
        if (isinstance(line, str) and identifier.startswith(f'realai-line-{line}-')
                and info.get('realai_source_deployment') and info.get('realai_source_model')):
            result.append(identifier)
    return result


def visible_deployments(rows: Sequence[Mapping[str, object]]) -> list[Mapping[str, object]]:
    return [
        row
        for row in rows
        if not str((row.get("model_info") or {}).get("id", "")).startswith("realai-line-")
    ]


def hidden_runtime_model_names(router: object | None) -> frozenset[str]:
    if router is None:
        return frozenset()
    rows = router.registry().deployments()
    managed_ids = set(managed_line_ids(rows))
    names = set()
    for row in rows:
        info = row.get("model_info") or {}
        if str(info.get("id", "")) not in managed_ids:
            continue
        line = info["realai_routing_line"]
        name = row["model_name"]
        # The registry can also project a member under its routing group's
        # public name. Its clone ID alone does not make that name internal.
        if name.startswith(line + "__"):
            names.add(name)
        if line.startswith("canvas-") and info.get("realai_canvas_entry") is True:
            names.add(line)
    return frozenset(names)


def published_line_model(name: str, router: object | None) -> bool:
    if router is None or name.startswith("canvas-"):
        return False
    registry = router.registry()
    return registry.routing_group(name) is not None and any(
        (row.get("model_info") or {}).get("realai_routing_owner") == name
        and (row.get("model_info") or {}).get("realai_routing_line") == name
        for row in registry.deployments()
        if managed_line_ids([row])
    )


def fallback_authorization_model(model: str, ctx: object) -> str:
    """Authorize trusted internal targets through their owning published line grant."""
    rows = ctx.registry().deployments()
    for row in rows:
        if row.get('model_name') != model:
            continue
        info = row.get('model_info') or {}
        line = info.get('realai_routing_line')
        owner = info.get('realai_routing_owner') or line
        if (managed_line_ids([row]) and isinstance(line, str)
                and model.startswith(line + '__') and ctx.registry().routing_group(line) is not None):
            return owner
    return model


def retry_sleep_seconds(default: float, driver: object) -> float:
    latest = getattr(driver, '_latest_call', None)
    info = (latest[0].get('model_info') or {}) if latest else {}
    delay = info.get('realai_retry_after')
    return max(default, delay) if isinstance(delay, (int, float)) and not isinstance(delay, bool) and 0 <= delay <= 120 else default


def canvas_execution_request(request: Mapping[str, object], router: object) -> Mapping[str, object]:
    """Resolve the trusted canvas pool after ordinary API model authorization."""
    model = request.get('model')
    for row in router.registry().deployments():
        info = row.get('model_info') or {}
        namespace = info.get('realai_routing_line')
        if (info.get('realai_canvas_entry') is True and info.get('realai_routing_owner') == model
                and managed_line_ids([row]) and isinstance(namespace, str) and namespace.startswith('canvas-')
                and router.registry().routing_group(namespace) is not None):
            return {**request, 'model': namespace}
    return request


async def node_execution_request(request: Mapping[str, object], router: object) -> Mapping[str, object]:
    prepared = canvas_execution_request(request, router)
    pool = prepared.get('model')
    group = router.registry().routing_group(pool) if isinstance(pool, str) else None
    if group is None:
        return prepared
    rows = router.registry().deployments()
    trusted = [row for row in rows if (row.get('model_info') or {}).get('realai_routing_line') == pool and managed_line_ids([row])]
    if not any((row.get('model_info') or {}).get('realai_node_retry_scope') is True for row in trusted):
        return prepared
    try:
        selected = await router.select(model=pool, request_kwargs=dict(prepared),
                                       messages=prepared.get('messages'), input=prepared.get('input'))
    except Exception:
        # Retain the SDK's ordinary failure/cooldown and fallback processing.
        return prepared
    target = selected.get('model_name') if isinstance(selected, Mapping) else None
    if target not in group.models:
        return prepared
    # Enter the selected node as an independent retry scope. Its group policy
    # now controls retries; the pool no longer masks different node policies.
    members = [target, *(name for name in group.models if name != target)]
    configured = router.settings().as_dict().get('fallbacks') or []
    mapping = {name: list(values) for row in configured for name, values in row.items()}
    backups = mapping.get(pool, [])
    for index, member in enumerate(members):
        explicit = [name for name in mapping.get(member, []) if name not in members[:index + 1]]
        mapping[member] = list(dict.fromkeys([*members[index + 1:], *explicit,
            *(name for name in backups if name not in members)]))
        mapping[member] = [name for name in mapping[member] if name != member]
    return {**prepared, 'model': target,
            'fallbacks': [{name: values} for name, values in mapping.items() if values]}
