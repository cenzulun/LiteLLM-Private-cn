import { useState, type FormEvent } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { timeText } from "./types";

export type HistoryRange = { minutes: number } | { start_at: number; end_at: number };
export const defaultHistoryRange: HistoryRange = { minutes: 60 };
const ranges = [[15, "最近十五分钟"], [60, "最近一小时"], [360, "最近六小时"], [1440, "最近一天"], [10080, "最近七天"]] as const;
const maxSeconds = 30 * 24 * 60 * 60;

function localInput(seconds: number) {
  const date = new Date(seconds * 1000);
  return new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
}

export default function HistoryRangePicker({ label, range, onChange, custom = true }: {
  label: string;
  range: HistoryRange;
  onChange: (range: HistoryRange) => void;
  custom?: boolean;
}) {
  const [draft, setDraft] = useState<{ start: string; end: string }>();
  const [error, setError] = useState("");
  const fixed = "start_at" in range;
  const openCustom = () => {
    const now = Math.floor(Date.now() / 60000) * 60;
    setDraft({ start: localInput(fixed ? range.start_at : now - range.minutes * 60), end: localInput(fixed ? range.end_at : now) });
    setError("");
  };
  const apply = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!draft) return;
    const start_at = new Date(draft.start).getTime() / 1000;
    const end_at = new Date(draft.end).getTime() / 1000;
    if (!Number.isFinite(start_at) || !Number.isFinite(end_at) || start_at < 0 || end_at <= start_at) {
      setError("结束时间须晚于开始时间。");
      return;
    }
    if (end_at - start_at > maxSeconds) {
      setError("时间范围最长为 30 天。");
      return;
    }
    onChange({ start_at, end_at });
    setDraft(undefined);
  };
  return (
    <div className="flex max-w-full flex-wrap items-center gap-2 text-sm">
      <select aria-label={label} className="monitor-select" value={draft || fixed ? "custom" : range.minutes}
        onChange={(event) => {
          if (event.target.value === "custom") openCustom();
          else {
            onChange({ minutes: Number(event.target.value) });
            setDraft(undefined);
          }
        }}>
        {ranges.map(([minutes, title]) => <option key={minutes} value={minutes}>{title}</option>)}
        {custom && <option value="custom">自定义时间</option>}
      </select>
      {fixed && !draft && <Button variant="outline" size="sm" onClick={openCustom} aria-label="编辑自定义时间">
        {timeText(range.start_at)} 至 {timeText(range.end_at)}
      </Button>}
      {draft && <form className="flex max-w-full flex-wrap items-end gap-2" aria-label="自定义监控时间" onSubmit={apply}>
        <label className="grid min-w-0 gap-1">开始时间
          <Input type="datetime-local" value={draft.start} required onChange={(event) => {
            setDraft({ ...draft, start: event.target.value });
            setError("");
          }} />
        </label>
        <label className="grid min-w-0 gap-1">结束时间
          <Input type="datetime-local" value={draft.end} required onChange={(event) => {
            setDraft({ ...draft, end: event.target.value });
            setError("");
          }} />
        </label>
        <Button type="submit" size="sm">应用</Button>
        <Button type="button" variant="outline" size="sm" onClick={() => setDraft(undefined)}>取消</Button>
        {error && <p className="basis-full text-destructive" role="alert">{error}</p>}
      </form>}
    </div>
  );
}
