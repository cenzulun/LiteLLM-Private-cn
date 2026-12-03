"use client";

import { useQuery } from "@tanstack/react-query";
import { getProxyBaseUrl } from "@/components/networking";
import { createApiClient } from "@/lib/http/client";
import { format, type Status, type Source } from "./types";

const client = createApiClient({ getBaseUrl: () => getProxyBaseUrl() ?? "" });
type Row = { name: string; labels: Record<string, string>; value: number };
type Page = { rows: Row[]; total: number };
const fields = [
  ["核心利用率（%）", "npu_chip_info_utilization"],
  ["显存使用量（兆字节）", "npu_chip_info_hbm_used_memory"],
  ["显存总量（兆字节）", "npu_chip_info_hbm_total_memory"],
  ["温度（摄氏度）", "npu_chip_info_temperature"],
  ["功耗（瓦）", "npu_chip_info_power"],
  ["健康状态码", "npu_chip_info_health_status"],
] as const;

export default function NpuDevices({ source, settings, accessToken }: { source: Status; settings?: Source; accessToken: string | null }) {
  const query = useQuery({
    queryKey: ["direct-monitor-npu-devices", accessToken, source.id],
    enabled: Boolean(accessToken),
    queryFn: async () => {
      const rows: Row[] = [];
      let total = 0;
      for (let offset = 0; offset < 10000; offset += 200) {
        const page = await client.get<Page>("/private/monitor/direct/raw", {
          accessToken, query: { source_id: source.id, search: "npu_chip_info_", offset, limit: 200 },
        });
        rows.push(...page.rows);
        total = page.total;
        if (rows.length >= total || !page.rows.length) break;
      }
      return { rows, total };
    },
    refetchInterval: 15000,
  });
  const devices = new Map<string, { host: string; device: string; values: Record<string, number> }>();
  for (const row of query.data?.rows ?? []) {
    if (!fields.some(([, name]) => name === row.name)) continue;
    const host = row.labels.node ?? row.labels.hostname ?? row.labels.instance ?? source.name;
    const device = row.labels.npu_id != null && row.labels.chip_id != null
      ? (source.kind === "gpu" ? row.labels.npu_id : `${row.labels.npu_id}/${row.labels.chip_id}`)
      : row.labels.npu_id ?? row.labels.chip_id ?? row.labels.device_id ?? row.labels.device ?? row.labels.id ?? "未提供设备编号";
    const key = JSON.stringify([host, device]);
    const entry = devices.get(key) ?? { host, device, values: {} };
    entry.values[row.name] = row.value;
    devices.set(key, entry);
  }
  const tone = (name: string, value: number | undefined) => {
    if (!source.fresh || value == null) return "text-muted-foreground";
    const limit = ({ npu_chip_info_utilization: settings?.npu_utilization_threshold ?? 95, npu_chip_info_temperature: settings?.npu_temperature_threshold ?? 85, npu_chip_info_power: settings?.npu_power_threshold ?? 400 } as Record<string, number>)[name];
    if (name === "npu_chip_info_health_status") return value === 0 ? "text-emerald-700" : "text-destructive";
    if (limit == null) return "text-foreground";
    return value >= limit ? "text-amber-700" : "text-emerald-700";
  };
  return (
    <section className="monitor-surface space-y-3 p-4" aria-label={`设备明细 ${source.name}`}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-semibold">{source.name} · {source.kind === "gpu" ? "英伟达 GPU" : "昇腾设备"}</h3>
        <span className="text-sm text-muted-foreground">{source.fresh ? "采集正常" : source.error || "等待有效采样"}</span>
      </div>
      {query.isError && <p role="alert">设备明细读取失败，请检查采集状态。</p>}
      {query.isPending && <p role="status">正在读取设备指标…</p>}
      {!query.isError && !query.isPending && !devices.size && <p className="text-sm text-muted-foreground">当前采样未提供可识别的设备指标。</p>}
      {!query.isError && !query.isPending && devices.size > 0 && (
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead className="bg-muted"><tr><th className="p-3">节点</th><th className="p-3">设备编号</th>{fields.map(([label]) => <th key={label} className="p-3 font-medium">{label}</th>)}</tr></thead>
            <tbody>{[...devices.entries()].map(([key, row]) => <tr key={key} className="border-t"><td className="p-3">{row.host}</td><td className="p-3">{row.device}</td>{fields.map(([, name]) => <td key={name} className={`p-3 tabular-nums ${tone(name, row.values[name])}`}>{format(row.values[name])}</td>)}</tr>)}</tbody>
          </table>
        </div>
      )}
      {query.data && query.data.total > query.data.rows.length && <p className="text-xs text-amber-700">设备指标数量超过展示上限，请按节点拆分采集源。</p>}
      {!source.fresh && devices.size > 0 && <p className="text-xs text-amber-700">当前显示最近成功采样，数据已过期。</p>}
    </section>
  );
}
