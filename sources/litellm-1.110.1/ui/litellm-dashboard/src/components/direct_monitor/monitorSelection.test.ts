import { describe, expect, it } from "vitest";
import { scopeOptions, sourcesForScope, summarizeSelection } from "./monitorSelection";
import type { Metric, Status } from "./types";

const queue: Metric = { key: "engine_waiting", label: "排队请求数", unit: "次", value: null, scope: "", message: "" };
const latency: Metric = { ...queue, key: "engine_e2e_latency", unit: "秒" };
const source = (id: string, model: string, waiting: number, fresh = true): Status => ({
  id, name: model, kind: "engine", deployment_id: id, registered_model: model, state: "connected", fresh,
  sampled_at: 1, error: null, failures: 0, model_names: [model], window_seconds: 10, metric_count: 2, reset: false,
  metrics: [{ ...queue, value: waiting }, { ...latency, value: waiting / 2 }],
});

describe("多模型监控范围", () => {
  const sources = [source("qwen-a", "Qwen", 2), source("qwen-b", "Qwen", 3), source("glm-a", "GLM", 5)];
  const lines = [{ id: "a", name: "线路甲", models: ["Qwen"] }, { id: "b", name: "线路乙", models: ["Qwen", "GLM"] }];

  it("模型选择包含全部副本，多个线路共用的实例只计算一次", () => {
    expect(scopeOptions(sources, lines, "models").map(({ id }) => id)).toEqual(["GLM", "Qwen"]);
    const selected = sourcesForScope(sources, lines, { mode: "models", values: ["Qwen"] });
    expect(selected.map(({ id }) => id)).toEqual(["qwen-a", "qwen-b"]);
    const matched = sourcesForScope(sources, lines, { mode: "lines", values: ["a", "b"] });
    expect(summarizeSelection(queue, matched).value).toBe(10);
    expect(summarizeSelection(queue, matched).specimens.map(({ value }) => value)).toEqual([2, 3, 5]);
  });

  it("筛除过期数据并对同一采集口去重，时延取实例均值", () => {
    const stale = source("stale", "Qwen", 20, false);
    const set = [{ ...sources[0], sample_identity: "a" }, { ...sources[0], id: "duplicate", sample_identity: "a" }, sources[1], stale];
    expect(summarizeSelection(queue, set).value).toBe(5);
    expect(summarizeSelection(latency, set).value).toBe(1.25);
    expect(summarizeSelection(queue, set).specimens.find((item) => item.source.id === stale.id)?.value).toBeNull();
    expect(summarizeSelection(queue, [stale]).value).toBeNull();
  });
});
