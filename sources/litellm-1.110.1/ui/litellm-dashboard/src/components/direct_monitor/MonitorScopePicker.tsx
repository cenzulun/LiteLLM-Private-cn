"use client";

import { useState } from "react";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { ChevronsUpDown } from "lucide-react";
import { modes, type Option, type ScopeMode, type ScopeSelection } from "./monitorSelection";

export default function MonitorScopePicker({ selection, change, options, lineError }: {
  selection: ScopeSelection;
  change: (value: ScopeSelection) => void;
  options: Option[];
  lineError: boolean;
}) {
  const [search, setSearch] = useState("");
  const selected = new Set(selection.values ?? options.map((item) => item.id));
  const count = options.filter((item) => selected.has(item.id)).length;
  const visible = options.filter((option) => option.label.toLocaleLowerCase().includes(search.trim().toLocaleLowerCase()));
  return (
    <Popover onOpenChange={(open) => { if (!open) setSearch(""); }}>
      <PopoverTrigger render={<Button variant="outline" aria-label="模型或实例" />} className="max-w-full">
        {modes[selection.mode]} · {selection.values === null && options.length ? "全部" : `已选 ${count} 项`}
        <ChevronsUpDown aria-hidden="true" />
      </PopoverTrigger>
      <PopoverContent align="end" className="w-80 max-w-[calc(100vw-2rem)] gap-3">
        <label className="grid gap-1 text-sm">
          筛选范围
          <select className="monitor-select w-full" value={selection.mode}
            onChange={(event) => {
              change({ mode: event.target.value as ScopeMode, values: null });
              setSearch("");
            }}>
            {(Object.entries(modes) as [ScopeMode, string][]).map(([mode, label]) => <option key={mode} value={mode}>{label}</option>)}
          </select>
        </label>
        {selection.mode === "lines" && lineError ? <p role="alert" className="text-sm text-destructive">路由线路读取失败</p> : <>
          <Input aria-label="搜索监控范围" placeholder="搜索名称" value={search} onChange={(event) => setSearch(event.target.value)} />
          <div className="flex items-center gap-2">
            <Button variant="outline" size="sm" disabled={!options.length || selection.values === null}
              onClick={() => change({ ...selection, values: null })}>全选</Button>
            <Button variant="ghost" size="sm" disabled={!count}
              onClick={() => change({ ...selection, values: [] })}>清空</Button>
            <span className="ml-auto text-xs text-muted-foreground">{count} / {options.length}</span>
          </div>
          <fieldset aria-label="监控范围选项" className="max-h-64 space-y-1 overflow-auto pr-1">
            {visible.map((option) => (
              <label key={option.id} className="flex cursor-pointer items-start gap-2 rounded px-2 py-1.5 text-sm hover:bg-muted">
                <input type="checkbox" className="mt-0.5 size-4 shrink-0 accent-primary" checked={selected.has(option.id)}
                  onChange={(event) => {
                    const next = options.filter((item) => item.id === option.id ? event.target.checked : selected.has(item.id));
                    change({ ...selection, values: next.length === options.length ? null : next.map((item) => item.id) });
                  }} />
                <span className="min-w-0 break-all">{option.label}</span>
              </label>
            ))}
            {!visible.length && <p className="px-2 py-1.5 text-sm text-muted-foreground">
              {search ? "没有匹配结果" : selection.mode === "lines" ? "暂无已发布线路" : "暂无可选对象"}
            </p>}
          </fieldset>
        </>}
      </PopoverContent>
    </Popover>
  );
}
