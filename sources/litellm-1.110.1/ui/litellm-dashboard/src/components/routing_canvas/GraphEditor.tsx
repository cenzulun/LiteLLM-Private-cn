"use client";
import { useState, useRef, useEffect, useId, type PointerEvent, type KeyboardEvent, type FormEvent } from "react";
import { ArrowRight, GripVertical, Plus, Minus, X, Maximize, Ellipsis } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { Dialog, DialogTrigger, DialogContent, DialogHeader, DialogTitle, DialogDescription } from "@/components/ui/dialog";
import type { RoutingInstance } from "@/components/routing_monitor/types";
import { formatNumber, strategies } from "@/components/routing_monitor/types";
import { anchorCenters, arrangeGraph, connectionError, displayLayout, joinsBalance, modelCardHeight, reachableModels, visibleNodePosition, type Graph, type GraphNode, type GraphEdge, type Position, type RouteSettings } from "./graph";

type Gesture =
  | { type: "pan"; start: Position; client: Position }
  | { type: "node"; id: string; start: Position; client: Position; anchor: boolean }
  | { type: "wire"; source: string };
const clamp = (value: number) => Math.max(0, Math.min(100000, value));
const policyNumbers = [
  { key: 'num_retries', label: '同模型重试次数', min: 0, max: 10 },
  { key: 'allowed_fails', label: '触发冷却失败次数', min: 1, max: 100 },
  { key: 'cooldown_time', label: '故障冷却（秒）', min: 1, max: 3600 },
  { key: 'retry_after', label: '重试间隔（秒）', min: 0, max: 120 },
] as const;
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
const publishedStyle = "border-emerald-200 bg-emerald-50 text-emerald-950 dark:border-emerald-800 dark:bg-emerald-950 dark:text-emerald-100";
const failedStyle = "border-red-200 bg-red-50 text-red-950 dark:border-red-800 dark:bg-red-950 dark:text-red-100";

function RouteWire({ d, arrow, active }: { d: string; arrow: string; active: boolean }) {
  return <path d={d} fill="none" strokeWidth={2} markerEnd={`url(#${arrow})`}
    className={active ? "route-wire-flow stroke-emerald-700 dark:stroke-emerald-400" : "stroke-slate-500"} />;
}

