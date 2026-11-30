"use client";
import { useState, useRef, type PointerEvent, type KeyboardEvent } from "react";
import { ArrowRight, GripVertical, Plus, Minus, X, Maximize } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { RoutingInstance } from "@/components/routing_monitor/types";
import { formatNumber, strategies } from "@/components/routing_monitor/types";
import { connectionError, defaultLayout, type Graph, type GraphEdge, type Position } from "./graph";

type Gesture =
  | { type: "pan"; start: Position; client: Position }
  | { type: "node"; id: string; start: Position; client: Position; anchor: boolean }
  | { type: "wire"; source: string };
const clamp = (value: number) => Math.max(0, Math.min(3000, value));
const directions: Record<string, Position> = {
  ArrowLeft: { x: -20, y: 0 },
  ArrowRight: { x: 20, y: 0 },
  ArrowUp: { x: 0, y: -20 },
  ArrowDown: { x: 0, y: 20 },
};
const curve = (a: Position, b: Position) => {
  const bend = Math.max(70, Math.abs(b.x - a.x) / 2);
  return `M${a.x} ${a.y} C${a.x + bend} ${a.y}, ${b.x - bend} ${b.y}, ${b.x} ${b.y}`;
};
export default function GraphEditor({
  graph,
  change,
  editable,
  strategy,
  instances,
  kind = "fallback",
}: {
  graph: Graph;
  change: (graph: Graph) => void;
  editable: boolean;
  strategy: string;
  instances: RoutingInstance[];
  kind?: GraphEdge["kind"];
}) {
  const [zoom, setZoom] = useState(0.7);
  const [pan, setPan] = useState<Position>({ x: 0, y: 0 });
  const [from, setFrom] = useState<string | null>(null);
  const [wire, setWire] = useState<Position | null>(null);
  const [error, setError] = useState("");
  const viewport = useRef<HTMLDivElement>(null);
  const gesture = useRef<Gesture | null>(null);
  const layout = graph.layout ?? defaultLayout;
  const width = Math.max(
    1000,
    layout.entry.x + 180,
    layout.balance.x + 205,
    ...graph.nodes.map((node) => node.x + 280),
  );
  const height = Math.max(
    360,
    layout.entry.y + 120,
    layout.balance.y + 150,
    ...graph.nodes.map((node) => node.y + 200),
  );
  const fit = () => {
    const area = viewport.current;
    if (!area) return;
    setZoom(Math.max(0.2, Math.min(1, (area.clientWidth - 48) / width, (area.clientHeight - 48) / height)));
    setPan({ x: 24, y: 24 });
  };
  const position = (event: { clientX: number; clientY: number }): Position => {
    const box = viewport.current!.getBoundingClientRect();
    return { x: (event.clientX - box.left - pan.x) / zoom, y: (event.clientY - box.top - pan.y) / zoom };
  };
  const updatePosition = (id: string, value: Position, anchor = false) => {
    const next = { x: clamp(value.x), y: clamp(value.y) };
    if (anchor) change({ ...graph, layout: { ...layout, [id]: next } });
    else change({ ...graph, nodes: graph.nodes.map((node) => (node.id === id ? { ...node, ...next } : node)) });
  };
  const capture = (pointerId: number) => {
    viewport.current?.focus({ preventScroll: true });
    viewport.current?.setPointerCapture(pointerId);
  };
  const beginNode = (event: PointerEvent<HTMLDivElement>, id: string, start: Position, anchor = false) => {
    event.stopPropagation();
    if (!editable || event.button !== 0) return;
    event.preventDefault();
    gesture.current = { type: "node", id, start, client: { x: event.clientX, y: event.clientY }, anchor };
    capture(event.pointerId);
  };
  const moveKeyboard = (event: KeyboardEvent<HTMLDivElement>, id: string, start: Position, anchor = false) => {
    const delta = directions[event.key];
    if (event.target !== event.currentTarget || !editable || !delta) return;
    event.preventDefault();
    updatePosition(
      id,
      {
        x: start.x + delta.x,
        y: start.y + delta.y,
      },
      anchor,
    );
  };
  const connect = (source: string, target: string) => {
    const edge = { source, target, kind };
    const problem = connectionError(graph, edge);
    if (problem) {
      setError(problem);
      return;
    }
    change({ ...graph, edges: [...graph.edges, edge] });
    setFrom(null);
    setError("");
  };
  const startConnection = (event: PointerEvent<HTMLButtonElement>, source: string) => {
    event.stopPropagation();
    if (!editable || event.button !== 0) return;
    event.preventDefault();
    setFrom(source);
    setError("");
    setWire(position(event));
    gesture.current = { type: "wire", source };
    capture(event.pointerId);
  };
  const pointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const active = gesture.current;
    if (!active) return;
    if (active.type === "wire") {
      setWire(position(event));
      return;
    }
    const delta = { x: event.clientX - active.client.x, y: event.clientY - active.client.y };
    if (active.type === "pan") setPan({ x: active.start.x + delta.x, y: active.start.y + delta.y });
    else
      updatePosition(
        active.id,
        { x: active.start.x + delta.x / zoom, y: active.start.y + delta.y / zoom },
        active.anchor,
      );
  };
  const finish = (event: PointerEvent<HTMLDivElement>) => {
    const active = gesture.current;
    gesture.current = null;
    setWire(null);
    if (viewport.current?.hasPointerCapture(event.pointerId)) viewport.current.releasePointerCapture(event.pointerId);
    if (active?.type !== "wire") return;
    const target = document.elementFromPoint(event.clientX, event.clientY)?.closest<HTMLElement>("[data-route-input]")
      ?.dataset.routeInput;
    if (target) connect(active.source, target);
  };
  const cancel = () => {
    gesture.current = null;
    setWire(null);
    setFrom(null);
  };
  const beginPan = (event: PointerEvent<HTMLDivElement>) => {
    const target = event.target as Element;
    if (target.closest("[data-route-node],button,input,select")) return;
    if (event.button !== 0 && event.button !== 1) return;
    const box = event.currentTarget.getBoundingClientRect();
    if (event.clientX > box.right - 20 && event.clientY > box.bottom - 20) return;
    event.preventDefault();
    gesture.current = { type: "pan", start: pan, client: { x: event.clientX, y: event.clientY } };
    capture(event.pointerId);
  };
  const canvasKeyboard = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "Escape") return;
    cancel();
    setError("");
  };
  const nodeStyle = "absolute rounded-xl border bg-card focus-visible:outline-2 focus-visible:outline-ring";
  const handleStyle =
    "absolute top-14 z-raised flex size-7 -translate-y-1/2 items-center justify-center rounded-full border-2 border-primary bg-background text-primary focus-visible:outline-2 focus-visible:outline-ring disabled:cursor-not-allowed disabled:opacity-40";
  return (
    <div className="min-w-0 space-y-3">
      <div className="flex items-center justify-end gap-2" aria-label="画布视图操作">
        <Button
          size="icon-sm"
          variant="outline"
          aria-label="缩小画布"
          onClick={() => setZoom(Math.max(0.2, zoom - 0.1))}
        >
          <Minus className="size-4" />
        </Button>
        <span className="w-12 text-center text-sm tabular-nums">{Math.round(zoom * 100)}%</span>
        <Button
          size="icon-sm"
          variant="outline"
          aria-label="放大画布"
          onClick={() => setZoom(Math.min(1.5, zoom + 0.1))}
        >
          <Plus className="size-4" />
        </Button>
        <Button size="sm" variant="ghost" onClick={fit}>
          <Maximize className="size-4" />
          适应画布
        </Button>
      </div>
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      <div
        ref={viewport}
        role="region"
        aria-label="路由画布"
        tabIndex={0}
        className="route-canvas relative h-[min(68vh,780px)] min-h-[520px] touch-none resize-y overflow-hidden rounded-xl border cursor-grab active:cursor-grabbing"
        onPointerDown={beginPan}
        onPointerMove={pointerMove}
        onPointerUp={finish}
        onPointerCancel={cancel}
        onKeyDown={canvasKeyboard}
      >
        {from && (
          <div
            role="status"
            className="absolute right-3 top-3 z-floating flex items-center gap-3 rounded-lg bg-blue-50 px-3 py-2 text-sm text-blue-800 dark:bg-blue-950 dark:text-blue-200"
          >
            选择备用模型的输入端点
            <Button variant="ghost" size="sm" onClick={cancel}>
              取消连接
            </Button>
          </div>
        )}
        <div
          className="absolute origin-top-left"
          data-route-scene
          style={{ width: 3400, height: 3400, transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})` }}
        >
          <svg className="pointer-events-none absolute inset-0" width={3400} height={3400} aria-hidden="true">
            <defs>
              <marker id="route-arrow" markerWidth="8" markerHeight="8" refX="7" refY="4" orient="auto">
                <path d="M0,0 L8,4 L0,8" fill="#2563eb" />
              </marker>
              <marker id="fallback-arrow" markerWidth="8" markerHeight="8" refX="7" refY="4" orient="auto">
                <path d="M0,0 L8,4 L0,8" fill="#b45309" />
              </marker>
              <marker id="context-arrow" markerWidth="8" markerHeight="8" refX="7" refY="4" orient="auto">
                <path d="M0,0 L8,4 L0,8" fill="#7c3aed" />
              </marker>
            </defs>
            <path
              d={curve(
                { x: layout.entry.x + 150, y: layout.entry.y + 40 },
                { x: layout.balance.x, y: layout.balance.y + 45 },
              )}
              fill="none"
              stroke="#2563eb"
              strokeWidth={2}
              markerEnd="url(#route-arrow)"
            />
            {graph.nodes.map((node) => (
              <path
                key={node.id}
                d={curve({ x: layout.balance.x + 175, y: layout.balance.y + 45 }, { x: node.x, y: node.y + 56 })}
                fill="none"
                stroke="#93b4e8"
                strokeWidth={1.5}
                markerEnd="url(#route-arrow)"
              />
            ))}
            {graph.edges.map((edge, index) => {
              const source = graph.nodes.find((node) => node.id === edge.source),
                target = graph.nodes.find((node) => node.id === edge.target);
              if (!source || !target) return null;
              return (
                <g key={`${edge.source}-${edge.target}-${edge.kind}`}>
                  <path
                    d={curve({ x: source.x + 240, y: source.y + 56 }, { x: target.x, y: target.y + 56 })}
                    fill="none"
                    stroke={edge.kind === "fallback" ? "#b45309" : "#7c3aed"}
                    strokeWidth={2.5}
                    strokeDasharray={edge.kind === "context" ? "6 4" : undefined}
                    markerEnd={`url(#${edge.kind === "fallback" ? "fallback" : "context"}-arrow)`}
                  />
                  <text x={source.x + 245} y={source.y + 44} fill="var(--foreground)" fontSize={11}>
                    备用{" "}
                    {
                      graph.edges
                        .slice(0, index + 1)
                        .filter((item) => item.source === edge.source && item.kind === edge.kind).length
                    }
                  </text>
                </g>
              );
            })}
            {from &&
              wire &&
              (() => {
                const node = graph.nodes.find((item) => item.id === from);
                return node ? (
                  <path
                    d={curve({ x: node.x + 240, y: node.y + 56 }, wire)}
                    fill="none"
                    stroke="#2563eb"
                    strokeWidth={2}
                    strokeDasharray="5 4"
                  />
                ) : null;
              })()}
          </svg>
          <div
            data-route-node
            className="absolute select-none rounded-xl bg-blue-700 p-4 text-white focus-visible:outline-2 focus-visible:outline-ring"
            aria-label="请求入口节点"
            tabIndex={editable ? 0 : -1}
            style={{ left: layout.entry.x, top: layout.entry.y, width: 150 }}
            onPointerDown={(event) => beginNode(event, "entry", layout.entry, true)}
            onKeyDown={(event) => moveKeyboard(event, "entry", layout.entry, true)}
          >
            <p className="font-semibold">请求入口</p>
            <p className="mt-1 text-xs text-blue-100">按请求模型名匹配</p>
          </div>
          <div
            data-route-node
            className="absolute select-none rounded-xl border border-blue-200 bg-blue-50 p-4 text-blue-950 focus-visible:outline-2 focus-visible:outline-ring dark:border-blue-700 dark:bg-blue-950 dark:text-blue-100"
            aria-label="负载均衡节点"
            tabIndex={editable ? 0 : -1}
            style={{ left: layout.balance.x, top: layout.balance.y, width: 175 }}
            onPointerDown={(event) => beginNode(event, "balance", layout.balance, true)}
            onKeyDown={(event) => moveKeyboard(event, "balance", layout.balance, true)}
          >
            <p className="flex items-center gap-2 font-semibold">
              <ArrowRight className="size-4" />
              负载均衡
            </p>
            <p className="mt-2 text-sm">{strategies[strategy] ?? "当前策略"}</p>
            <p className="mt-2 text-xs">在同模型健康副本中选择</p>
          </div>
          {graph.nodes.map((node) => {
            const rows = instances.filter((row) => row.model === node.model),
              healthy = rows.filter((row) => row.health === "healthy").length;
            const completed = rows.reduce((sum, row) => sum + (row.local_activity?.completed ?? 0), 0),
              share = rows.reduce((sum, row) => sum + (row.traffic_share ?? 0), 0);
            return (
              <div
                key={node.id}
                data-route-node
                className={`${nodeStyle} ${from === node.id ? "border-blue-600 ring-2 ring-blue-200" : "border-border"}`}
                style={{ left: node.x, top: node.y, width: 240 }}
                tabIndex={editable ? 0 : -1}
                aria-label={`模型节点 ${node.model}`}
                onPointerDown={(event) => {
                  if (!(event.target as Element).closest("button")) beginNode(event, node.id, node);
                }}
                onKeyDown={(event) => moveKeyboard(event, node.id, node)}
              >
                <button
                  type="button"
                  className={`${handleStyle} -left-3.5`}
                  aria-label={`连接至 ${node.model}`}
                  data-route-input={node.id}
                  disabled={!editable}
                  onClick={() => {
                    if (from) connect(from, node.id);
                    else setError("请先选择主模型的输出端点。");
                  }}
                >
                  <span className="size-2 rounded-full bg-primary" />
                </button>
                <button
                  type="button"
                  className={`${handleStyle} -right-3.5`}
                  aria-label={`从 ${node.model} 连接`}
                  disabled={!editable}
                  onPointerDown={(event) => startConnection(event, node.id)}
                  onClick={(event) => {
                    if (event.detail === 0) {
                      setFrom(node.id);
                      setError("");
                    }
                  }}
                >
                  <span className="size-2 rounded-full bg-primary" />
                </button>
                <div
                  className={`flex select-none items-center justify-between gap-2 rounded-t-xl bg-muted px-3 py-2 ${editable ? "cursor-grab active:cursor-grabbing" : ""}`}
                  aria-label={`拖动模型 ${node.model}`}
                  onPointerDown={(event) => beginNode(event, node.id, node)}
                >
                  <span className="flex items-center gap-2 text-xs font-medium">
                    <GripVertical className="size-4" />
                    模型组
                  </span>
                  <button
                    type="button"
                    aria-label={`删除节点 ${node.model}`}
                    disabled={!editable}
                    className="rounded p-1 hover:bg-background focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-40"
                    onPointerDown={(event) => event.stopPropagation()}
                    onClick={() =>
                      change({
                        ...graph,
                        nodes: graph.nodes.filter((item) => item.id !== node.id),
                        edges: graph.edges.filter((edge) => edge.source !== node.id && edge.target !== node.id),
                      })
                    }
                  >
                    <X className="size-3" />
                  </button>
                </div>
                <div className="space-y-2 p-3">
                  <p className="truncate text-sm font-semibold" title={node.model}>
                    {node.model}
                  </p>
                  <p className="text-xs text-muted-foreground">
                    {rows.length} 个副本 ·{" "}
                    <span className={healthy ? "text-emerald-700 dark:text-emerald-400" : ""}>
                      {healthy} 个已确认健康
                    </span>
                  </p>
                  <p className="text-xs text-muted-foreground">
                    {rows.some((row) => row.traffic_share != null)
                      ? `观测流量占比 ${formatNumber(share)}%`
                      : `已记录完成调用 ${completed} 次`}
                  </p>
                  <div className="flex justify-between gap-2">
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={!editable}
                      onClick={() => {
                        if (from) connect(from, node.id);
                        else setError("请先选择主模型的输出端点。");
                      }}
                    >
                      接入此处
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={!editable}
                      onClick={() => {
                        setFrom(node.id);
                        setError("");
                      }}
                    >
                      连接备用
                    </Button>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
