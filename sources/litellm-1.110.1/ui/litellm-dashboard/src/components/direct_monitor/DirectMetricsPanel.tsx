"use client";
import { useState, type ReactNode } from "react";
import { parseAsStringLiteral, useQueryState } from "nuqs";
import { Button } from "@/components/ui/button";
import MonitorConfiguration from "@/components/MonitorConfiguration";
import { useQuery } from "@tanstack/react-query";
import { getProxyBaseUrl } from "@/components/networking";
import { createApiClient } from "@/lib/http/client";
import { Input } from "@/components/ui/input";
import { format, type Settings, type Snapshot, statusText, timeText } from "./types";
import SourceOverview from "./SourceOverview";
import MetricTrends from "./MetricTrends";
import { defaultHistoryRange, type HistoryRange } from "./HistoryRangePicker";
import RawMetrics from "./RawMetrics";
import CollectionHistory from "./CollectionHistory";
import NpuDevices from "./NpuDevices";
import { metricTone } from "./metricPresentation";
import MonitorScopePicker from "./MonitorScopePicker";
import { LineActivity, SelectedMetric } from "./MonitorScopeSummary";
import { instanceLabel, scopeOptions, sourcesForScope, type ScopeSelection } from "./monitorSelection";
import type { Configuration } from "@/components/routing_canvas/graph";
const client = createApiClient({ getBaseUrl: () => getProxyBaseUrl() ?? "" });
const favorites = new Set([
  "engine_running",
  "engine_waiting",
  "engine_input",
  "engine_output",
  "engine_cache",
  "engine_ttft",
  "engine_queue_latency",
  "engine_e2e_latency",
]);
const metricCards: Record<string, { label: string; unit: string }> = {
  engine_running: { label: "运行请求数", unit: "次" },
  engine_waiting: { label: "排队请求数", unit: "次" },
  engine_input: { label: "输入Token吞吐", unit: "Token/秒" },
  engine_output: { label: "输出Token吞吐", unit: "Token/秒" },
  engine_cache: { label: "键值缓存占用率", unit: "%" },
  engine_ttft: { label: "首Token时延", unit: "秒" },
  engine_queue_latency: { label: "排队时延", unit: "秒" },
  engine_e2e_latency: { label: "端到端时延", unit: "秒" },
};
export default function DirectMetricsPanel({
  accessToken,
  mode = "inference",
  userRole,
  hideTrends = false,
  onRefresh,
  refreshing = false,
  historyRange,
  onHistoryRangeChange,
  showRefresh = false,
  leading,
}: {
  accessToken: string | null;
  userRole?: string;
  hideTrends?: boolean;
  onRefresh?: () => void;
  refreshing?: boolean;
  historyRange?: HistoryRange;
  onHistoryRangeChange?: (range: HistoryRange) => void;
  showRefresh?: boolean;
  leading?: ReactNode;
  mode?: "inference" | "resources" | "overview";
}) {
  const [selected, setSelected] = useState("");
  const [search, setSearch] = useState("");
  const [selection, setSelection] = useState<ScopeSelection>({ mode: "models", values: null });
  const [localRange, setLocalRange] = useState<HistoryRange>(defaultHistoryRange);
  const range = historyRange ?? localRange;
  const setRange = onHistoryRangeChange ?? setLocalRange;
  const resources = mode === "resources";
  const compactOverview = mode === "overview" && hideTrends;
  const routing = useQuery({
    queryKey: ["online-routing-configuration", accessToken],
    enabled: Boolean(accessToken && !resources && selection.mode === "lines"),
    queryFn: () => client.get<Configuration>("/private/routing/configuration", { accessToken }),
    refetchInterval: 30000,
    retry: 1,
  });
  const [tab, setTab] = useQueryState(
    "monitor_view",
    parseAsStringLiteral(["trends", "instances", "metrics", "raw"] as const).withDefault(mode === "resources" ? "instances" : "trends"),
  );
  const snapshot = useQuery({
    queryKey: ["direct-monitor-snapshot", accessToken],
    enabled: Boolean(accessToken),
    queryFn: () => client.get<Snapshot>("/private/monitor/direct/snapshot", { accessToken }),
    refetchInterval: 10000,
    retry: 1,
  });
  const configuration = useQuery({
    queryKey: ["direct-monitor-configuration", accessToken],
    enabled: Boolean(accessToken),
    queryFn: () => client.get<Settings>("/private/monitor/direct/configuration", { accessToken }),
    refetchInterval: 30000,
    retry: 1,
  });
  const sources = snapshot.data?.sources.filter((source) =>
    resources === (source.kind === "npu" || source.kind === "gpu")
  ) ?? [];
  const published = routing.data;
  const publishedLines = published?.lines ?? [];
  const lines = [
    ...(published?.global_route_id && published.canvas ? [{
      id: published.global_route_id, name: "全局模型路由", canvas: published.canvas,
    }] : []),
    ...publishedLines,
  ].map((line) => ({
    id: line.id, name: line.name,
    models: [...new Set(line.canvas.nodes.filter((node) => node.mode !== "detached").map((node) => node.model))],
  }));
  const options = scopeOptions(sources, lines, selection.mode);
  const chosenLines = selection.mode === "lines" ? lines.filter((line) => selection.values?.includes(line.id) ?? true) : [];
  const visibleSources = resources ? sources : sourcesForScope(sources, lines, selection);
  const source = visibleSources.find((item) => item.id === selected) ?? visibleSources[0];
  const settings = configuration.data?.sources.find((item) => item.id === source?.id);
  const comparisonSources = resources ? (source ? [source] : []) : visibleSources;
  const deviceSources = selected ? comparisonSources : sources;
  const trendMetrics = [
    ...new Map(comparisonSources.flatMap((item) => item.metrics)
      .filter((metric) => resources ? /^(npu_|ascend_)/.test(metric.key) : !metric.key.startsWith("npu_"))
      .map((metric) => [metric.key, metric])).values(),
  ];
  const scoped = trendMetrics;
  const cards = [...favorites].map((key) => scoped.find((metric) => metric.key === key) ??
    { key, ...metricCards[key], value: null, scope: "", message: "" });
  const metrics = scoped.filter(
    (metric) => !search || `${metric.label} ${metric.key} ${metric.scope}`.toLowerCase().includes(search.toLowerCase()),
  );
  const alerts = snapshot.data?.alerts.filter((alert) => visibleSources.some((item) => item.id === alert.source_id)) ?? [];
  const tabbed = mode !== "overview";
  const navigation = (
    <div className="flex flex-wrap gap-1" role="tablist" aria-label={mode === "resources" ? "设备监控内容" : "推理监控内容"}>
      {(
        [
          ["trends", "趋势指标"],
          ["instances", mode === "resources" ? "设备明细" : "采集实例与模型"],
          ["metrics", "全部指标明细"],
          ["raw", "原始指标与标签"],
        ] as const
      ).map(([id, label]) => (
        <Button
          key={id}
          role="tab"
          aria-selected={tab === id}
          variant={tab === id ? "default" : "ghost"}
          size="sm"
          onClick={() => void setTab(id)}
        >
          {label}
        </Button>
      ))}
    </div>
  );
  return (
    <section className="space-y-4" aria-label="源采集监控面板">
      {(() => {
        const selector = resources ? (source && (
          <label className="ml-auto flex max-w-full items-center gap-2 text-sm">
            资源实例
            <select className="monitor-select max-w-80" value={selected} onChange={(event) => setSelected(event.target.value)}>
              <option value="">全部资源实例</option>
              {sources.map((item) => <option key={item.id} value={item.id}>{item.name} · {statusText[item.state] ?? "状态未知"}</option>)}
            </select>
          </label>
        )) : <div className="ml-auto flex shrink-0 justify-end">
          <MonitorScopePicker selection={selection} change={setSelection} options={options} lineError={routing.isError} />
        </div>;
        return userRole ? (
          <MonitorConfiguration
            accessToken={accessToken}
            userRole={userRole}
            title={mode === "resources" ? "引擎与昇腾资源" : "推理监控"}
            trailing={selector}
            sourceKind={mode === "resources" ? "npu" : "engine"}
            onRefresh={showRefresh ? () => { void snapshot.refetch(); onRefresh?.(); } : undefined}
            refreshing={snapshot.isFetching || refreshing}
          />
        ) : (
          <div className="flex flex-wrap items-center justify-between gap-3">
            {leading}
            <div className={compactOverview ? "w-full [&>div]:justify-start" : "ml-auto"}>{selector}</div>
          </div>
        );
      })()}
      {snapshot.isPending && <p role="status">正在读取采集状态…</p>}
      {snapshot.isError && (
        <p role="alert" className="text-destructive">
          采集状态读取失败，请刷新或检查管理员权限。
        </p>
      )}
      {!resources && chosenLines.length > 0 && <LineActivity accessToken={accessToken} lines={chosenLines} range={range} sources={sources} />}
      {!snapshot.isPending && !snapshot.isError && !source && (
        <div className="monitor-surface p-4 text-sm text-muted-foreground">
          {mode === "resources"
            ? "尚无设备采集源。可在源采集配置中添加昇腾或英伟达 GPU 的 SSH 节点，也可接入昇腾设备导出器。"
            : selection.mode === "lines" && routing.isPending ? "正在读取已发布线路…"
            : sources.length ? "当前筛选范围没有已关联的采集实例。" : "尚未配置推理引擎采集源。"}
        </div>
      )}
      {source && (
        <>

          {snapshot.data?.collector_error && (
            <p role="alert" className="text-destructive">
              {snapshot.data.collector_error}
            </p>
          )}
          {resources && !source.fresh && (
            <p role="alert" className="rounded-lg bg-amber-50 p-3 text-sm text-amber-800 dark:bg-amber-950 dark:text-amber-200">
              {source.error ?? "采样尚未就绪或已过期，下列历史数据不代表当前状态。"}
            </p>
          )}
          {resources && selected && <div className="monitor-surface flex flex-wrap items-center justify-between gap-4 px-5 py-3 text-sm">
            <span className={source.fresh ? "text-emerald-700 dark:text-emerald-400" : "text-muted-foreground"}>{statusText[source.state] ?? "状态未知"}</span>
            <span className="text-muted-foreground">最近采样 {timeText(source.sampled_at)}</span>
          </div>}
          {!resources && mode === "inference" && <>
            <p className="text-xs text-muted-foreground">
              当前范围 {visibleSources.length} 个实例 · {visibleSources.filter((item) => item.fresh).length} 个实例有新鲜数据。运行、排队和吞吐为合计，缓存占用率及平均时延为实例均值。
            </p>
            {!!visibleSources.filter((item) => item.fresh).length || !visibleSources.some((item) => item.error) ? null :
              <p role="status" className="rounded-md bg-amber-50 p-3 text-sm text-amber-900 dark:bg-amber-950 dark:text-amber-200">
                所选实例暂无新鲜数据，可在“采集实例与模型”查看采集状态。
              </p>}
            <dl className="monitor-surface grid grid-cols-2 gap-y-4 px-4 py-4 lg:grid-cols-4">
              {cards.map((metric) => (
                <div className="min-w-0 px-2" key={metric.key}>
                  <dt className="text-xs text-muted-foreground">{metric.label}</dt>
                  <dd className="mt-2"><SelectedMetric metric={metric} sources={visibleSources} settings={configuration.data} /></dd>
                </div>
              ))}
            </dl>
          </>}
          {!hideTrends && (!tabbed || tab === "trends") && (
            <MetricTrends
              source={source}
              metrics={trendMetrics}
              sources={comparisonSources}
              navigation={tabbed ? navigation : undefined}
              accessToken={accessToken}
              historyRange={range}
              onHistoryRangeChange={setRange}
              customRange={!resources}
              colorOrder={sources.map((item) => item.id)}
            />
          )}
          {tabbed && tab !== "trends" && navigation}
          {resources && tab === "instances" && deviceSources.map((node) => <NpuDevices key={node.id}
            source={node} settings={configuration.data?.sources.find((item) => item.id === node.id)} accessToken={accessToken} />)}
          {mode !== "resources" && (!tabbed || tab === "instances") && (
            <SourceOverview sources={visibleSources} select={(id) => {
              setSelection({ mode: "instances", values: [id] });
              if (tabbed) void setTab("trends");
            }} />
          )}
          {mode !== "overview" && (
            <>
              {(!tabbed || tab === "metrics") && (
                <details open={tabbed} className="monitor-surface p-5">
                  <summary className="cursor-pointer font-medium">全部指标明细（{scoped.length}）</summary>
                  <div className="mt-4 space-y-4">
                    <label className="grid max-w-md gap-2 text-sm">
                      筛选汇总指标
                      <Input
                        value={search}
                        onChange={(event) => setSearch(event.target.value)}
                        placeholder="搜索中文名称或指标标识"
                      />
                    </label>
                    <div className="max-h-96 overflow-auto">
                      <table className="w-full text-left text-sm">
                        <thead className="sticky top-0 bg-muted">
                          <tr>
                            {["指标", "数值", "单位", "统计范围与状态"].map((label) => (
                              <th key={label} className="p-3 font-medium">
                                {label}
                              </th>
                            ))}
                          </tr>
                        </thead>
                        <tbody>
                          {metrics.map((metric) => (
                            <tr className="border-t" key={metric.key}>
                              <td className="p-3">{metric.label}</td>
                              <td className="p-3 tabular-nums">
                                {resources ? <span className={metricTone(metric, source, settings)}>{format(metric.value)}</span> :
                                  <SelectedMetric metric={metric} sources={visibleSources} settings={configuration.data} compact />}
                              </td>
                              <td className="p-3">{metric.unit}</td>
                              <td className="p-3 text-muted-foreground">
                                {metric.scope}
                                {metric.message ? ` · ${metric.message}` : ""}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                </details>
              )}
              {(!tabbed || tab === "raw") && (
                <div className="monitor-surface p-5">
                  {!resources && visibleSources.length > 1 && <label className="mb-4 flex items-center gap-2 text-sm">查看实例
                    <select className="monitor-select" value={source.id} onChange={(event) => setSelected(event.target.value)}>
                      {visibleSources.map((item) => <option value={item.id} key={item.id}>{instanceLabel(item, visibleSources)}</option>)}
                    </select>
                  </label>}
                  <RawMetrics key={source.id} source={source} accessToken={accessToken} expanded={tabbed} />
                </div>
              )}
            </>
          )}
          {!resources && !compactOverview && (
            <CollectionHistory accessToken={accessToken} range={range} onRangeChange={setRange}
              sources={visibleSources.map((item) => item.id)} />
          )}
          {alerts.length > 0 && (
            <section
              className="rounded-xl border border-amber-200 bg-amber-50 p-5 dark:border-amber-800 dark:bg-amber-950"
              aria-label="源采集告警"
            >
              <h3 className="font-medium">源采集活动告警</h3>
              {alerts.map((alert, index) => (
                <p className="mt-2 text-sm" key={index}>
                  {alert.name} · {alert.summary.replaceAll("令牌", "Token")}：{alert.description.replaceAll("令牌", "Token")}
                </p>
              ))}
            </section>
          )}
        </>
      )}
    </section>
  );
}
