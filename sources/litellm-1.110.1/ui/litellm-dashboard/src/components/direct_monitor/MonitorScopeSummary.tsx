import { useQuery } from "@tanstack/react-query";
import { getProxyBaseUrl } from "@/components/networking";
import { createApiClient } from "@/lib/http/client";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { metricTone } from "./metricPresentation";
import { MetricDetailList } from "./MetricDetailList";
import { instanceLabel, summarizeSelection, type MonitorLine } from "./monitorSelection";
import type { HistoryRange } from "./HistoryRangePicker";
import { format, timeText, type Metric, type Settings, type Status } from "./types";

const client = createApiClient({ getBaseUrl: () => getProxyBaseUrl() ?? "" });

export function SelectedMetric({ metric, sources, settings, compact = false }: {
  metric: Metric;
  sources: Status[];
  settings?: Settings;
  compact?: boolean;
}) {
  const result = summarizeSelection(metric, sources);
  const tones = result.specimens.map(({ source, value }) =>
    metricTone({ ...metric, value }, source, settings?.sources.find((item) => item.id === source.id)),
  );
  const tone = result.value == null ? "text-muted-foreground"
    : tones.find((item) => item.startsWith("text-amber")) ?? tones.find((item) => item.startsWith("text-emerald")) ?? "";
  return <TooltipProvider><Tooltip>
    <TooltipTrigger render={<button type="button" aria-label={`查看${metric.label}实例明细`} />}
      className={`inline-flex max-w-full flex-wrap items-baseline gap-x-1 border-b border-dotted border-current text-left tabular-nums ${tone} ${compact ? "" : "text-2xl font-semibold"}`}>
      {format(result.value)}
      {!compact && result.value != null && <span className="text-xs font-normal text-muted-foreground">{metric.unit}</span>}
    </TooltipTrigger>
    <TooltipContent className="block max-w-none normal-case">
      <p className="mb-2 font-medium">{metric.label} · {result.operation ?? "实例明细"}</p>
      <MetricDetailList details={result.specimens.map(({ source, value }) => ({
        id: source.id, name: instanceLabel(source, sources), value,
      }))} unit={metric.unit} missing="暂无新鲜数据" />
    </TooltipContent>
  </Tooltip></TooltipProvider>;
}

type Activity = {
  line: string;
  model: string;
  deployment: string;
  attempts: number;
  successes: number;
  failures: number;
  fallbacks: number;
  average_duration: number | null;
};

export function LineActivity({ lines, accessToken, range, sources }: {
  lines: MonitorLine[];
  accessToken: string | null;
  range: HistoryRange;
  sources: Status[];
}) {
  const identifiers = lines.map((line) => line.id).join(",");
  const history = useQuery({
    queryKey: ["monitor-line-activity", accessToken, identifiers, range],
    enabled: Boolean(accessToken && identifiers),
    queryFn: () => client.get<{ rows: Activity[] }>("/private/routing-monitor/line-activity", {
      accessToken, query: { lines: identifiers, ...range },
    }),
    refetchInterval: 15000,
  });
  if (!identifiers) return null;
  return (
    <section className="monitor-surface space-y-3 p-4" aria-label="线路调用情况">
      <h3 className="font-semibold">线路调用情况</h3>
      <p className="text-xs text-muted-foreground">
        {"start_at" in range ? `${timeText(range.start_at)} 至 ${timeText(range.end_at)}` : `最近 ${range.minutes} 分钟`}的已记录路由尝试。运行与排队指标来自线路所用实例，共享实例的负载包含其他调用。
      </p>
      {history.isPending && <p role="status" className="text-sm">正在读取线路调用记录…</p>}
      {history.isError && <p role="alert" className="text-sm text-destructive">线路调用记录读取失败。</p>}
      {history.data && <div className="overflow-x-auto"><table className="w-full text-left text-sm">
        <thead className="bg-muted"><tr>{["线路", "模型与实例", "已记录尝试", "成功", "失败", "备用切换", "平均耗时（秒）"]
          .map((heading) => <th scope="col" key={heading} className="whitespace-nowrap px-3 py-2 font-medium">{heading}</th>)}</tr></thead>
        <tbody>
          {lines.flatMap((line) => {
            const rows = history.data.rows.filter((row) => row.line === line.id);
            return rows.length ? rows.map((row) => {
              const source = sources.find((item) => item.deployment_id === row.deployment);
              return <tr key={JSON.stringify([line.id, row.model, row.deployment])} className="border-t">
                <td className="px-3 py-2">{line.name}</td>
                <td className="px-3 py-2">{source ? instanceLabel(source, sources) : `${row.model} · ${row.deployment.slice(-8)}`}</td>
                {[row.attempts, row.successes, row.failures, row.fallbacks, row.average_duration].map((value, index) =>
                  <td className="px-3 py-2 tabular-nums" key={index}>{format(value)}</td>)}
              </tr>;
            }) : [<tr key={line.id} className="border-t"><td className="px-3 py-2">{line.name}</td>
              <td colSpan={6} className="px-3 py-2 text-muted-foreground">所选时段暂无调用记录</td></tr>];
          })}
        </tbody>
      </table></div>}
    </section>
  );
}