export default function GraphEditor({
  graph,
  change,
  editable,
  strategy,
  sessionAffinity = false,
  onBalanceChange,
  instances,
  published,
  runtimeStatus,
  models,
  kind = "fallback",
  nodeParameters = true,
  settings,
  onSettingsChange,
  onKindChange,
}: {
  graph: Graph;
  change: (graph: Graph) => void;
  editable: boolean;
  strategy: string;
  sessionAffinity?: boolean;
  onBalanceChange?: (strategy: string, sessionAffinity: boolean) => void;
  instances: RoutingInstance[];
  published: boolean;
  runtimeStatus: string;
  models: string[];
  kind?: GraphEdge["kind"];
  nodeParameters?: boolean;
  settings?: RouteSettings;
  onSettingsChange?: (settings: RouteSettings) => void;
  onKindChange?: (kind: GraphEdge['kind']) => void;
}) {
  const arrow = useId();
  const [configuring, setConfiguring] = useState<string | null>(null);
  const configNode = graph.nodes.find((node) => node.id === configuring);
  const saveNodeConfiguration = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!editable) return;
    const form = new FormData(event.currentTarget);
    const numeric = (name: string) => form.get(name) ? Number(form.get(name)) : null;
    if (configuring === "balance") onBalanceChange?.(String(form.get("strategy")), form.has("session_affinity"));
    else if (configNode) {
      const mode = form.get("mode") as GraphNode["mode"];
      const replacement = { ...configNode, model: String(form.get("model")), mode,
        num_retries: numeric("num_retries"), allowed_fails: numeric("allowed_fails"),
        cooldown_time: numeric("cooldown_time"), retry_after: numeric("retry_after"),
        timeout_seconds: numeric("timeout"), max_parallel_requests: numeric("parallel"),
        priority: numeric("priority") ?? configNode.priority };
      change({ ...graph, nodes: graph.nodes.map((node) => node.id === configNode.id ? replacement : node),
        edges: mode === "detached" ? graph.edges.filter((edge) => edge.source !== configNode.id && edge.target !== configNode.id) : graph.edges });
    } else if (settings && onSettingsChange) {
      onSettingsChange({ ...settings, num_retries: Number(form.get("num_retries")), allowed_fails: Number(form.get("allowed_fails")),
        cooldown_time: Number(form.get("cooldown_time")), retry_after: Number(form.get("retry_after")),
        timeout: Number(form.get("timeout")), enable_weighted_failover: form.has("weighted") });
    }
    setConfiguring(null);
  };
  const [zoom, setZoom] = useState(0.7);
  const [pan, setPan] = useState<Position>({ x: 0, y: 0 });
  const [from, setFrom] = useState<string | null>(null);
  const [wire, setWire] = useState<Position | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState('');
  const [adding, setAdding] = useState(false);
  const [newModel, setNewModel] = useState('');
  const addNode = () => {
    const area = viewport.current;
    const center = { x: ((area?.clientWidth ?? 1000) / 2 - pan.x) / zoom - 120, y: ((area?.clientHeight ?? 600) / 2 - pan.y) / zoom - 160 };
    const node = { id: globalThis.crypto?.randomUUID?.() ?? `node-${Date.now()}`, model: newModel || models[0], mode: 'detached' as const, ...visibleNodePosition(graph, center) };
    const next = { ...graph, nodes: [...graph.nodes, node] };
    change(next);
    const scale = Math.max(0.6, Math.min(1, zoom));
    setZoom(scale);
    setPan({ x: (area?.clientWidth ?? 1000) / 2 - (node.x + 120) * scale, y: (area?.clientHeight ?? 600) / 2 - (node.y + 160) * scale });
    setAdding(false);
    setNotice('节点已添加，点击负载均衡节点的“连接模型”后选择此节点，或将其连为备用。');
  };
  const selectBalance = () => { setFrom('balance'); setError(''); setNotice('请选择一个模型节点，点击“接入此处”完成均衡连接。'); };
  const viewport = useRef<HTMLDivElement>(null);
  const [nodeHeights, setNodeHeights] = useState<ReadonlyMap<string, number>>();
  const nodeIds = graph.nodes.map((node) => node.id).join("\\n");
  useEffect(() => {
    const cards = viewport.current?.querySelectorAll<HTMLElement>("[data-route-model]");
    if (!cards?.length || typeof ResizeObserver === "undefined") return;
    const measure = () => setNodeHeights(new Map(Array.from(cards, (card) => [
      card.dataset.routeModel!, card.offsetHeight,
    ])));
    const observer = new ResizeObserver(measure);
    cards.forEach((card) => observer.observe(card));
    measure();
    return () => observer.disconnect();
  }, [nodeIds]);
  const [inView, setInView] = useState(false);
  useEffect(() => {
    const area = viewport.current;
    if (!area || !published || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(([entry]) => setInView(entry.isIntersecting));
    observer.observe(area);
    return () => observer.disconnect();
  }, [published]);

  useEffect(() => {
    const area = viewport.current;
    if (!area) return;
    const wheel = (event: WheelEvent) => {
      if ((event.target as Element).closest('input,select,textarea,[role="dialog"]')) return;
      event.preventDefault();
      if (event.ctrlKey || event.metaKey) setZoom((value) => Math.max(0.08, Math.min(1.5, value - event.deltaY * 0.002)));
      else setPan((value) => ({ x: value.x - (event.shiftKey ? event.deltaY : event.deltaX), y: value.y - (event.shiftKey ? event.deltaX : event.deltaY) }));
    };
    area.addEventListener('wheel', wheel, { passive: false });
    return () => area.removeEventListener('wheel', wheel);
  }, []);
  const gesture = useRef<Gesture | null>(null);
  const layout = displayLayout(graph, nodeHeights);
  const liveNodes = published ? reachableModels(graph) : new Set<string>();
  const rowsByModel = Map.groupBy(instances, (row) => row.model);
  const unavailable = (row: RoutingInstance) => ["unhealthy", "cooldown", "blocked"].includes(row.health);
  const failedModels = new Set([...rowsByModel].filter(([, rows]) => rows.every(unavailable)).map(([model]) => model));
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
    ...graph.nodes.map((node) => node.y + 240),
  );
  const fit = () => {
    const area = viewport.current;
    if (!area) return;
    area.scrollTo({ top: 0, left: 0 });
    const nodes = [...area.querySelectorAll<HTMLElement>('[data-route-node]')];
    const contentWidth = Math.max(width, ...nodes.map((node) => node.offsetLeft + node.offsetWidth + 24));
    const contentHeight = Math.max(height, ...nodes.map((node) => node.offsetTop + node.offsetHeight + 24));
    setZoom(Math.max(0.08, Math.min(1, (area.clientWidth - 48) / contentWidth, (area.clientHeight - 48) / contentHeight)));
    setPan({ x: 24, y: 24 });
  };
  const arrange = () => {
    const area = viewport.current;
    const sizes = [...(area?.querySelectorAll<HTMLElement>('[data-route-model]') ?? [])].map((element) => ({ width: element.offsetWidth, height: element.offsetHeight }));
    const next = arrangeGraph(graph, sizes);
    change(next);
    const contentWidth = Math.max(900, ...next.nodes.map((node) => node.x + 280));
    const contentHeight = Math.max(400, ...next.nodes.map((node, index) => node.y + (sizes[index]?.height ?? 240) + 40));
    setZoom(Math.max(0.08, Math.min(1, ((area?.clientWidth ?? 1000) - 48) / contentWidth, ((area?.clientHeight ?? 600) - 48) / contentHeight)));
    setPan({ x: 24, y: 24 });
    setFrom(null);
    setError("");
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
    if (source === 'balance') {
      change({ ...graph, nodes: graph.nodes.map((node) => node.id === target ? { ...node, mode: 'balanced' } : node) });
      setFrom(null); setError(''); setNotice('已将节点接入负载均衡，校验并发布后生效。'); return;
    }
    const edge = { source, target, kind };
    const problem = connectionError(graph, edge);
    if (problem) {
      setError(problem);
      return;
    }
    change({ ...graph, nodes: graph.nodes.map((node) => node.id === target && node.mode === 'detached' ? { ...node, mode: 'backup' } : node), edges: [...graph.edges, edge] });
    setFrom(null);
    setError("");
    setNotice('连接已加入草稿，校验并发布后生效。');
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
    if (event.target === event.currentTarget && directions[event.key]) {
      event.preventDefault();
      const delta = directions[event.key];
      setPan((value) => ({ x: value.x - delta.x, y: value.y - delta.y }));
      return;
    }
    if (event.key !== "Escape") return;
    cancel();
    setError("");
  };
  const nodeStyle = "absolute rounded-xl border focus-visible:outline-2 focus-visible:outline-ring";
  const handleStyle =
    "absolute top-14 z-raised flex size-7 -translate-y-1/2 items-center justify-center rounded-full border-2 border-primary bg-background text-primary focus-visible:outline-2 focus-visible:outline-ring disabled:cursor-not-allowed disabled:opacity-40";
  return (
    <div className="min-w-0 space-y-3">
      <div className="flex flex-wrap items-center gap-2" aria-label="画布视图操作">
        <Dialog open={adding} onOpenChange={setAdding}>
          <DialogTrigger render={<Button variant="outline" size="sm" disabled={!editable || !models.length} />}><Plus className="size-4" />自定义添加节点</DialogTrigger>
          <DialogContent>
            <DialogHeader><DialogTitle>添加模型节点</DialogTitle><DialogDescription>同一模型可添加多个节点，各节点参数和连线独立。</DialogDescription></DialogHeader>
            <label className="grid gap-2 text-sm">选择节点模型<select aria-label="新增节点模型" className="monitor-select" value={newModel || models[0] || ''} onChange={(event) => setNewModel(event.target.value)}>{models.map((model) => <option key={model}>{model}</option>)}</select></label>
            <Button disabled={!models.length} onClick={addNode}>添加节点</Button>
          </DialogContent>
        </Dialog>
        <label className="flex items-center gap-2 text-sm">连接类型<select aria-label="画布连接类型" className="monitor-select" value={kind} disabled={!editable || !onKindChange} onChange={(event) => onKindChange?.(event.target.value as GraphEdge['kind'])}><option value="fallback">调用失败后切换</option><option value="context">上下文超限后切换</option></select></label>
        <span className="flex-1" />
        <Button size="sm" variant="outline" disabled={!editable} onClick={arrange}>整理节点</Button>
        <Button
          size="icon-sm"
          variant="outline"
          aria-label="缩小画布"
          onClick={() => setZoom(Math.max(0.08, zoom - 0.1))}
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
      <p className="text-xs text-muted-foreground">
        {runtimeStatus}{published && " · 动效表示线路已生效"}
      </p>
      {notice && <p role="status" className="text-sm text-emerald-700">{notice}</p>}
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
        className="route-canvas relative h-[min(74vh,900px)] min-h-[600px] touch-none resize-y overflow-hidden rounded-xl border cursor-grab active:cursor-grabbing"
        data-route-motion={inView ? "running" : "paused"}
        onPointerDown={beginPan}
        onPointerMove={pointerMove}
        onPointerUp={finish}
        onPointerCancel={cancel}
        onKeyDown={canvasKeyboard}
      >
        <div className="absolute inset-0 overflow-clip">
        {from && (
          <div
            role="status"
            className="absolute right-3 top-3 z-floating flex items-center gap-3 rounded-lg bg-blue-50 px-3 py-2 text-sm text-blue-800 dark:bg-blue-950 dark:text-blue-200"
          >
            {from === 'balance' ? '选择要接入均衡的节点，点击“接入此处”' : `已选择 ${graph.nodes.find((node) => node.id === from)?.model ?? ''}，请点击目标节点“接入此处”`}
            <Button variant="ghost" size="sm" onClick={cancel}>
              取消连接
            </Button>
          </div>
        )}
        <div
          className="absolute origin-top-left"
          data-route-scene
          style={{ width: Math.max(width + 300, 3400), height: Math.max(height + 300, 3400), transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})` }}
        >
          <svg className="pointer-events-none absolute inset-0" width={Math.max(width + 300, 3400)} height={Math.max(height + 300, 3400)} aria-hidden="true">
            <defs>
              <marker id={arrow} markerWidth="8" markerHeight="8" refX="7" refY="4" orient="auto">
                <path d="M0,0 L8,4 L0,8" fill="context-stroke" />
              </marker>
            </defs>
            <RouteWire
              d={curve(
                { x: layout.entry.x + 150, y: layout.entry.y + anchorCenters.entry },
                { x: layout.balance.x, y: layout.balance.y + anchorCenters.balance },
              )}
              arrow={arrow}
              active={published}
            />
            {graph.nodes.filter(joinsBalance).map((node) => (
              <RouteWire
                key={node.id}
                d={curve({ x: layout.balance.x + 175, y: layout.balance.y + anchorCenters.balance }, { x: node.x, y: node.y + 56 })}
                arrow={arrow}
                active={published && !failedModels.has(node.model)}
              />
            ))}
            {graph.edges.map((edge, index) => {
              const source = graph.nodes.find((node) => node.id === edge.source),
                target = graph.nodes.find((node) => node.id === edge.target);
              if (!source || !target) return null;
              return (
                <g key={`${edge.source}-${edge.target}-${edge.kind}`}>
                  <RouteWire
                    d={curve({ x: source.x + 240, y: source.y + 56 }, { x: target.x, y: target.y + 56 })}
                    arrow={arrow}
                    active={liveNodes.has(source.id) && !failedModels.has(target.model)}
                  />
                  <text x={source.x + 245} y={source.y + 44} fill="var(--foreground)" fontSize={11}>
                    {edge.kind === "fallback" ? "备用 " : "超限备用 "}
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
            className={`absolute select-none rounded-xl border p-4 focus-visible:outline-2 focus-visible:outline-ring ${published ? publishedStyle : "border-blue-700 bg-blue-700 text-white"}`}
            aria-label="请求入口节点"
            tabIndex={editable ? 0 : -1}
            style={{ left: layout.entry.x, top: layout.entry.y, width: 150, height: anchorCenters.entry * 2 }}
            onPointerDown={(event) => beginNode(event, "entry", layout.entry, true)}
            onKeyDown={(event) => moveKeyboard(event, "entry", layout.entry, true)}
          >
            <p className="font-semibold">请求入口</p>
            <p className="mt-1 text-xs opacity-90">接收线路调用</p>
            <Button size="icon-sm" variant="ghost" className="absolute right-1 top-1" aria-label="配置请求入口"
              disabled={!settings} onPointerDown={(event) => event.stopPropagation()} onClick={() => setConfiguring("entry")}><Ellipsis /></Button>

          </div>
          <div
            data-route-node
            className={`absolute select-none rounded-xl border p-4 focus-visible:outline-2 focus-visible:outline-ring ${published ? publishedStyle : "border-blue-200 bg-blue-50 text-blue-950 dark:border-blue-700 dark:bg-blue-950 dark:text-blue-100"}`}
            aria-label="负载均衡节点"
            tabIndex={editable ? 0 : -1}
            style={{ left: layout.balance.x, top: layout.balance.y, width: 175, height: anchorCenters.balance * 2 }}
            onPointerDown={(event) => beginNode(event, "balance", layout.balance, true)}
            onKeyDown={(event) => moveKeyboard(event, "balance", layout.balance, true)}
          >
            <p className="flex items-center gap-2 font-semibold">
              <ArrowRight className="size-4" />
              负载均衡
            </p>
            <Button size="icon-sm" variant="ghost" className="absolute right-1 top-1" aria-label="配置负载均衡"
              disabled={!onBalanceChange} onPointerDown={(event) => event.stopPropagation()} onClick={() => setConfiguring("balance")}><Ellipsis /></Button>
            <p className="mt-2 text-sm">{strategy === "priority" ? "固定优先级" : strategies[strategy] ?? "当前策略"}</p>
            <Button size="sm" variant="outline" className="mt-3 w-full" disabled={!editable} onPointerDown={(event) => event.stopPropagation()} onClick={selectBalance}>连接模型</Button>
          </div>
          {graph.nodes.map((node) => {
            const rows = rowsByModel.get(node.model) ?? [],
              healthy = rows.filter((row) => row.health === "healthy").length;
            const failed = rows.filter(unavailable).length;
            const isLive = liveNodes.has(node.id);
            const state = failedModels.has(node.model) ? "不可用" : failed ? "部分副本不可用" : healthy ? "健康" : "尚未探测";
            const completed = rows.reduce((sum, row) => sum + (row.local_activity?.completed ?? 0), 0),
              share = rows.reduce((sum, row) => sum + (row.traffic_share ?? 0), 0);
            return (
              <div
                key={node.id}
                data-route-node
                className={`${nodeStyle} ${isLive && failed ? failedStyle : isLive && healthy ? publishedStyle : "border-border bg-slate-50 dark:bg-slate-900"} ${from === node.id ? "ring-2 ring-blue-500" : ""}`}
                style={{ left: node.x, top: node.y, width: 240, minHeight: modelCardHeight }}
                tabIndex={editable ? 0 : -1}
                aria-label={`模型节点 ${node.model}`}
                data-route-model={node.id}
                onPointerDown={(event) => {
                  if (!(event.target as Element).closest("button,input,select,label")) beginNode(event, node.id, node);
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
                  className={`flex select-none items-center justify-between gap-2 rounded-t-xl bg-black/5 px-3 dark:bg-white/5 py-2 ${editable ? "cursor-grab active:cursor-grabbing" : ""}`}
                  aria-label={`拖动模型 ${node.model}`}
                  onPointerDown={(event) => beginNode(event, node.id, node)}
                >
                  <span className="mr-auto flex items-center gap-2 text-xs font-medium">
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
                  {nodeParameters && <Button size="icon-sm" variant="ghost" aria-label={`配置节点 ${node.model}`}
                    onPointerDown={(event) => event.stopPropagation()} onClick={() => setConfiguring(node.id)}><Ellipsis /></Button>}
                </div>
                <div className="space-y-2 p-3">
                  <p className="truncate text-sm font-semibold" title={node.model}>{node.model}</p>
                  <p className="text-xs text-muted-foreground">
                    {{ detached: '未接入执行链', backup: '备用节点', balanced: '已连接负载均衡' }[node.mode ?? 'balanced']} · {node.id.slice(-8)}
                  </p>
                  {(!node.mode || node.mode === 'balanced') && <Button size="sm" variant="ghost" disabled={!editable} onClick={() => {
                    change({ ...graph, nodes: graph.nodes.map((item) => item.id === node.id ? { ...item, mode: 'detached' } : item), edges: graph.edges.filter((edge) => edge.source !== node.id && edge.target !== node.id) });
                    setNotice('已断开均衡连接，节点保留在画布中。');
                  }}>断开均衡连接</Button>}
                  <p className="text-xs text-muted-foreground">
                    {rows.length} 个副本 · {healthy} 个已确认健康
                    {isLive && <span className="font-medium text-foreground"> · {state}</span>}
                  </p>
                  <p className="text-xs text-muted-foreground">
                    {rows.some((row) => row.traffic_share != null)
                      ? `观测流量占比 ${formatNumber(share)}%`
                      : rows.some((row) => row.local_activity)
                        ? `已记录完成调用 ${completed} 次`
                        : "暂无调用统计"}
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
      <Dialog open={configuring !== null} onOpenChange={(open) => { if (!open) setConfiguring(null); }}>
        {configuring && <DialogContent>
          <DialogHeader>
            <DialogTitle>{configuring === "entry" ? "请求入口参数" : configuring === "balance" ? "负载均衡参数" : `${configNode?.model} · 节点参数`}</DialogTitle>
            <DialogDescription>{configuring === "entry" && !onSettingsChange ? "当前线路沿用全局入口参数，可在全局模型路由或各模型节点配置。" : "保存至当前线路草稿，校验并发布后生效。"}</DialogDescription>
          </DialogHeader>
          <form className="space-y-4" onSubmit={saveNodeConfiguration}>
            {configuring === "balance" ? <>
              <label className="grid gap-2 text-sm">负载均衡策略
                <select name="strategy" className="monitor-select" defaultValue={strategy} disabled={!editable}>
                  {["smart-load-balance", "simple-shuffle", "least-busy", "latency-based-routing", "usage-based-routing-v2", ...(onSettingsChange ? [] : ["priority"])].map((value) => <option key={value} value={value}>{value === "priority" ? "固定优先级" : strategies[value]}</option>)}
                </select>
              </label>
              <p className="text-xs text-muted-foreground">智能负载均衡优先选择运行与排队压力最低的副本。缺少完整采样时，按最少在途请求选择。</p>
              <div className="space-y-2 border-t pt-3">
                <label className="flex items-center justify-between gap-3 text-sm">
                  <span>会话亲和</span>
                  <Switch name="session_affinity" defaultChecked={sessionAffinity} disabled={!editable} />
                </label>
                <p className="text-xs text-muted-foreground">开启后，同一密钥与线路下，相同 X-Session-ID 优先复用可用副本。关闭或未提供 ID 时按所选均衡策略执行。</p>
              </div>
            </> : <>
              {configNode && <div className="grid grid-cols-2 gap-3">
                <label className="grid gap-2 text-sm">节点模型
                  <select name="model" className="monitor-select" defaultValue={configNode.model} disabled={!editable}>
                    {[...new Set([configNode.model, ...models])].map((model) => <option key={model}>{model}</option>)}
                  </select>
                </label>
                <label className="grid gap-2 text-sm">节点模式
                  <select name="mode" className="monitor-select" defaultValue={configNode.mode ?? "balanced"} disabled={!editable}>
                    <option value="balanced">参与负载均衡</option><option value="backup">仅作为备用</option><option value="detached">未接入</option>
                  </select>
                </label>
              </div>}
              <div className="grid grid-cols-2 gap-3">
                {policyNumbers.map((field) => <label key={field.key} className="grid gap-2 text-sm">{field.label}
                  <input name={field.key} type="number" className="monitor-select" min={field.min} max={field.max}
                    defaultValue={configNode ? configNode[field.key] ?? "" : settings?.[field.key]} required={!configNode}
                    placeholder="沿用入口默认值" disabled={!editable || (!configNode && !onSettingsChange)} />
                </label>)}
                <label className="grid gap-2 text-sm">请求超时（秒）
                  <input name="timeout" type="number" className="monitor-select" min={1} max={3600} required={!configNode}
                    defaultValue={configNode ? configNode.timeout_seconds ?? "" : settings?.timeout} placeholder="沿用模型配置"
                    disabled={!editable || (!configNode && !onSettingsChange)} />
                </label>
                {configNode && <label className="grid gap-2 text-sm">副本最大并发请求数
                  <input name="parallel" type="number" className="monitor-select" min={1} max={10000} defaultValue={configNode.max_parallel_requests ?? ""} placeholder="沿用模型配置" disabled={!editable} />
                </label>}
                {configNode && strategy === "priority" && <label className="grid gap-2 text-sm">节点优先级
                  <input name="priority" type="number" className="monitor-select" min={1} max={1000} defaultValue={configNode.priority ?? 1} required disabled={!editable} />
                </label>}
              </div>
              {!configNode && <label className="flex items-center gap-2 text-sm"><input type="checkbox" name="weighted" defaultChecked={settings?.enable_weighted_failover} disabled={!editable || !onSettingsChange} />按权重处理故障切换</label>}
            </>}
            <div className="flex justify-end gap-2">
              <Button type="button" variant="outline" onClick={() => setConfiguring(null)}>关闭</Button>
              {(configuring !== "entry" || onSettingsChange) && <Button type="submit" disabled={!editable}>保存节点配置</Button>}
            </div>
          </form>
        </DialogContent>}
      </Dialog>
    </div>
  );
}
