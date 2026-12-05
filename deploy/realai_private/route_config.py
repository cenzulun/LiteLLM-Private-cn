"""Validated, persisted routing overrides applied without restarting the proxy."""
from __future__ import annotations

import asyncio
import hashlib
import math
import os
import re
import time
from pathlib import Path
from typing import Literal

import yaml
from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, ConfigDict, Field, StrictBool, StrictInt, field_validator, model_validator
from litellm.proxy.management_endpoints.common_utils import user_api_key_has_admin_view

from realai_private.monitor_config import Actor, Repository, require_admin
from realai_private.policy import GLOBAL_ROUTE_ID
from realai_private.route_canvas import RouteCanvas, validate_canvas

CONFIG_KEY = "private_online_router_configuration"
DRAFT_KEY = "private_online_router_line_drafts"
CALL_NAME = r"^[A-Za-z0-9_.-]{1,64}$"
STRATEGIES = Literal[
    "simple-shuffle", "least-busy", "latency-based-routing", "usage-based-routing-v2", "smart-load-balance", "priority"
]


class RouteSettings(BaseModel):
    model_config = ConfigDict(extra="forbid")
    routing_strategy: STRATEGIES = "latency-based-routing"
    session_affinity: StrictBool = False
    global_route_name: str = Field(default=GLOBAL_ROUTE_ID, pattern=CALL_NAME)
    routing_strategy_args: dict[str, float | int] = Field(default_factory=dict)
    num_retries: StrictInt = Field(default=1, ge=0, le=10)
    timeout: StrictInt = Field(default=180, ge=1, le=3600)
    allowed_fails: StrictInt = Field(default=3, ge=1, le=100)
    cooldown_time: StrictInt = Field(default=30, ge=1, le=3600)
    retry_after: StrictInt = Field(default=0, ge=0, le=120)
    enable_weighted_failover: StrictBool = True
    enable_tag_filtering: StrictBool = False
    fallbacks: list[dict[str, list[str]]] = Field(default_factory=list, max_length=200)
    context_window_fallbacks: list[dict[str, list[str]]] = Field(default_factory=list, max_length=200)

    @field_validator("global_route_name")
    @classmethod
    def valid_global_route_name(cls, name: str) -> str:
        if name in {".", ".."} or name.startswith("canvas-"):
            raise ValueError("全局线路调用名无效或已保留")
        return name

    @field_validator("routing_strategy_args")
    @classmethod
    def valid_arguments(cls, value):
        bounds = {"ttl": (1, 86400), "lowest_latency_buffer": (0, 1), "max_latency_list_size": (1, 1000), "ttft_percentile": (0.01, 1)}
        if any(key not in bounds or isinstance(number, bool) or not math.isfinite(number) or not bounds[key][0] <= number <= bounds[key][1] for key, number in value.items()):
            raise ValueError("路由参数不受支持或超出范围")
        if any(key in value and int(value[key]) != value[key] for key in ("ttl", "max_latency_list_size")):
            raise ValueError("样本窗口和样本数量必须为整数")
        return value

    @field_validator("fallbacks", "context_window_fallbacks")
    @classmethod
    def valid_fallbacks(cls, value):
        graph = {}
        for row in value:
            if len(row) != 1:
                raise ValueError("每条备用映射必须只包含一个主模型")
            name, targets = next(iter(row.items()))
            if not name.strip() or name in graph or not targets or len(targets) > 200 or len(set(targets)) != len(targets) or any(not target.strip() or target == name for target in targets):
                raise ValueError("备用模型名称、数量或映射无效")
            graph[name] = targets
        def visit(name, seen):
            if name in seen:
                raise ValueError("备用模型映射不能形成循环")
            for target in graph.get(name, []):
                visit(target, seen | {name})
        for name in graph:
            visit(name, set())
        return value


class RoutingLine(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)
    id: str = Field(pattern=CALL_NAME)
    name: str = Field(min_length=1, max_length=100)
    routing_strategy: STRATEGIES = "latency-based-routing"
    session_affinity: StrictBool = False
    canvas: RouteCanvas

    @model_validator(mode="after")
    def has_models(self):
        if self.id in {'.', '..'}:
            raise ValueError("线路调用名不能只使用一个或两个点")
        if type(self) is RoutingLine and self.id.startswith('canvas-'):
            raise ValueError('线路调用名不能使用系统保留的 canvas- 前缀')
        if not any(node.mode == "balanced" for node in self.canvas.nodes):
            raise ValueError("每条线路至少需要一个参与均衡的模型节点")
        return self

    def runtime_group(self) -> dict[str, object]:
        group: dict[str, object] = {
            "group_name": self.id,
            "models": [self.runtime_model(node.id) for node in self.canvas.nodes if node.mode == "balanced"],
            "routing_strategy": "least-busy" if self.routing_strategy == "smart-load-balance" else self.routing_strategy,
            "routing_strategy_args": None,
        }
        if self.routing_strategy == "priority":
            group["model_priorities"] = {
                self.runtime_model(node.id): node.priority for node in self.canvas.nodes if node.mode == "balanced"
            }
            group.pop("routing_strategy_args", None)
        return group

    def runtime_model(self, node_id: str) -> str:
        return f"{self.id}__{node_id}"

    @property
    def call_name(self) -> str:
        return self.id


