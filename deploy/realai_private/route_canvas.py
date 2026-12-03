from __future__ import annotations

from collections import defaultdict
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, StrictInt, model_validator


class CanvasNode(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)
    id: str = Field(pattern=r"^[A-Za-z0-9_-]{1,80}$")
    model: str = Field(min_length=1, max_length=256)
    priority: int = Field(default=1, ge=1, le=1000)
    mode: Literal["balanced", "backup", "detached"] = "balanced"
    num_retries: StrictInt | None = Field(default=None, ge=0, le=10)
    allowed_fails: StrictInt | None = Field(default=None, ge=1, le=100)
    cooldown_time: StrictInt | None = Field(default=None, ge=1, le=3600)
    retry_after: StrictInt | None = Field(default=None, ge=0, le=120)
    timeout_seconds: StrictInt | None = Field(default=None, ge=1, le=3600)
    max_parallel_requests: StrictInt | None = Field(default=None, ge=1, le=10000)
    x: float = Field(ge=0, le=100000, allow_inf_nan=False)
    y: float = Field(ge=0, le=100000, allow_inf_nan=False)


class CanvasEdge(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)
    source: str = Field(max_length=80)
    target: str = Field(max_length=80)
    kind: Literal["fallback", "context"] = "fallback"


class CanvasPosition(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)
    x: float = Field(ge=0, le=3000, allow_inf_nan=False)
    y: float = Field(ge=0, le=3000, allow_inf_nan=False)


class CanvasLayout(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)
    entry: CanvasPosition = CanvasPosition(x=25, y=65)
    balance: CanvasPosition = CanvasPosition(x=230, y=60)


class RouteCanvas(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)
    nodes: list[CanvasNode] = Field(max_length=200)
    edges: list[CanvasEdge] = Field(max_length=400)
    layout: CanvasLayout | None = None

    def entry_models(self) -> tuple[str, ...]:
        return tuple(dict.fromkeys(node.model for node in self.nodes if node.mode == "balanced"))

    @model_validator(mode="after")
    def valid_graph(self):
        ids = {node.id for node in self.nodes}
        if len(ids) != len(self.nodes):
            raise ValueError("画布节点标识不能重复")
        if self.nodes and not any(node.mode == "balanced" for node in self.nodes):
            raise ValueError("每条线路至少需要一个参与均衡的模型节点")
        connected = {node.id for node in self.nodes if node.mode == 'balanced'}
        for _ in self.nodes:
            connected.update(edge.target for edge in self.edges if edge.source in connected)
        if any(node.mode == "backup" and node.id not in connected for node in self.nodes):
            raise ValueError("仅作为备用的模型节点必须接入备用连线")
        detached = {node.id for node in self.nodes if node.mode == 'detached'}
        if any(edge.source in detached or edge.target in detached for edge in self.edges):
            raise ValueError('未接入节点不能保留执行连线，请接入节点或移除连线')
        links = {(edge.source, edge.target, edge.kind) for edge in self.edges}
        if len(links) != len(self.edges):
            raise ValueError("画布连线不能重复")
        if any(edge.source not in ids or edge.target not in ids or edge.source == edge.target for edge in self.edges):
            raise ValueError("画布连线必须连接两个有效模型组")
        graph = defaultdict(list)
        for edge in self.edges:
            graph[edge.source].append(edge.target)

        completed = set()

        def visit(node, path):
            if node in path:
                raise ValueError("画布不能存在循环备用关系")
            if node in completed:
                return
            for target in graph[node]:
                visit(target, path | {node})
            completed.add(node)

        for node in ids:
            visit(node, set())
        return self

    def mappings(self, kind):
        models = {node.id: node.model for node in self.nodes}
        return [{node.model: [models[edge.target] for edge in self.edges if edge.source == node.id and edge.kind == kind]}
                for node in self.nodes if any(edge.source == node.id and edge.kind == kind for edge in self.edges)]


def validate_canvas(canvas, settings, model_names):
    if any(node.model not in model_names for node in canvas.nodes):
        raise ValueError("画布包含尚未接入的模型")
    if len({node.model for node in canvas.nodes}) != len(canvas.nodes):
        # Repeated models are distinct executable nodes. Their ID-based graph is
        # compiled into private pools, so legacy model-name maps are insufficient.
        return
    for kind, field in (("fallback", "fallbacks"), ("context", "context_window_fallbacks")):
        expected = {name: targets for row in canvas.mappings(kind) for name, targets in row.items()}
        actual = {name: targets for row in getattr(settings, field) for name, targets in row.items()}
        if any(actual.get(name) != targets for name, targets in expected.items()):
            raise ValueError("画布连线与路由配置不一致，请重新校验")
