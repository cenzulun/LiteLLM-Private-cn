import { useQuery } from "@tanstack/react-query";
import { getProxyBaseUrl } from "@/components/networking";
import { createApiClient } from "@/lib/http/client";
import HistoryRangePicker, { type HistoryRange } from "./HistoryRangePicker";
import { timeText } from "./types";

const client = createApiClient({ getBaseUrl: () => getProxyBaseUrl() ?? "" });
type Event = {
  id: number;
  name: string;
  summary: string;
  severity: string;
  last_at: number;
  resolved_at: number | null;
};

export default function CollectionHistory({ accessToken, range, onRangeChange, sources }: {
  accessToken: string | null;
  range: HistoryRange;
  onRangeChange: (range: HistoryRange) => void;
  sources: string[];
}) {
  const identifiers = [...sources].sort().join(",");
  const events = useQuery({
    queryKey: ["collection-history", accessToken, range, identifiers],
    enabled: Boolean(accessToken && identifiers),
    queryFn: () => client.get<{ events: Event[]; total: number }>("/private/alerts", {
      accessToken, query: { ...range, sources: identifiers, limit: 12 },
    }),
    refetchInterval: 30000,
  });
  return (
    <section className="monitor-surface space-y-3 p-4" aria-label="历史事件">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-medium">历史事件</h3>
        <HistoryRangePicker label="历史事件时间范围" range={range} onChange={onRangeChange} />
      </div>
      {events.isPending && <p role="status" className="text-sm text-muted-foreground">正在读取历史事件…</p>}
      {events.isError && <p role="alert" className="text-sm text-destructive">历史事件读取失败。</p>}
      {events.data?.events.length === 0 && <p className="text-sm text-muted-foreground">所选时间内暂无采集事件。</p>}
      {!!events.data?.events.length && (
        <ul className="divide-y divide-border text-sm">
          {events.data.events.map((event) => (
            <li key={event.id} className="flex flex-wrap items-baseline justify-between gap-x-3 py-2">
              <span>{event.name} · {event.summary.replaceAll("令牌", "Token")}</span>
              <span className="text-xs text-muted-foreground">
                {event.severity} · {event.resolved_at ? "已恢复" : "活动中"} · {timeText(event.last_at)}
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
