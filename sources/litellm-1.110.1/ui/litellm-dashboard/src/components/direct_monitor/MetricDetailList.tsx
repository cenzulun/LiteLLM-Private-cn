import { useSyncExternalStore } from "react";
import { format } from "./types";

const rowHeight = 20;
const subscribe = (update: () => void) => {
  window.addEventListener("resize", update);
  return () => window.removeEventListener("resize", update);
};
const viewHeight = () => document.documentElement.clientHeight;
const serverHeight = () => 900;

export type MetricDetail = { id: string; name: string; value: number | null | undefined; color?: string };

export function MetricDetailList({ details, unit, missing }: { details: MetricDetail[]; unit: string; missing: string }) {
  const height = useSyncExternalStore(subscribe, viewHeight, serverHeight);
  const availableRows = Math.max(1, Math.floor((height - 68) / rowHeight));
  const columns = Math.max(1, Math.ceil(details.length / availableRows));
  const rows = Math.max(1, Math.ceil(details.length / columns));
  const sorted = [...details].sort((a, b) => (b.value ?? -Infinity) - (a.value ?? -Infinity));
  return <dl className="grid grid-flow-col gap-x-3" style={{
    gridTemplateRows: `repeat(${rows}, ${rowHeight}px)`,
    gridAutoColumns: `minmax(0, min(17rem, calc((100vw - ${40 + 12 * (columns - 1)}px) / ${columns})))`,
  }}>
    {sorted.map(({ id, name, value, color }) => (
      <div key={id} className="flex min-w-0 items-center justify-between gap-2">
        <dt className="flex min-w-0 items-center gap-1.5" title={name}>
          {color && <span aria-hidden="true" className="size-2 shrink-0 rounded-full" style={{ background: color }} />}
          <span className="truncate">{name}</span>
        </dt>
        <dd className="shrink-0 tabular-nums">
          {value == null ? <span className="opacity-75">{missing}</span> : `${format(value)} ${unit}`}
        </dd>
      </div>
    ))}
  </dl>;
}