class CanvasRuntimeLine(RoutingLine):
    entry_model: str


def global_route_available(lines: list[RoutingLine], active: object | None, name: str = GLOBAL_ROUTE_ID) -> bool:
    from realai_private.deployment_visibility import visible_deployments

    used = {line.id for line in lines}
    if active is not None:
        used.update(row["model_name"] for row in visible_deployments(active.registry().deployments()))
        used.update(active.registry().aliases())
    return name not in used


def execution_lines(
    settings: RouteSettings, canvas: RouteCanvas | None, lines: list[RoutingLine], active: object | None = None,
) -> list[RoutingLine]:
    result = list(lines)
    if canvas is None or not canvas.entry_models():
        return result
    if global_route_available(lines, active, settings.global_route_name):
        result.append(RoutingLine(
            id=settings.global_route_name, name="全局模型路由", canvas=canvas, routing_strategy=settings.routing_strategy,
            session_affinity=settings.session_affinity,
        ))
    for model in canvas.entry_models():
        entries = {node.id for node in canvas.nodes if node.model == model and node.mode == 'balanced'}
        reached = set(entries)
        for _ in canvas.nodes:
            reached.update(edge.target for edge in canvas.edges if edge.source in reached)
        nodes = [node.model_copy(update={'mode': 'balanced' if node.id in entries else 'backup'})
                 for node in canvas.nodes if node.id in reached]
        namespace = 'canvas-' + hashlib.sha256(model.encode()).hexdigest()[:20]
        graph = canvas.model_copy(update={'nodes': nodes, 'edges': [edge for edge in canvas.edges if edge.source in reached and edge.target in reached]})
        result.append(CanvasRuntimeLine(id=namespace, name=model, entry_model=model,
                                        routing_strategy=settings.routing_strategy, canvas=graph,
                                        session_affinity=settings.session_affinity))
    return result

class RouteDocument(BaseModel):
    model_config = ConfigDict(extra="forbid")
    router_settings: RouteSettings
    routing_lines: list[RoutingLine] = Field(default_factory=list, max_length=100)
    routing_canvas: RouteCanvas | None = None


class LineRename(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)
    original: str = Field(pattern=CALL_NAME)
    replacement: str = Field(pattern=CALL_NAME)


class RoutePublication(BaseModel):
    model_config = ConfigDict(extra="forbid")
    yaml_text: str = Field(max_length=64000)
    revision: StrictInt = Field(ge=0)
    canvas: RouteCanvas | None = None
    lines: list[RoutingLine] = Field(default_factory=list, max_length=100)
    rename: LineRename | None = None

    @model_validator(mode="after")
    def unique_lines(self):
        document = parse_route_document(self.yaml_text)
        if 'routing_canvas' in document.model_fields_set:
            if 'canvas' in self.model_fields_set and self.canvas != document.routing_canvas:
                raise ValueError('配置文件与画布节点不一致，请重新加载后编辑')
            self.canvas = document.routing_canvas
        if 'routing_lines' in document.model_fields_set:
            if 'lines' in self.model_fields_set and self.lines != document.routing_lines:
                raise ValueError('配置文件与画布线路不一致，请重新加载后编辑')
            self.lines = document.routing_lines
        if len({line.id for line in self.lines}) != len(self.lines):
            raise ValueError("路由线路标识不能重复")
        if len({line.name for line in self.lines}) != len(self.lines):
            raise ValueError("路由线路名称不能重复")
        return self


class LineRollback(BaseModel):
    revision: StrictInt = Field(ge=0)
    line_id: str | None = Field(default=None, pattern=CALL_NAME)


def check_rename(payload: RoutePublication, published: dict | None) -> None:
    if payload.rename is None:
        return
    before = {line["id"] for line in (published or {}).get("lines", [])}
    after = {line.id for line in payload.lines}
    if before - after != {payload.rename.original} or after - before != {payload.rename.replacement}:
        raise HTTPException(409, "待改名的线路已变更或新调用名已被占用，请刷新后重试")


