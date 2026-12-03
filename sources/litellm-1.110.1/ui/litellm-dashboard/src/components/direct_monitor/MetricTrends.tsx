"use client";

import { useLayoutEffect, useRef, useState, type RefObject } from "react";
import HistoryRangePicker, { defaultHistoryRange, type HistoryRange } from "./HistoryRangePicker";
import { useQueries } from "@tanstack/react-query";
import { CartesianGrid, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { getProxyBaseUrl } from "@/components/networking";
import { createApiClient } from "@/lib/http/client";
import { Button } from "@/components/ui/button";
import { defaultTrends } from "./metricPresentation";
import { MetricDetailList } from "./MetricDetailList";
import { instanceLabel } from "./monitorSelection";
import { format, type Metric, type Status } from "./types";

const client = createApiClient({ getBaseUrl: () => getProxyBaseUrl() ?? "" });
const palette = ["#2563eb", "#0f766e", "#7c3aed", "#b45309", "#be185d", "#0369a1", "#4d7c0f", "#c2410c", "#a21caf", "#047857", "#4338ca", "#9f1239", "#854d0e", "#0e7490"];
function seriesStyle(index: number) {
  const color = palette[index] ?? `hsl(${Math.round(index * 137.508) % 360} 65% 42%)`;
  return { color, dash: index < palette.length ? undefined : ["5 3", "2 3", "8 3 2 3"][Math.floor(index / palette.length - 1) % 3] };
}
type TrendSeries = { id: string; name: string; color: string; dash?: string; points: [number, number | null][] };
type TrendRow = Record<string, number | null> & { time: number };

function TrendTooltip({ chartRef, coordinate, values, comparisons, metric }: {
  chartRef: RefObject<HTMLDivElement | null>;
  coordinate: { x: number; y: number };
  values: TrendRow;
  comparisons: TrendSeries[];
  metric: Metric;
}) {
  const tipRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const place = () => {
      const tip = tipRef.current;
      const chart = chartRef.current;
      if (!tip || !chart) return;
      const margin = 8;
      const { clientWidth, clientHeight } = document.documentElement;
      const { width, height } = tip.getBoundingClientRect();
      const box = chart.getBoundingClientRect();
      const x = box.left + coordinate.x;
      const y = box.top + coordinate.y;
      const left = x + 12 + width <= clientWidth - margin ? x + 12 : x - 12 - width;
      tip.style.left = `${Math.max(margin, left)}px`;
      tip.style.top = `${Math.max(margin, Math.min(y + 12, clientHeight - margin - height))}px`;
      tip.style.visibility = y >= 0 && y <= clientHeight && x >= 0 && x <= clientWidth ? "visible" : "hidden";
    };
    place();
    const observer = new ResizeObserver(place);
    if (tipRef.current) observer.observe(tipRef.current);
    window.addEventListener("scroll", place, true);
    return () => {
      observer.disconnect();
      window.removeEventListener("scroll", place, true);
    };
  }, [chartRef, coordinate.x, coordinate.y]);

  return (
    <div ref={tipRef} role="tooltip" aria-label={`${metric.label}节点明细`}
      className="pointer-events-none invisible fixed z-popup rounded-md border bg-popover px-2.5 py-2 text-xs text-popover-foreground shadow-md">
      <p className="mb-1.5 font-medium tabular-nums">{new Date(values.time * 1000).toLocaleString("zh-CN")}</p>
      <MetricDetailList details={comparisons.map(({ id, color, name }) => ({ id, color, name, value: values[id] }))}
        unit={metric.unit} missing="暂无数据" />
    </div>
  );
}

