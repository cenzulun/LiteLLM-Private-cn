import type { Metric, Status } from "./types";

export type ScopeMode = "models" | "instances" | "lines";
export type MonitorLine = { id: string; name: string; models: string[] };
export type Option = { id: string; label: string };
export type ScopeSelection = { mode: ScopeMode; values: string[] | null };

export const modes: Record<ScopeMode, string> = { models: "按模型", instances: "按实例", lines: "按路由线路" };

export function instanceLabel(source: Status, sources: Status[]) {
  return sources.some((other) => other.id !== source.id && other.name === source.name)
    ? `${source.name} · ${source.deployment_id.slice(-8) || source.id.slice(-8)}`
    : source.name;
}

const modelNames = (source: Status) => source.selection_models ?? [...new Set([
  ...(source.registered_model ? [source.registered_model] : []),
  ...source.model_names,
  ...(source.model_names.length || source.registered_model ? [] : [source.name]),
])];

export function scopeOptions(sources: Status[], lines: MonitorLine[], mode: ScopeMode): Option[] {
  if (mode === "lines") return lines.map((line) => ({ id: line.id, label: line.name }));
  if (mode === "instances") return sources.map((source) => ({ id: source.id, label: instanceLabel(source, sources) }));
  return [...new Set(sources.flatMap(modelNames))].sort((a, b) => a.localeCompare(b, "zh-CN"))
    .map((model) => ({ id: model, label: model }));
}

export function sourcesForScope(sources: Status[], lines: MonitorLine[], selection: ScopeSelection) {
  const active = new Set(selection.values ?? scopeOptions(sources, lines, selection.mode).map((item) => item.id));
  if (selection.mode === "instances") return sources.filter((source) => active.has(source.id));
  const members = selection.mode === "models" ? active
    : new Set(lines.filter((line) => active.has(line.id)).flatMap((line) => line.models));
  return sources.filter((source) => {
    const names = selection.mode === "lines" && source.registered_model
      ? [source.registered_model] : modelNames(source);
    return names.some((model) => members.has(model));
  });
}

const sumMetrics = new Set([
  "engine_running", "engine_waiting", "engine_input", "engine_output", "engine_requests",
  "engine_input_total", "engine_output_total", "engine_requests_total", "engine_preemptions",
  "engine_preemptions_total", "process_memory", "process_virtual_memory", "process_open_fds",
]);
const averageMetrics = new Set(["engine_cache", "engine_ttft", "engine_queue_latency", "engine_e2e_latency"]);

export function summarizeSelection(metric: Metric, sources: Status[]) {
  const specimens = sources.map((source) => {
    const value = source.metrics.find((item) => item.key === metric.key)?.value;
    return { source, value: source.fresh && value != null && Number.isFinite(value) ? value : null };
  });
  const operation = sumMetrics.has(metric.key) ? "合计" : averageMetrics.has(metric.key) ? "实例均值" : null;
  const samples = new Map<string, number>();
  for (const { source, value } of specimens) {
    if (value != null) samples.set(source.sample_identity ?? source.id, value);
  }
  const sum = [...samples.values()].reduce((total, value) => total + value, 0);
  const aggregate = samples.size ? (operation === "实例均值" ? sum / samples.size : sum) : null;
  return { operation, specimens, count: specimens.filter((item) => item.value != null).length,
    value: operation || samples.size <= 1 ? aggregate : null };
}