def linked_settings(settings, removed, added):
    owned = {name for line in removed for name in (line.id, *(line.runtime_model(node.id) for node in line.canvas.nodes))}
    value = settings.model_dump()
    for kind, field in (("fallback", "fallbacks"), ("context", "context_window_fallbacks")):
        mappings = {}
        for row in value[field]:
            for name, targets in row.items():
                if name not in owned:
                    kept = [target for target in targets if target not in owned]
                    if kept:
                        mappings[name] = kept
        for line in added:
            if kind == "fallback":
                mappings[line.id] = [line.runtime_model(node.id) for node in line.canvas.nodes if node.mode == "balanced"]
            for node in line.canvas.nodes:
                targets = [line.runtime_model(edge.target) for edge in line.canvas.edges
                           if edge.source == node.id and edge.kind == kind]
                if targets:
                    mappings[line.runtime_model(node.id)] = targets
        value[field] = [{name: targets} for name, targets in mappings.items()]
    return value


def line_history(snapshot, current, rename: LineRename | None = None):
    def parts(value):
        lines = {line["id"]: RoutingLine.model_validate(line) for line in value.get("lines", [])}
        settings = RouteSettings.model_validate(value["settings"]) if value.get("settings") else baseline_settings()
        global_route = {"settings": linked_settings(settings, list(lines.values()), []), "canvas": value.get("canvas")}
        return lines, global_route

    if not snapshot:
        return {}
    old_lines, old_global = parts(snapshot)
    lines, global_route = parts(current)
    history = dict(snapshot.get("line_history", {}))
    if old_global != global_route:
        history[GLOBAL_ROUTE_ID] = old_global
    for identifier, line in lines.items():
        original = rename.original if rename and identifier == rename.replacement else identifier
        previous = old_lines.get(original)
        if previous is not None and line != previous:
            history[identifier] = previous.model_dump()
    return {identifier: state for identifier, state in history.items()
            if identifier == GLOBAL_ROUTE_ID or identifier in lines}


def stored_line_history(value):
    if not value or "line_history" in value:
        return (value or {}).get("line_history", {})
    if not value.get("previous"):
        return {}
    return line_history({"settings": value["previous"], "canvas": value.get("previous_canvas"),
                         "lines": value.get("previous_lines", [])}, value)


class UniqueLoader(yaml.SafeLoader):
    pass


def unique_mapping(loader, node, deep=False):
    result = {}
    for key_node, value_node in node.value:
        key = loader.construct_object(key_node, deep=deep)
        if not isinstance(key, str) or key in result:
            raise ValueError("配置字段必须为唯一的文本标识")
        result[key] = loader.construct_object(value_node, deep=deep)
    return result


UniqueLoader.add_constructor(yaml.resolver.BaseResolver.DEFAULT_MAPPING_TAG, unique_mapping)


def parse_route_document(text: str) -> RouteDocument:
    if len(text) > 64000 or text.count("&") + text.count("*") > 50:
        raise ValueError("配置内容过大或包含过多别名")
    try:
        raw = yaml.load(text, Loader=UniqueLoader)
    except yaml.YAMLError:
        raise ValueError('路由配置语法无效，请检查括号和缩进') from None
    return RouteDocument.model_validate(raw)


def parse_document(text: str) -> RouteSettings:
    return parse_route_document(text).router_settings


def baseline_settings() -> RouteSettings:
    path = Path(os.getenv("REALAI_CONFIG_PATH", "/etc/realai/config.yaml"))
    raw = yaml.safe_load(path.read_text(encoding="utf-8")) if path.exists() else {}
    fields = RouteSettings.model_fields
    values = {key: value for key, value in (raw or {}).get("router_settings", {}).items() if key in fields}
    return RouteSettings.model_validate(values)


