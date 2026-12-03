"use client";

import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import useAuthorized from "@/app/(dashboard)/hooks/useAuthorized";
import { useHomeUsage } from "@/app/(dashboard)/home/_components/useHomeUsage";
import { getProxyBaseUrl } from "@/components/networking";
import { createApiClient } from "@/lib/http/client";
import { all_admin_roles } from "@/utils/roles";
import { uiHref } from "@/utils/uiHref";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import DirectMetricsPanel from "./direct_monitor/DirectMetricsPanel";
import HistoryRangePicker, { defaultHistoryRange, type HistoryRange } from "./direct_monitor/HistoryRangePicker";
import { MetricDetailList } from "./direct_monitor/MetricDetailList";
import { tokenRows, type Inventory } from "./tokenOverviewData";

const client = createApiClient({ getBaseUrl: () => getProxyBaseUrl() ?? "" });
const number = (value: number) => new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 0 }).format(value);
export default function TokenOverview({ compact = false }: { compact?: boolean }) {
  const { accessToken, userRole } = useAuthorized();
  const usage = useHomeUsage();
  const [historyRange, setHistoryRange] = useState<HistoryRange>(defaultHistoryRange);
  const admin = all_admin_roles.includes(userRole || "");
  const inventory = useQuery({
    queryKey: ["fleet-inventory", accessToken],
    enabled: Boolean(accessToken && admin),
    queryFn: () => client.get<Inventory>("/private/fleet/inventory", { accessToken }),
    refetchInterval: 30000,
    retry: 1,
  });
  const rows = useMemo(() => tokenRows(usage.results, inventory.data), [usage.results, inventory.data]);
  const totals = usage.totals;
  return (
    <div className="space-y-4" aria-label={compact ? "Token用量统计" : "模型运行总览"}>
      <div className="flex flex-wrap items-center justify-start gap-3">
        <div className="flex flex-wrap gap-2" aria-label="总览操作">
          <Button render={<a href={uiHref("models-and-endpoints")} />}>管理模型与部署</Button>
        </div>
        <HistoryRangePicker label="历史指标时间范围" range={historyRange} onChange={setHistoryRange} custom={!compact} />
      </div>
      {(usage.failed || inventory.isError) && (
        <p role="alert" className="text-sm text-destructive">
          {usage.failed ? "用量查询失败，请刷新重试。" : "模型清单读取失败，目前仅展示有调用记录的模型。"}
        </p>
      )}
      <dl className="monitor-surface grid grid-cols-2 gap-x-6 gap-y-4 p-4 lg:grid-cols-4">
        {([
          ["输入Token", totals.inputTokens, "input", "Token"],
          ["输出Token", totals.outputTokens, "output", "Token"],
          ["Token总数", totals.tokens, "tokens", "Token"],
          ["调用次数", totals.requests, "requests", "次"],
        ] as const).map(([label, value, field, unit]) => (
          <div key={label}>
            <dt className="text-sm text-muted-foreground">{label}</dt>
            <dd className="mt-2 text-3xl font-semibold tabular-nums">
              {usage.loading ? "—" : !rows.length ? number(value) : (
                <TooltipProvider><Tooltip>
                  <TooltipTrigger render={<button type="button" aria-label={`查看${label}模型明细`} />}
                    className="border-b border-dotted border-current">{number(value)}</TooltipTrigger>
                  <TooltipContent className="block max-w-none normal-case">
                    <p className="mb-2 font-medium">{label} · 最近七天</p>
                    <MetricDetailList details={rows.map((row) => ({
                      id: row.model, name: row.model, value: row[field],
                    }))} unit={unit} missing="暂无数据" />
                  </TooltipContent>
                </Tooltip></TooltipProvider>
              )}
            </dd>
          </div>
        ))}
      </dl>
      {(() => {
        const stats = <div className="flex flex-wrap items-center gap-x-6 gap-y-2 text-sm">
        <span>已接入模型：{inventory.data ? number(inventory.data.models.length) : "—"}</span>
        <span>部署副本：{inventory.data ? number(inventory.data.deployment_count) : "—"}</span>
        <span>本期有调用的模型：{number(rows.filter((row) => row.requests > 0).length)}</span>
        <span>失败请求：{number(totals.failed)}</span>
        <span>平均时延：{totals.avgLatencyMs === null ? "暂无记录" : `${number(totals.avgLatencyMs)} 毫秒`}</span>
      </div>;
      return admin ? (
        <DirectMetricsPanel
          accessToken={accessToken}
          mode="overview"
          hideTrends={compact}
          historyRange={historyRange}
          onHistoryRangeChange={setHistoryRange}
          leading={stats}
        />
      ) : stats;
      })()}
      <div className="flex flex-wrap gap-6 text-sm">
        <a className="text-primary underline underline-offset-4" href={uiHref("inference-monitor")}>
          查看Token吞吐与时延监控
        </a>
        <a className="text-primary underline underline-offset-4" href={uiHref("resource-monitor")}>
          查看引擎排队与昇腾资源
        </a>
        <a className="text-primary underline underline-offset-4" href={uiHref("logs")}>
          查看单次调用日志
        </a>
      </div>
    </div>
  );
}
