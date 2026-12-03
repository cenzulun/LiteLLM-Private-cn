"use client";
import { useState } from "react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import useAuthorized from "@/app/(dashboard)/hooks/useAuthorized";
import { getProxyBaseUrl } from "@/components/networking";
import { createApiClient } from "@/lib/http/client";
import { Page } from "@/components/shared/Page";
import LoadingScreen from "@/components/common_components/LoadingScreen";
import type { Snapshot } from "@/components/direct_monitor/types";
const client = createApiClient({ getBaseUrl: () => getProxyBaseUrl() ?? "" });
type Alert = {
  id: number;
  name: string;
  source_id: string;
  summary: string;
  description: string;
  severity: string;
  first_at: number;
  last_at: number;
  resolved_at: number | null;
};
export default function AlertsPage() {
  const { accessToken, isLoading, isAuthorized } = useAuthorized();
  const [page, setPage] = useState(1);
  const [size, setSize] = useState(12);
  const [search, setSearch] = useState("");
  const [state, setState] = useState("");
  const [severity, setSeverity] = useState("");
  const [jump, setJump] = useState("");
  const active = useQuery({
    queryKey: ["direct-monitor-snapshot", accessToken],
    enabled: Boolean(accessToken && isAuthorized),
    queryFn: () => client.get<Snapshot>("/private/monitor/direct/snapshot", { accessToken }),
    refetchInterval: 10000,
  });
  const history = useQuery({
    queryKey: ["alert-history", accessToken, page, size, search, state, severity],
    enabled: Boolean(accessToken && isAuthorized),
    queryFn: () => client.get<{ events: Alert[]; total: number }>("/private/alerts", {
      accessToken, query: { page, limit: size, search, state, severity },
    }),
    placeholderData: keepPreviousData,
    refetchInterval: 15000,
  });
  const remote = useQuery({
    queryKey: ["private-monitor", accessToken],
    enabled: Boolean(accessToken && isAuthorized),
    queryFn: () =>
      client.get<{
        alerts: { labels: Record<string, string>; annotations: Record<string, string>; state: string }[];
        alerts_error?: string;
      }>("/private/monitor/snapshot", { accessToken }),
    refetchInterval: 15000,
  });
  if (isLoading || !isAuthorized) return <LoadingScreen />;
  const pages = Math.max(1, Math.ceil((history.data?.total ?? 0) / size));
  const changePage = (value: number) => { setPage(Math.min(pages, Math.max(1, value))); setJump(""); };
  return (
    <Page>
      <section className="monitor-surface space-y-3 p-4" aria-label="活动告警">
        <h2 className="text-base font-semibold">活动告警</h2>
        {active.isError && <p role="alert">源采集告警读取失败，系统会自动重试。</p>}
        {active.data?.alerts.map((alert, index) => (
          <article className="rounded-md bg-amber-50 p-3 text-sm text-amber-950" key={`${alert.source_id}-${index}`}>
            <p className="font-medium">
              {alert.name} · {alert.summary.replaceAll("令牌", "Token")} · {alert.severity}
            </p>
            <p className="mt-1">{alert.description.replaceAll("令牌", "Token")}</p>
          </article>
        ))}
        {remote.data?.alerts.map((alert, index) => (
          <article key={index} className="rounded-md bg-amber-50 p-3 text-sm text-amber-950">
            <p>{alert.annotations.summary || alert.labels.alertname || "监控指标告警"}</p>
            <p>{alert.annotations.description}</p>
          </article>
        ))}
        {!active.isPending && !active.isError && !active.data?.alerts.length && !remote.data?.alerts.length && (
          <p className="text-sm text-muted-foreground">当前没有活动告警</p>
        )}
        {remote.data?.alerts_error && (
          <p role="alert" className="text-sm text-destructive">
            {remote.data.alerts_error}
          </p>
        )}
      </section>
      <section className="monitor-surface space-y-3 p-4" aria-label="告警历史">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 className="text-base font-semibold">源采集告警历史</h2>
          <div className="ml-auto flex flex-wrap items-center justify-end gap-2">
            <Input className="w-48" aria-label="筛选告警历史" placeholder="搜索实例、告警或详情" maxLength={120}
              value={search} onChange={(event) => { setSearch(event.target.value); setPage(1); }} />
            <select className="monitor-select" aria-label="告警状态" value={state}
              onChange={(event) => { setState(event.target.value); setPage(1); }}>
              <option value="">全部状态</option><option value="active">告警中</option><option value="resolved">已恢复</option>
            </select>
            <select className="monitor-select" aria-label="告警级别" value={severity}
              onChange={(event) => { setSeverity(event.target.value); setPage(1); }}>
              <option value="">全部级别</option><option>严重</option><option>警告</option>
            </select>
          </div>
        </div>
        {history.isPending && <p>正在读取历史…</p>}
        {history.isError && <p role="alert">历史读取失败，系统会自动重试。</p>}
        {!history.isPending && !history.isError && (
          <div className="overflow-auto">
            <table className="w-full text-left text-sm">
              <thead className="bg-muted">
                <tr>
                  {["实例", "告警", "级别", "首次出现", "最近出现", "状态", "详情"].map((label) => (
                    <th className="p-3 whitespace-nowrap" key={label}>
                      {label}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {history.data?.events.map((event) => (
                  <tr key={event.id} className="border-t">
                    <td className="p-3">{event.name}</td>
                    <td className="p-3">{event.summary.replaceAll("令牌", "Token")}</td>
                    <td className="p-3">{event.severity}</td>
                    <td className="p-3 whitespace-nowrap">{new Date(event.first_at * 1000).toLocaleString("zh-CN")}</td>
                    <td className="p-3 whitespace-nowrap">{new Date(event.last_at * 1000).toLocaleString("zh-CN")}</td>
                    <td
                      className={`p-3 whitespace-nowrap ${event.resolved_at ? "text-emerald-700" : "text-amber-800"}`}
                    >
                      {event.resolved_at ? "已恢复" : "告警中"}
                    </td>
                    <td className="p-3 min-w-64">{event.description.replaceAll("令牌", "Token")}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            {!history.data?.events.length && (
              <p className="p-6 text-sm text-muted-foreground">{page > pages ? "当前页已无记录，请跳转到有效页。" : "当前筛选范围暂无告警记录。"}</p>
            )}
          </div>
        )}
        <div className="flex flex-wrap items-center justify-end gap-2 text-sm" aria-label="告警历史分页">
          <span className="mr-auto text-muted-foreground">共 {history.data?.total ?? 0} 条</span>
          <label className="flex items-center gap-2">每页<select className="monitor-select" value={size}
            onChange={(event) => { setSize(Number(event.target.value)); setPage(1); }}>
            {[12, 50, 100].map((value) => <option key={value}>{value}</option>)}
          </select></label>
          <Button size="sm" variant="outline" disabled={page <= 1} onClick={() => changePage(page - 1)}>上一页</Button>
          <span>第 {page} / {pages} 页</span>
          <Button size="sm" variant="outline" disabled={page >= pages} onClick={() => changePage(page + 1)}>下一页</Button>
          <form className="flex items-center gap-2" onSubmit={(event) => { event.preventDefault(); changePage(Number(jump)); }}>
            <Input type="number" min={1} max={pages} className="w-20" aria-label="跳转页码" value={jump} onChange={(event) => setJump(event.target.value)} />
            <Button type="submit" size="sm" variant="outline" disabled={!jump}>跳转</Button>
          </form>
        </div>
      </section>
    </Page>
  );
}
