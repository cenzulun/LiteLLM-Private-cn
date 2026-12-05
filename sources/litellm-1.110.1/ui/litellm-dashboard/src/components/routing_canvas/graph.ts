export type GraphNode = {
  id: string;
  model: string;
  x: number;
  y: number;
  priority?: number;
  mode?: "balanced" | "backup" | "detached";
  num_retries?: number | null;
  allowed_fails?: number | null;
  cooldown_time?: number | null;
  retry_after?: number | null;
  timeout_seconds?: number | null;
  max_parallel_requests?: number | null;
};
export type GraphEdge = { source: string; target: string; kind: "fallback" | "context" };
export type Position = { x: number; y: number };
export const defaultLayout = { entry: { x: 25, y: 65 }, balance: { x: 230, y: 60 } };
export type Graph = { nodes: GraphNode[]; edges: GraphEdge[]; layout?: typeof defaultLayout | null };
export const anchorCenters = { entry: 40, balance: 64 };
export const modelCardHeight = 240;
export const joinsBalance = (node: GraphNode) => !node.mode || node.mode === "balanced";

export function displayLayout(graph: Graph, heights?: ReadonlyMap<string, number>): typeof defaultLayout {
  const layout = graph.layout ?? defaultLayout;
  const connected = graph.nodes.filter(joinsBalance);
  if (connected.length < 2) return layout;

  const top = Math.min(...connected.map((node) => node.y));
  const bottom = Math.max(...connected.map((node) => node.y + (heights?.get(node.id) ?? modelCardHeight)));
  const center = (top + bottom) / 2;
  return {
    entry: { ...layout.entry, y: center - anchorCenters.entry },
    balance: { ...layout.balance, y: center - anchorCenters.balance },
  };
}

export function reachableModels(graph: Graph): Set<string> {
  const reachable = new Set<string>();
  const targets = new Map<string, string[]>();
  for (const { source, target } of graph.edges) {
    const downstream = targets.get(source) ?? [];
    downstream.push(target);
    targets.set(source, downstream);
  }
  const connected = graph.nodes.filter(joinsBalance).map((node) => node.id);
  for (const id of connected) {
    if (reachable.has(id)) continue;
    reachable.add(id);
    connected.push(...(targets.get(id) ?? []));
  }
  return reachable;
}
export function arrangeGraph(graph: Graph, sizes: { width: number; height: number }[] = []): Graph {
  const column = Math.max(320, ...sizes.map((size) => size.width + 80));
  const levels = new Map(graph.nodes.map((node) => [node.id, 0]));
  for (let count = 0; count < graph.nodes.length; count++) {
    let changed = false;
    for (const edge of graph.edges) {
      const next = (levels.get(edge.source) ?? 0) + 1;
      if (next > (levels.get(edge.target) ?? 0)) { levels.set(edge.target, next); changed = true; }
    }
    if (!changed) break;
  }
  const offsets = new Map<number, number>();
  return { ...graph, layout: defaultLayout, nodes: graph.nodes.map((node, index) => {
    const level = levels.get(node.id) ?? 0, y = offsets.get(level) ?? 40;
    offsets.set(level, y + Math.max(modelCardHeight, sizes[index]?.height ?? modelCardHeight) + 72);
    return { ...node, x: 500 + level * column, y };
  }) };
}
export const defaultGlobalRouteName = "global-model-route";
export const validRouteName = (name: string) => /^[A-Za-z0-9_.-]{1,64}$/.test(name) &&
  name !== "." && name !== ".." && !name.startsWith("canvas-");