def line_settings(settings: RouteSettings, lines: list[RoutingLine]) -> dict[str, object]:
    values = settings.model_dump()
    values.pop("session_affinity")
    values.pop("global_route_name")
    if settings.routing_strategy == "priority":
        values["routing_strategy"] = "simple-shuffle"
    elif settings.routing_strategy == "smart-load-balance":
        values["routing_strategy"] = "least-busy"
    groups = [line.runtime_group() for line in lines]
    values["routing_groups"] = groups
    managed = {name for line in lines for name in (line.call_name, *(line.runtime_model(node.id) for node in line.canvas.nodes))}
    policies = {}
    for line in lines:
        for node in line.canvas.nodes:
            if node.mode == 'detached':
                continue
            if node.num_retries is not None:
                policies[line.runtime_model(node.id)] = {'DefaultRetries': node.num_retries}
        entries = [node for node in line.canvas.nodes if node.mode == 'balanced']
        if entries and all(node.num_retries is not None for node in entries):
            retries = {node.num_retries for node in entries}
            if len(retries) == 1:
                policies[line.call_name] = {'DefaultRetries': next(iter(retries))}
    values['model_group_retry_policy'] = policies
    for field, kind in (("fallbacks", "fallback"), ("context_window_fallbacks", "context")):
        mappings = [row for row in values[field] if next(iter(row)) not in managed]
        for line in lines:
            models = {node.id: line.runtime_model(node.id) for node in line.canvas.nodes}
            entries = [node for node in line.canvas.nodes if node.mode == 'balanced'
                       and (kind == 'fallback' or any(edge.source == node.id and edge.kind == kind for edge in line.canvas.edges))]
            if line.routing_strategy == 'priority':
                entries.sort(key=lambda node: node.priority)
            if entries:
                order = [node.id for node in entries]
                explored = set()
                # Keep backups reachable when every balanced node is cooling down;
                # the SDK can skip a failed nested hop without walking its children.
                def append_backups(identifier):
                    if identifier in explored:
                        return
                    explored.add(identifier)
                    for edge in line.canvas.edges:
                        if edge.source == identifier and edge.kind == kind:
                            if edge.target not in order:
                                order.append(edge.target)
                            append_backups(edge.target)
                for entry in entries:
                    append_backups(entry.id)
                mappings.append({line.call_name: [models[identifier] for identifier in order]})
            mappings.extend(
                {models[node.id]: [models[edge.target] for edge in line.canvas.edges if edge.source == node.id and edge.kind == kind]}
                for node in line.canvas.nodes
                if any(edge.source == node.id and edge.kind == kind for edge in line.canvas.edges)
            )
        merged: dict[str, list[str]] = {}
        for row in mappings:
            for model, targets in row.items():
                merged[model] = list(dict.fromkeys([*merged.get(model, []), *targets]))
        values[field] = [{model: targets} for model, targets in merged.items()]
    # A deployment-file limit of two hops cannot traverse a line's pool and its
    # nested backup chain. Size the runtime ceiling to the validated finite DAG.
    required_hops = 2
    for field in ('fallbacks', 'context_window_fallbacks'):
        graph = {model: targets for row in values[field] for model, targets in row.items()}
        for root in graph:
            reached, pending = set(), [root]
            while pending:
                name = pending.pop()
                if name not in reached:
                    reached.add(name)
                    pending.extend(graph.get(name, []))
            required_hops = max(required_hops, len(reached))
    values['max_fallbacks'] = required_hops
    return values


def line_deployments(active: object, lines: list[RoutingLine]) -> list[dict[str, object]]:
    from litellm.types.router import Deployment
    deployments = active.registry().deployments()
    result = []
    for line in lines:
        for node in line.canvas.nodes:
            if node.mode == 'detached':
                continue
            for deployment in deployments:
                if deployment.get("model_name") != node.model:
                    continue
                original_info = deployment.get("model_info") or {}
                original_id = str(original_info.get("id") or hashlib.sha256(repr(deployment).encode()).hexdigest()[:16])
                identifier = f"realai-line-{line.id}-{node.id}-{original_id}"
                info = {
                    **original_info,
                    "id": identifier,
                    "realai_source_model": deployment["model_name"],
                    "realai_source_deployment": original_id,
                    "realai_routing_line": line.id,
                    "realai_routing_owner": line.entry_model if isinstance(line, CanvasRuntimeLine) else line.call_name,
                    "realai_canvas_entry": isinstance(line, CanvasRuntimeLine),
                    "realai_node_retry_scope": node.num_retries is not None,
                    "realai_session_affinity": line.session_affinity,
                    "realai_smart_balance": line.routing_strategy == "smart-load-balance",
                    "realai_shuffle_balance": line.routing_strategy == "simple-shuffle",
                }
                for key in ('allowed_fails', 'cooldown_time'):
                    if getattr(node, key) is not None:
                        info[key] = getattr(node, key)
                if node.retry_after is not None:
                    info['realai_retry_after'] = node.retry_after
                params = dict(deployment.get("litellm_params") or {})
                if node.timeout_seconds is not None:
                    params["timeout"] = node.timeout_seconds
                if node.max_parallel_requests is not None:
                    params["max_parallel_requests"] = node.max_parallel_requests
                result.append(Deployment.model_validate({
                    **deployment,
                    "litellm_params": params,
                    "model_name": line.runtime_model(node.id),
                    "model_info": info,
                }))
    return result


def validate_runtime(settings: RouteSettings, lines: list[RoutingLine] | None = None) -> None:
    """Exercise the supported settings on a detached router before publication."""
    from litellm import Router
    from litellm.router_api import ChangeSet
    values = line_settings(settings, lines or [])
    candidate = Router(model_list=[])
    candidate.apply(ChangeSet(settings={key: value for key, value in values.items() if key != 'max_fallbacks'},
                              assign={'max_fallbacks': values['max_fallbacks']}))


def runtime_settings():
    from litellm.proxy import proxy_server
    return proxy_server.llm_router