function Trend({
  metric,
  pending,
  error,
  startAt,
  endAt,
  comparisons,
}: {
  metric: Metric;
  pending: boolean;
  error: boolean;
  startAt: number;
  endAt: number;
  comparisons: TrendSeries[];
}) {
  const chartRef = useRef<HTMLDivElement>(null);
  const buckets = new Map<number, TrendRow>();
  const duration = endAt - startAt;
  const resolution = Math.max(5, Math.ceil(duration / 600));
  const bucketTime = (time: number) => Math.max(startAt, Math.floor(time / resolution) * resolution);
  for (const source of comparisons) {
    for (const [at, value] of source.points) {
      const time = bucketTime(at);
      const row = buckets.get(time) ?? { time };
      row[source.id] = value;
      buckets.set(time, row);
    }
  }
  const chart = [...buckets.values()].sort((left, right) => left.time - right.time);
  const timeDomain = [startAt, endAt];
  const spansDates = new Date(startAt * 1000).toDateString() !== new Date(endAt * 1000).toDateString();
  return (
    <section className="min-w-0 space-y-3 border-t border-border/70 pt-4" aria-label={`${metric.label}趋势`}>
      <div className="flex items-baseline justify-between gap-3">
        <h4 className="text-sm font-medium">{metric.label}</h4>
        <span className="text-xs text-muted-foreground">{metric.unit}</span>
      </div>
      {(() => {
        if (error)
          return (
            <p role="alert" className="py-8 text-sm text-destructive">
              趋势读取失败，请刷新重试。
            </p>
          );
        if (pending)
          return (
            <p role="status" className="py-8 text-sm text-muted-foreground">
              正在读取趋势…
            </p>
          );
        if (!comparisons.some((source) => source.points.some(([, value]) => value != null)))
          return <p className="py-8 text-sm text-muted-foreground">当前时间范围暂无有效趋势数据。</p>;
        return (
          <div ref={chartRef} className="h-48 w-full" role="img" aria-label={`${metric.label}历史曲线`}>
            <ResponsiveContainer width="100%" height="100%">
              <LineChart data={chart} margin={{ right: 8 }}>
                <CartesianGrid vertical={false} stroke="var(--border)" />
                <XAxis
                  dataKey="time"
                  type="number"
                  domain={timeDomain}
                  allowDataOverflow
                  scale="time"
                  tickFormatter={(value) =>
                    new Date(Number(value) * 1000).toLocaleString(
                      "zh-CN",
                      spansDates
                        ? { month: "2-digit", day: "2-digit", hour: "2-digit" }
                        : { hour: "2-digit", minute: "2-digit" },
                    )
                  }
                  minTickGap={45}
                  tick={{ fontSize: 11 }}
                />
                <YAxis width={65} tickFormatter={(value) => format(Number(value))} tick={{ fontSize: 11 }} />
                <XAxis xAxisId="samples" dataKey="time" type="number" scale="time" domain={timeDomain} allowDataOverflow hide />
                <Line xAxisId="samples" dataKey="time" hide isAnimationActive={false} />
                <Tooltip
                  axisId="samples"
                  shared
                  includeHidden
                  isAnimationActive={false}
                  portal={typeof document !== "undefined" ? document.body : undefined}
                  cursor={{ stroke: "var(--muted-foreground)", strokeDasharray: "3 3" }}
                  content={({ active, label, coordinate }) => {
                    const values = label == null ? undefined : buckets.get(Number(label));
                    return active && values && coordinate
                      ? <TrendTooltip chartRef={chartRef} coordinate={coordinate} values={values} comparisons={comparisons} metric={metric} />
                      : null;
                  }}
                />
                {comparisons.map((source) => (
                  <Line
                    key={source.id}
                    data={source.points.map(([time, value]) => ({ time, [source.id]: value }))}
                    dataKey={source.id}
                    className="model-trend-series"
                    name={source.name}
                    stroke={source.color}
                    strokeDasharray={source.dash}
                    strokeWidth={2}
                    dot={source.points.filter(([, value]) => value != null).length === 1 ? { r: 3 } : false}
                    activeDot={{ r: 4 }}
                    isAnimationActive={false}
                    connectNulls={false}
                  />
                ))}
              </LineChart>
            </ResponsiveContainer>
          </div>
        );
      })()}
    </section>
  );
}
export default function MetricTrends({
  source,
  accessToken,
  metrics = source.metrics,
  sources = [source],
  navigation,
  historyRange,
  onHistoryRangeChange,
  customRange = true,
  colorOrder = sources.map((item) => item.id),
}: {
  source: Status;
  accessToken: string | null;
  metrics?: Metric[];
  sources?: Status[];
  navigation?: import("react").ReactNode;
  historyRange?: HistoryRange;
  onHistoryRangeChange?: (range: HistoryRange) => void;
  customRange?: boolean;
  colorOrder?: string[];
}) {
  const [custom, setChosen] = useState<string[] | null>(null);
  const chosen = custom ?? (metrics.some((metric) => defaultTrends.includes(metric.key))
    ? defaultTrends : metrics.slice(0, 6).map((metric) => metric.key));
  const [all, setAll] = useState(false);
  const [localRange, setLocalRange] = useState<HistoryRange>(defaultHistoryRange);
  const range = historyRange ?? localRange;
  const updateRange = (value: HistoryRange) => {
    if (historyRange === undefined) setLocalRange(value);
    onHistoryRangeChange?.(value);
  };
  const [search, setSearch] = useState("");
  const selected = metrics.filter((metric) => all || chosen.includes(metric.key));
  const toggleMetric = (key: string, checked: boolean) => {
    const current = all ? metrics.map((item) => item.key) : chosen;
    setAll(false);
    setChosen(checked ? [...current, key] : current.filter((item) => item !== key));
  };
  const keys = selected.map((metric) => metric.key).join(",");
  const [initialEnd] = useState(() => Math.floor(Date.now() / 1000));
  const histories = useQueries({
    queries: sources.map((item) => ({
      queryKey: ["direct-monitor-history-batch", accessToken, item.id, keys, range],
      enabled: Boolean(accessToken && keys),
      queryFn: () =>
        client.get<{ series: Record<string, [number, number | null][]> }>("/private/monitor/direct/histories", {
          accessToken,
          query: { source_id: item.id, keys, ...range },
        }),
      refetchInterval: 30000,
      retry: 1,
    })),
  });
  let first = Infinity;
  let last = -Infinity;
  for (const history of histories) {
    for (const rows of Object.values(history.data?.series ?? {})) {
      for (const [at, value] of rows) {
        if (value == null) continue;
        first = Math.min(first, at);
        last = Math.max(last, at);
      }
    }
  }
  const endAt = "end_at" in range
    ? range.end_at
    : Math.max(initialEnd, ...histories.map((history) => Math.floor(history.dataUpdatedAt / 1000)));
  const startAt = "start_at" in range ? range.start_at : endAt - range.minutes * 60;
  const ordered = [...new Set(colorOrder)].sort();
  const identities = sources.map((item) => ({
    ...seriesStyle(Math.max(0, ordered.indexOf(item.id))),
    name: instanceLabel(item, sources),
  }));
  return (
    <section className="monitor-surface space-y-4 p-5" aria-label="趋势指标">
      <div className="flex flex-wrap items-center justify-between gap-4">
        {!navigation && (
          <div>
            <h3 className="text-base font-semibold">趋势指标</h3>
          </div>
        )}
        {navigation}
        <HistoryRangePicker label="历史时间" range={range} onChange={updateRange} custom={customRange} />
      </div>
      {sources.length > 1 && (
        <div className="flex flex-wrap gap-4 text-xs" aria-label="模型曲线图例">
          {sources.map((item, index) => (
            <span key={item.id} className="flex items-center gap-2">
              <span className="size-2.5 rounded-full" style={{ background: identities[index].color }} />
              {identities[index].name}
            </span>
          ))}
        </div>
      )}
      <div className="flex flex-wrap items-center gap-3">
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={all}
            onChange={(event) => setAll(event.target.checked)}
            className="size-4 accent-primary"
          />
          全部指标
        </label>
        <Button
          size="sm"
          variant="outline"
          onClick={() => {
            setAll(false);
            setChosen(null);
          }}
        >
          常用指标
        </Button>
        <details className="relative">
          <summary className="cursor-pointer text-sm text-primary">自选指标（{selected.length}）</summary>
          <div className="mt-3 max-h-72 space-y-3 overflow-auto rounded-lg bg-muted p-4">
            <input
              className="monitor-select w-full"
              aria-label="搜索趋势指标"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder="搜索指标名称"
            />
            <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
              {metrics
                .filter((metric) => `${metric.label} ${metric.key}`.includes(search))
                .map((metric) => (
                  <label className="flex items-center gap-2 text-sm" key={metric.key}>
                    <input
                      type="checkbox"
                      checked={all || chosen.includes(metric.key)}
                      onChange={(event) => toggleMetric(metric.key, event.target.checked)}
                      className="size-4 accent-primary"
                    />
                    {metric.label}
                  </label>
                ))}
            </div>
            <Button
              size="sm"
              variant="ghost"
              onClick={() => {
                setAll(false);
                setChosen([]);
              }}
            >
              清空选择
            </Button>
          </div>
        </details>
      </div>
      {Number.isFinite(first) && Number.isFinite(last) && (
        <p className="text-xs text-muted-foreground" role="status">
          有效采样：{new Date(first * 1000).toLocaleString("zh-CN")} 至 {new Date(last * 1000).toLocaleString("zh-CN")}
          。{first > startAt + 300 && "所选范围尚未积累完整历史，空白时段表示没有保留样本。"}
        </p>
      )}
      {selected.length ? (
        <div className="grid gap-x-6 gap-y-4 lg:grid-cols-2 2xl:grid-cols-3">
          {selected.map((metric) => (
            <Trend
              key={metric.key}
              metric={metric}
              pending={histories.every((history) => history.isPending)}
              error={histories.every((history) => history.isError)}
              startAt={startAt}
              endAt={endAt}
              comparisons={sources.map((_, index) => ({
                id: `series_${index}`,
                ...identities[index],
                points: histories[index]?.data?.series?.[metric.key] ?? [],
              }))}
            />
          ))}
        </div>
      ) : (
        <p className="py-6 text-sm text-muted-foreground">请选择要展示的趋势指标。</p>
      )}
    </section>
  );
}