export type RouteSettings = {
  global_route_name?: string;
  routing_strategy: string;
  session_affinity?: boolean;
  routing_strategy_args: Record<string, number>;
  num_retries: number;
  timeout: number;
  allowed_fails: number;
  cooldown_time: number;
  retry_after: number;
  enable_weighted_failover: boolean;
  enable_tag_filtering: boolean;
  fallbacks: Record<string, string[]>[];
  context_window_fallbacks: Record<string, string[]>[];
};
export type Configuration = {
  revision: number;
  applied_revision: number;
  settings: RouteSettings;
  canvas: Graph | null;
  lines: RoutingLine[];
  global_route_id?: string | null;
  sync_error: string | null;
  previous_available: boolean;
  line_rollback_ids?: string[];
};
export type RoutingLine = {
  id: string;
  name: string;
  routing_strategy: string;
  session_affinity?: boolean;
  canvas: Graph;
};
export const defaults: RouteSettings = {
  routing_strategy: "latency-based-routing",
  routing_strategy_args: {},
  num_retries: 1,
  timeout: 180,
  allowed_fails: 3,
  cooldown_time: 30,
  retry_after: 0,
  enable_weighted_failover: true,
  enable_tag_filtering: false,
  fallbacks: [],
  context_window_fallbacks: [],
};
export function nextNodePosition(graph: Graph) {
  for (let index = 0; index <= graph.nodes.length; index++) {
    const x = 500;
    const y = 40 + index * 320;
    if (!graph.nodes.some((node) => Math.abs(node.x - x) < 280 && Math.abs(node.y - y) < 220)) return { x, y };
  }
  return { x: 500, y: Math.max(40, ...graph.nodes.map((node) => node.y)) + 320 };
}
export function visibleNodePosition(graph: Graph, center: Position): Position {
  const anchors = Object.values(displayLayout(graph));
  for (let index = 0; index < 200; index++) {
    const x = Math.max(0, center.x + ((index % 3) - 1) * 320);
    const y = Math.max(0, center.y + Math.floor(index / 3) * 400);
    const coversAnchor = anchors.some((anchor) => x < anchor.x + 205 + 24 && x + 240 + 24 > anchor.x && y < anchor.y + 220 + 24 && y + 380 + 24 > anchor.y);
    if (!coversAnchor && !graph.nodes.some((node) => Math.abs(node.x - x) < 280 && Math.abs(node.y - y) < 380)) return { x, y };
  }
  return nextNodePosition(graph);
}
export function graphFromSettings(settings: RouteSettings, models: string[]): Graph {
  const names = [
    ...new Set([
      ...models,
      ...settings.fallbacks.flatMap((row) => Object.entries(row).flatMap(([name, targets]) => [name, ...targets])),
      ...settings.context_window_fallbacks.flatMap((row) =>
        Object.entries(row).flatMap(([name, targets]) => [name, ...targets]),
      ),
    ]),
  ];
  const nodes = names.map((model, index) => ({
    id: `model-${index}`,
    model,
    x: 440 + (index % 3) * 320,
    y: 40 + Math.floor(index / 3) * 320,
  }));
  const id = (name: string) => nodes.find((node) => node.model === name)!.id;
  const edges = (["fallback", "context"] as const).flatMap((kind) =>
    (kind === "fallback" ? settings.fallbacks : settings.context_window_fallbacks).flatMap((row) =>
      Object.entries(row).flatMap(([name, targets]) =>
        targets.map((target) => ({ source: id(name), target: id(target), kind })),
      ),
    ),
  );
  return arrangeGraph({ nodes, edges });
}
export function compileGraph(graph: Graph, settings: RouteSettings, lines: RoutingLine[] = []): RouteSettings {
  const mappings = (kind: GraphEdge["kind"]) => {
    const byModel = new Map<string, string[]>();
    for (const item of [graph, ...lines.map((line) => line.canvas)]) {
      const line = lines.find((candidate) => candidate.canvas === item);
      const runtimeName = (nodeId: string, model: string) => line ? `${line.id}__${nodeId}` : model;
      if (line && item.nodes.length > 0) {
        const entries = item.nodes.filter((node) => {
          const balanced = !node.mode || node.mode === 'balanced';
          const relevant = kind === 'fallback' || item.edges.some((edge) => edge.source === node.id && edge.kind === kind);
          return balanced && relevant;
        });
        if (line.routing_strategy === "priority") entries.sort((a, b) => (a.priority ?? 1) - (b.priority ?? 1));
        if (entries.length) byModel.set(line.id, [...new Set([...(byModel.get(line.id) ?? []), ...entries.map((node) => runtimeName(node.id, node.model))])]);
      }
      for (const node of item.nodes) {
        const targets = item.edges
          .filter((edge) => edge.kind === kind && edge.source === node.id)
          .map((edge) => {
            const target = item.nodes.find((candidate) => candidate.id === edge.target);
            return target && (line || target.model !== node.model) ? runtimeName(target.id, target.model) : "";
          }).filter(Boolean);
        const model = runtimeName(node.id, node.model);
        if (targets.length) byModel.set(model, [...new Set([...(byModel.get(model) ?? []), ...targets])]);
      }
    }
    return [...byModel].map(([model, targets]) => ({ [model]: targets }));
  };
  return { ...settings, fallbacks: mappings("fallback"), context_window_fallbacks: mappings("context") };
}
export function globalSettings(settings: RouteSettings, lines: RoutingLine[]): RouteSettings {
  const managed = new Set(lines.flatMap((line) => [line.id, ...line.canvas.nodes.map((node) => `${line.id}__${node.id}`)]));
  const filter = (rows: Record<string, string[]>[]) => rows.flatMap((row) => Object.entries(row).flatMap(([model, targets]) => {
    const visible = targets.filter((target) => !managed.has(target));
    return managed.has(model) || !visible.length ? [] : [{ [model]: visible }];
  }));
  return { ...settings, fallbacks: filter(settings.fallbacks), context_window_fallbacks: filter(settings.context_window_fallbacks) };
}
export function connectionError(graph: Graph, edge: GraphEdge): string | null {
  if (![edge.source, edge.target].every((id) => graph.nodes.some((node) => node.id === id)))
    return "请选择有效的模型节点。";
  if (edge.source === edge.target) return "不能连接模型自身。";
  if (graph.edges.some((item) => item.source === edge.source && item.target === edge.target && item.kind === edge.kind))
    return "这条连接已存在。";
  const reaches = (id: string, target: string, visited: Set<string>): boolean =>
    id === target ||
    (!visited.has(id) &&
      graph.edges
        .filter((item) => item.source === id)
        .some((item) => reaches(item.target, target, new Set([...visited, id]))));
  return reaches(edge.target, edge.source, new Set()) ? "连接会形成循环，请调整备用方向。" : null;
}