def check_models(settings: RouteSettings, lines: list[RoutingLine] | None = None) -> None:
    active = runtime_settings()
    names = {row["model_name"] for row in active.registry().deployments()} if active is not None else set()
    names.update(name for line in lines or [] for name in (line.id, *(line.runtime_model(node.id) for node in line.canvas.nodes)))
    for row in settings.fallbacks + settings.context_window_fallbacks:
        source, targets = next(iter(row.items()))
        if source not in names or any(name not in names for name in targets):
            raise ValueError("备用映射包含尚未接入的模型，请先在模型管理中登记")


def check_lines(lines: list[RoutingLine]) -> None:
    from realai_private.deployment_visibility import visible_deployments
    active = runtime_settings()
    names = {row["model_name"] for row in visible_deployments(active.registry().deployments())} if active is not None else set()
    line_models = [node.model for line in lines for node in line.canvas.nodes]
    aliases = set(active.registry().aliases()) if active is not None else set()
    if any(model not in names for model in line_models):
        raise ValueError("路由线路包含尚未接入的模型，请先在模型管理中登记")
    if any(line.id in names or line.id in aliases for line in lines):
        raise ValueError("线路标识与现有模型组重名，请修改线路标识")
    virtual_names = [line.runtime_model(node.id) for line in lines for node in line.canvas.nodes]
    line_names = {line.id for line in lines}
    if len(virtual_names) != len(set(virtual_names)) or any(name in names or name in aliases or name in line_names for name in virtual_names):
        raise ValueError("线路节点调用标识与已有模型重名，请修改线路标识或节点标识")


def validate_line_mappings(settings: RouteSettings, lines: list[RoutingLine]) -> None:
    for line in lines:
        for kind, field in (("fallback", "fallbacks"), ("context", "context_window_fallbacks")):
            available = {name: targets for row in getattr(settings, field) for name, targets in row.items()}
            for source_node in line.canvas.nodes:
                targets = [edge.target for edge in line.canvas.edges if edge.source == source_node.id and edge.kind == kind]
                if not targets:
                    continue
                source_name = line.runtime_model(source_node.id)
                target_names = [line.runtime_model(target) for target in targets]
                if available.get(source_name) != target_names:
                    raise ValueError("线路画布连线与备用配置不一致，请重新校验")


class RouteSynchronizer:
    def __init__(self):
        self.lock = asyncio.Lock()
        self.checked = 0.0
        self.row = None
        self.revision = 0
        self.last_error = None

    async def refresh(self, force=False):
        async with self.lock:
            if force or time.monotonic() - self.checked >= 2:
                try:
                    from litellm.proxy import proxy_server
                    from litellm.repositories.config_repository import ConfigRepository
                    database = proxy_server.prisma_client
                    if database is not None:
                        row = await asyncio.wait_for(ConfigRepository(database, use_writer=True).get_param(CONFIG_KEY), timeout=0.8)
                        self.row = row.param_value if row else None
                        self.last_error = None
                    self.checked = time.monotonic()
                except Exception:
                    self.checked = time.monotonic()
                    self.last_error = "路由配置同步失败，继续使用最近一次成功配置"
            self.apply()

    def apply(self):
        if not self.row:
            return
        from litellm.router_api import ChangeSet
        active = runtime_settings()
        if active is None:
            return
        try:
            from litellm.types.router import Deployment
            settings = RouteSettings.model_validate(self.row["settings"])
            lines = execution_lines(
                settings, RouteCanvas.model_validate(self.row['canvas']) if self.row.get('canvas') else None,
                [RoutingLine.model_validate(item) for item in self.row.get("lines", [])], active,
            )
            desired = line_settings(settings, lines)
            max_fallbacks = desired.pop('max_fallbacks')
            current = active.settings().as_dict()
            desired_deployments = line_deployments(active, lines)
            desired_ids = {item.model_info.id for item in desired_deployments}
            current_managed = [item for item in active.registry().deployments() if str((item.get("model_info") or {}).get("id", "")).startswith("realai-line-")]
            current_by_id = {
                str((item.get("model_info") or {}).get("id")): Deployment.model_validate(item)
                for item in current_managed
            }
            upserts = [
                item for item in desired_deployments
                if current_by_id.get(item.model_info.id) != item
            ]
            stale_ids = [str((item.get("model_info") or {}).get("id")) for item in current_managed if str((item.get("model_info") or {}).get("id")) not in desired_ids]
            if any(current.get(key) != value for key, value in desired.items()) or active.max_fallbacks != max_fallbacks or upserts or stale_ids:
                # Synchronous update: no event-loop yield or router replacement.
                # Existing requests and streams keep their connection and task.
                active.apply(ChangeSet(settings=desired, assign={'max_fallbacks': max_fallbacks}, upsert=upserts, delete=stale_ids))
            self.revision = int(self.row["revision"])
        except Exception:
            self.last_error = "在线路由配置应用失败，保留最近运行状态，请检查配置"


synchronizer = RouteSynchronizer()


def route_configuration_router():
    router = APIRouter(prefix="/private/routing", tags=["在线路由配置"])

    @router.get("/deployment-preview")
    async def deployment_preview(actor: Actor):
        require_admin(actor)
        path = Path(os.getenv("REALAI_CONFIG_PATH", "/etc/realai/config.yaml"))
        raw = yaml.safe_load(path.read_text(encoding="utf-8")) if path.exists() else {}
        def redact(node):
            if isinstance(node, dict):
                return {key: "<敏感配置已隐藏>" if re.search(r"key|password|secret|token|credential|database_url|redis_url|authorization|header", str(key), re.I) else redact(value) for key, value in node.items()}
            if isinstance(node, list):
                return [redact(value) for value in node]
            if isinstance(node, str) and node.startswith("os.environ/"):
                return "<部署环境引用>"
            return node
        return {"yaml_text": yaml.safe_dump(redact(raw or {}), allow_unicode=True, sort_keys=False), "message": "部署文件只读预览，敏感字段已隐藏。在线发布仅覆盖可热更新的路由参数，不改写部署文件。"}

    @router.get("/configuration")
    async def read(actor: Actor, repository: Repository):
        require_admin(actor)
        row = await repository.get_param(CONFIG_KEY)
        value = row.param_value if row else None
        settings = RouteSettings.model_validate(value["settings"]) if value else baseline_settings()
        await synchronizer.refresh(force=True)
        lines = [RoutingLine.model_validate(item) for item in value.get("lines", [])] if value else []
        canvas = RouteCanvas.model_validate(value["canvas"]) if value and value.get("canvas") else None
        return {"revision": value["revision"] if value else 0, "yaml_text": yaml.safe_dump({"router_settings": settings.model_dump(), "routing_lines": [line.model_dump() for line in lines], "routing_canvas": value.get('canvas') if value else None}, allow_unicode=True, sort_keys=False),
                "settings": settings.model_dump(), "canvas": value.get("canvas") if value else None,
                "lines": [line.model_dump() for line in lines],
                "global_route_id": settings.global_route_name if canvas and canvas.entry_models()
                and global_route_available(lines, runtime_settings(), settings.global_route_name) else None,
                "source": "数据库在线配置" if value else "部署配置文件", "applied_revision": synchronizer.revision,
                "sync_error": synchronizer.last_error, "previous_available": bool(value and value.get("previous")),
                "line_rollback_ids": sorted(stored_line_history(value)),
                "message": "仅编辑可热更新的路由参数。模型与密钥、数据库、监听端口及缓存连接由各自页面或部署环境管理。"}

    @router.get("/drafts")
    async def read_drafts(actor: Actor, repository: Repository):
        require_admin(actor)
        row = await repository.get_param(DRAFT_KEY)
        value = row.param_value if row else {}
        published = await repository.get_param(CONFIG_KEY)
        current = {line["id"]: RoutingLine.model_validate(line).model_dump()
                   for line in (published.param_value if published else {}).get("lines", [])}
        drafts = {identifier: line for identifier, line in value.get("lines", {}).items()
                  if current.get(line["id"]) != line}
        return {"lines": list(drafts.values()), "renamed_from": {
            line["id"]: identifier for identifier, line in drafts.items() if identifier != line["id"]
        }}

    async def update_draft(repository, identifier, line=None):
        row = await repository.get_param(DRAFT_KEY)
        value = row.param_value if row else {}
        revision = value.get("revision", 0)
        lines = dict(value.get("lines", {}))
        if line is None:
            if identifier not in lines:
                return
            lines.pop(identifier)
        else:
            published = await repository.get_param(CONFIG_KEY)
            current = {item["id"]: item for item in (published.param_value if published else {}).get("lines", [])}
            if identifier != line.id and identifier not in current and identifier not in lines:
                raise HTTPException(404, "待改名的线路已不存在，请刷新后重试")
            settings = RouteSettings.model_validate((published.param_value if published else {}).get("settings", {}))
            if line.id == settings.global_route_name:
                raise HTTPException(422, "该调用名已被全局模型路由使用")
            if (identifier != line.id and line.id in current) or any(
                key != identifier and (key == line.id or item["id"] == line.id) for key, item in lines.items()
            ):
                raise HTTPException(409, "线路调用名已被占用，请使用其他名称")
            if len(lines) >= 100 and identifier not in lines:
                raise HTTPException(422, "未发布线路草稿已达到一百条")
            lines[identifier] = line.model_dump()
        if not await repository.set_param_if_revision(DRAFT_KEY, {"revision": revision + 1, "lines": lines}, revision):
            raise HTTPException(409, "线路草稿已被其他管理员更新，请刷新后重试")

    @router.put("/drafts/{identifier}")
    async def save_draft(identifier: str, line: RoutingLine, actor: Actor, repository: Repository):
        require_admin(actor, write=True)
        if GLOBAL_ROUTE_ID in (identifier, line.id):
            raise HTTPException(422, "线路调用名无效或已保留")
        try:
            check_lines([line])
        except ValueError as error:
            raise HTTPException(422, str(error)) from None
        await update_draft(repository, identifier, line)
        return {"message": "已保存线路及画布草稿"}

    @router.delete("/drafts/{identifier}")
    async def delete_draft(identifier: str, actor: Actor, repository: Repository):
        require_admin(actor, write=True)
        await update_draft(repository, identifier)
        return {"message": "已删除线路草稿"}

    @router.get("/lines")
    async def available_lines(actor: Actor, repository: Repository):
        row = await repository.get_param(CONFIG_KEY)
        stored = row.param_value if row else {}
        lines = [RoutingLine.model_validate(item) for item in stored.get("lines", [])]
        options = [{"id": line.id, "name": line.name} for line in lines]
        if not stored.get("canvas"):
            return {"lines": options}
        call_name = RouteSettings.model_validate(stored.get("settings", {})).global_route_name
        if not RouteCanvas.model_validate(stored["canvas"]).entry_models() or not global_route_available(lines, runtime_settings(), call_name):
            return {"lines": options}
        if not user_api_key_has_admin_view(actor):
            from litellm.proxy import proxy_server
            from litellm.proxy.utils import get_available_models_for_user

            allowed = await get_available_models_for_user(
                user_api_key_dict=actor,
                llm_router=proxy_server.llm_router,
                general_settings=proxy_server.general_settings,
                user_model=proxy_server.user_model,
                prisma_client=proxy_server.prisma_client,
                proxy_logging_obj=proxy_server.proxy_logging_obj,
                user_api_key_cache=proxy_server.user_api_key_cache,
            )
            if call_name not in allowed:
                return {"lines": options}
        return {"lines": [{"id": call_name, "name": "全局模型路由"}, *options]}

    async def validate_publication(payload: RoutePublication, actor: Actor):
        require_admin(actor, write=True)
        try:
            settings = parse_document(payload.yaml_text)
        except ValueError:
            raise HTTPException(422, "配置校验失败，请检查字段、范围、备用模型和缩进。") from None
        active = runtime_settings()
        if (payload.canvas and payload.canvas.entry_models() or settings.global_route_name != GLOBAL_ROUTE_ID) and not global_route_available(payload.lines, active, settings.global_route_name):
            raise HTTPException(422, f"全局线路调用名 {settings.global_route_name} 已被占用，请使用其他名称。")
        try:
            check_models(settings, payload.lines)
            check_lines(payload.lines)
            validate_line_mappings(settings, payload.lines)
            if payload.canvas is not None:
                active = runtime_settings()
                names = {row["model_name"] for row in active.registry().deployments()} if active is not None else set()
                validate_canvas(payload.canvas, settings, names)
            active = runtime_settings()
            names = {row["model_name"] for row in active.registry().deployments()} if active is not None else set()
            if any(node.model not in names for line in payload.lines for node in line.canvas.nodes):
                raise ValueError("路由线路包含尚未接入的模型")
            runtime_lines = execution_lines(settings, payload.canvas, payload.lines, active)
            check_lines([line for line in runtime_lines if not isinstance(line, CanvasRuntimeLine)])
            validate_runtime(settings, runtime_lines)
        except Exception:
            raise HTTPException(422, "配置校验失败：请检查字段、范围、备用模型和缩进。仅支持页面列出的可热更新参数。") from None
        return {"valid": True, "settings": settings.model_dump(), "lines": [line.model_dump() for line in payload.lines],
                "canvas": payload.canvas.model_dump(exclude_none=True) if payload.canvas else None,
                "yaml_text": yaml.safe_dump({"router_settings": settings.model_dump(), "routing_lines": [line.model_dump() for line in payload.lines], "routing_canvas": payload.canvas.model_dump(exclude_none=True) if payload.canvas else None}, sort_keys=False),
                "message": "校验通过。发布后各工作进程在接收新请求时同步，通常不超过两秒，无需重启。"}

    @router.post("/preview")
    async def preview(payload: RoutePublication, actor: Actor, repository: Repository):
        require_admin(actor, write=True)
        if payload.rename:
            row = await repository.get_param(CONFIG_KEY)
            check_rename(payload, row.param_value if row else None)
        return await validate_publication(payload, actor)

    @router.put("/configuration")
    async def publish(payload: RoutePublication, actor: Actor, repository: Repository):
        require_admin(actor, write=True)
        previous = await repository.get_param(CONFIG_KEY)
        old = previous.param_value if previous else None
        if any(line.id == GLOBAL_ROUTE_ID for line in payload.lines) and not any(
            line["id"] == GLOBAL_ROUTE_ID for line in (old or {}).get("lines", [])
        ):
            raise HTTPException(422, f"{GLOBAL_ROUTE_ID} 是全局模型路由的调用名，请填写其他线路调用名。")
        revision = int(old["revision"]) if old else 0
        if payload.revision != revision:
            raise HTTPException(409, "配置已被其他管理员修改，请重新加载后编辑")
        check_rename(payload, old)
        await validate_publication(payload, actor)
        settings = parse_document(payload.yaml_text)
        check_lines(payload.lines)
        value = {"revision": revision + 1, "settings": settings.model_dump(), "canvas": payload.canvas.model_dump(exclude_none=True) if payload.canvas else None,
                 "lines": [line.model_dump(exclude_none=True) for line in payload.lines],
                 "previous": old["settings"] if old else baseline_settings().model_dump(), "previous_canvas": old.get("canvas") if old else None,
                 "previous_lines": old.get("lines", []) if old else [],
                 "updated_by": actor.user_id, "updated_at": int(time.time())}
        if old:
            value["line_history"] = line_history({**old, "line_history": stored_line_history(old)}, value, payload.rename)
        if not await repository.set_param_if_revision(CONFIG_KEY, value, revision):
            raise HTTPException(409, "配置已更新，请重新加载后编辑")
        synchronizer.row = value
        synchronizer.checked = time.monotonic()
        synchronizer.apply()
        if payload.lines:
            draft_row = await repository.get_param(DRAFT_KEY)
            draft_state = draft_row.param_value if draft_row else {}
            saved_drafts = draft_state.get("lines", {})
            applied = {line.id: line.model_dump() for line in payload.lines}
            matched = {identifier for identifier, draft in saved_drafts.items()
                       if applied.get(draft["id"]) == draft}
            if matched:
                draft_revision = draft_state["revision"]
                await repository.set_param_if_revision(DRAFT_KEY, {
                    "revision": draft_revision + 1,
                    "lines": {identifier: line for identifier, line in saved_drafts.items() if identifier not in matched},
                }, draft_revision)
        return {"revision": value["revision"], "applied_revision": synchronizer.revision, "sync_error": synchronizer.last_error,
                "message": "已发布到数据库。各工作进程在新请求进入前同步，通常不超过两秒，无需重启服务。"}

    @router.post("/line-rollback")
    async def rollback_line(payload: LineRollback, actor: Actor, repository: Repository):
        require_admin(actor, write=True)
        row = await repository.get_param(CONFIG_KEY)
        value = row.param_value if row else {}
        if value.get("revision", 0) != payload.revision:
            raise HTTPException(409, "配置已更新，请刷新后重试")
        previous = stored_line_history(value).get(payload.line_id or GLOBAL_ROUTE_ID)
        if previous is None:
            raise HTTPException(409, "该线路暂无可回退的版本")
        lines = [RoutingLine.model_validate(line) for line in value.get("lines", [])]
        settings = RouteSettings.model_validate(value["settings"])
        canvas = value.get("canvas")
        rename = None
        if payload.line_id is None:
            settings = RouteSettings.model_validate(previous["settings"])
            settings = linked_settings(settings, [], lines)
            canvas = previous["canvas"]
        else:
            restored = RoutingLine.model_validate(previous)
            if restored.id != payload.line_id:
                rename = LineRename(original=payload.line_id, replacement=restored.id)
                if any(line.id == restored.id for line in lines):
                    raise HTTPException(409, "上次发布的调用名已被占用，无法回退")
            removed = [line for line in lines if line.id == payload.line_id]
            lines = [restored if line.id == payload.line_id else line for line in lines]
            settings = linked_settings(settings, removed, [restored])
        result = await publish(RoutePublication(revision=payload.revision, canvas=canvas, lines=lines, rename=rename,
                                               yaml_text=yaml.safe_dump({"router_settings": settings})), actor, repository)
        return {**result, "message": "线路已回退至上次发布的版本"}

    @router.post("/rollback")
    async def rollback(payload: RoutePublication, actor: Actor, repository: Repository):
        require_admin(actor, write=True)
        row = await repository.get_param(CONFIG_KEY)
        if not row or not row.param_value.get("previous"):
            raise HTTPException(409, "暂无可回退的路由配置")
        return await publish(RoutePublication(revision=payload.revision, yaml_text=yaml.safe_dump({"router_settings": row.param_value["previous"]}), canvas=row.param_value.get("previous_canvas"), lines=row.param_value.get("previous_lines", [])), actor, repository)

    return router
