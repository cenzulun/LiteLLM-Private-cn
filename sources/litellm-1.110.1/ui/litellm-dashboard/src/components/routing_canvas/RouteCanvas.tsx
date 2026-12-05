"use client";
import { useRef, useState, type FormEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { getProxyBaseUrl } from "@/components/networking";
import { createApiClient } from "@/lib/http/client";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { isProxyAdminRole } from "@/utils/roles";
import type { RoutingDashboard } from "@/components/routing_monitor/types";
import { formatTime, strategies } from "@/components/routing_monitor/types";
import GraphEditor from "./GraphEditor";
import ConnectionControls from "./ConnectionControls";
import PressureRouting from "./PressureRouting";
import {
  compileGraph,
  defaults,
  defaultGlobalRouteName,
  validRouteName,
  graphFromSettings,
  globalSettings,
  nextNodePosition,
  type Configuration,
  type Graph,
  type GraphEdge,
  type RouteSettings,
  type RoutingLine,
} from "./graph";
const client = createApiClient({ getBaseUrl: () => getProxyBaseUrl() ?? "" });
type Draft = { graph: Graph; settings: RouteSettings; revision: number };
export default function RouteCanvas({
  accessToken,
  userRole,
}: {
  accessToken: string | null;
  userRole: string;
}) {
  const editable = isProxyAdminRole(userRole);
  const cache = useQueryClient();
  const [draft, setDraft] = useState<Draft | null>(null);
  const [validated, setValidated] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [failed, setFailed] = useState(false);
  const [lineDraft, setLines] = useState<RoutingLine[] | null>(null);
  const [lineForm, setLineForm] = useState<{ line: RoutingLine; original: string | null } | null>(null);
  const [selectedLine, setSelectedLine] = useState<string | null>(null);
  const [lineError, setLineError] = useState("");
  const [globalNameInput, setGlobalNameInput] = useState<string | null>(null);
  const [globalNameError, setGlobalNameError] = useState("");
  const tableRegion = useRef<HTMLDivElement>(null);
  const [kind, setKind] = useState<GraphEdge["kind"]>("fallback");
  const [editor, setEditor] = useState<"canvas" | "code">("canvas");
  const [code, setCode] = useState<string | null>(null);
  const [codePending, setCodePending] = useState(false);
  const configurationOptions = {
    queryKey: ["online-routing-configuration", accessToken],
    enabled: Boolean(accessToken),
    queryFn: () => client.get<Configuration>("/private/routing/configuration", { accessToken }),
    retry: 1,
  };
  const configuration = useQuery(configurationOptions);
  const deploymentOptions = {
    queryKey: ["direct-monitor-deployments", accessToken],
    enabled: Boolean(accessToken),
    queryFn: () =>
      client.get<{ deployments: { id: string; model: string; endpoint: string }[] }>(
        "/private/monitor/direct/deployments",
        { accessToken },
      ),
    retry: 1,
  };
  const deployments = useQuery(deploymentOptions);
  const runtime = useQuery({
    queryKey: ["routing-dashboard", accessToken, 60, "", ""],
    enabled: Boolean(accessToken && editor === "canvas"),
    queryFn: () => client.get<RoutingDashboard>("/private/routing-monitor/dashboard", {
      accessToken, query: { minutes: 60, model: "", deployment: "" },
    }),
    refetchInterval: 15_000,
    retry: false,
  });
  const instances = runtime.isError ? [] : runtime.data?.instances ?? [];
  const runtimeStatus = runtime.isError
    ? "运行数据更新失败"
    : runtime.data?.generated_at
      ? `运行数据截至 ${formatTime(runtime.data.generated_at)} · 每 15 秒更新 · 调用统计为最近 60 分钟`
      : "正在读取运行数据…";
  const savedDrafts = useQuery({
    queryKey: ["private-routing-drafts", accessToken],
    enabled: Boolean(accessToken),
    queryFn: () => client.get<{ lines: RoutingLine[]; renamed_from?: Record<string, string> }>("/private/routing/drafts", { accessToken }),
    retry: 1,
  });
  const lines = lineDraft ?? configuration.data?.lines ?? [];
  const renamedFrom = savedDrafts.data?.renamed_from ?? {};
  const draftKey = (id: string) => Object.hasOwn(renamedFrom, id) ? renamedFrom[id] : id;
  const displayedLines = [...new Map([
    ...lines.map((line) => [line.id, line] as const),
    ...(savedDrafts.data?.lines ?? []).map((line) => [draftKey(line.id), line] as const),
  ]).values()];
  const lineInEditor = lineForm?.line ?? displayedLines.find((line) => line.id === selectedLine);
  const models = [...new Set(deployments.data?.deployments.map((item) => item.model) ?? [])];
  const settings = draft?.settings ?? configuration.data?.settings ?? defaults;
  const globalName = settings.global_route_name ?? defaultGlobalRouteName;
  const storedGraph = draft?.graph ?? configuration.data?.canvas;
  const graph = storedGraph ?? graphFromSettings(globalSettings(settings, lines), models);
  const revision = draft?.revision ?? configuration.data?.revision ?? 0;
  const compiled = compileGraph(graph, settings, lines);
  const body =
    editor === "code"
      ? { revision, yaml_text: code ?? JSON.stringify({ router_settings: compiled, routing_lines: lines, routing_canvas: graph }, null, 2) }
      : { revision, yaml_text: JSON.stringify({ router_settings: compiled }, null, 2), canvas: graph, lines };
  const stamp = JSON.stringify(body);
  const publishedLines = configuration.data?.lines ?? [];
  const applied = configuration.data != null &&
    configuration.data.revision === configuration.data.applied_revision && !configuration.data.sync_error;
  const publishedGlobal = Boolean(applied && configuration.data?.global_route_id && !draft);
  const publishedLine = applied && !lineForm && lineInEditor != null &&
    publishedLines.some((line) => line === lineInEditor);
  const rowBody = (id: string | null, remove = false) => {
    const global = id === null;
    const committedSettings = configuration.data?.settings ?? defaults;
    const nextSettings = global ? settings : globalSettings(committedSettings, publishedLines);
    const nextGraph = global ? graph : configuration.data?.canvas;
    const target = displayedLines.find((item) => item.id === id);
    const original = id === null ? null : draftKey(id);
    const rename = target && original !== null && original !== id && !remove &&
      publishedLines.some((line) => line.id === original) ? { original, replacement: target.id } : undefined;
    const nextLines = global ? publishedLines : [
      ...publishedLines.filter((item) => item.id !== (rename?.original ?? id)),
      ...(target && !remove ? [target] : []),
    ];
    const compiled = compileGraph(nextGraph ?? { nodes: [], edges: [] }, nextSettings, nextLines);
    if (!nextGraph) {
      compiled.fallbacks = [...nextSettings.fallbacks, ...compiled.fallbacks];
      compiled.context_window_fallbacks = [...nextSettings.context_window_fallbacks, ...compiled.context_window_fallbacks];
    }
    return { revision, yaml_text: JSON.stringify({ router_settings: compiled }), canvas: nextGraph, lines: nextLines, rename };
  };
  const change = (change: Partial<Draft>) => {
    const next = { graph, settings, revision, ...change };
    setDraft(next);
    setValidated(null);
    setMessage("");
  };
  const publish = async (action: "preview" | "publish" | "rollback", row?: string | null, remove = false) => {
    const payload = row === undefined ? body : rowBody(row, remove);
    setBusy(true);
    setFailed(false);
    setMessage("");
    try {
      const result =
        action === "publish"
          ? await client.put<{ message: string; sync_error: string | null }>("/private/routing/configuration", {
              accessToken,
              body: payload,
            })
          : await client.post<{ message: string; sync_error?: string | null }>(`/private/routing/${action === "rollback" && row !== undefined ? "line-rollback" : action}`, {
              accessToken,
              body: action === "rollback" && row !== undefined ? { revision, line_id: row } : payload,
            });
      if (action === "preview") setValidated(JSON.stringify(payload));
      else {
        if (row === undefined || row === null) setDraft(null);
        else if (draft) setDraft({ ...draft, revision: revision + 1 });
        setValidated(null);
        setCode(null);
        setCodePending(false);
        setLines(null);
        if (row !== undefined && row !== null && remove) {
          if (savedDrafts.data?.lines.some((line) => line.id === row)) {
            await client.delete(`/private/routing/drafts/${encodeURIComponent(row)}`, { accessToken });
          }
        }
        setSelectedLine(remove || row == null ? null : row);
        await cache.invalidateQueries({
          predicate: (query) =>
            ["online-routing-configuration", "private-routing", "private-routing-lines", "routing-dashboard", "private-routing-drafts"].includes(
              String(query.queryKey[0]),
            ),
        });
      }
      setMessage(result.sync_error ?? result.message);
      setFailed(Boolean(result.sync_error));
    } catch (error) {
      setFailed(true);
      setMessage(
        error instanceof Error && /[\u4e00-\u9fff]/.test(error.message)
          ? error.message
          : "路由操作失败，请检查配置、模型登记和管理员权限。",
      );
    } finally {
      setBusy(false);
    }
  };
  const editCode = (text: string) => {
    setCode(text);
    setCodePending(true);
    setValidated(null);
  };
  const switchEditor = async (value: "canvas" | "code") => {
    if (value === editor) return;
    if (value === "code") {
      setCode(JSON.stringify({ router_settings: compiled, routing_lines: lines, routing_canvas: graph }, null, 2));
      setEditor(value);
      setValidated(null);
      return;
    }
    if (!codePending) {
      setEditor(value);
      setValidated(null);
      return;
    }
    setBusy(true);
    setMessage("");
    try {
      const result = await client.post<{ settings: RouteSettings; lines?: RoutingLine[]; canvas?: Graph | null }>("/private/routing/preview", {
        accessToken,
        body: { revision, yaml_text: code ?? "" },
      });
      const nextLines = result.lines ?? lines;
      const nextSettings = globalSettings(result.settings, nextLines);
      const next = graphFromSettings(nextSettings, models);
      const positioned = result.canvas ?? {
        ...next,
        layout: graph.layout,
        nodes: next.nodes.map((node) => ({
          ...node,
          ...Object.fromEntries(
            Object.entries(graph.nodes.find((old) => old.model === node.model) ?? {}).filter(
              ([key]) => key === "x" || key === "y",
            ),
          ),
        })),
      };
      setLines(nextLines);
      change({ settings: nextSettings, graph: positioned });
      setCodePending(false);
      setEditor(value);
    } catch (error) {
      setFailed(true);
      setMessage(error instanceof Error ? error.message : "配置格式无效，请校验后切换。");
    } finally {
      setBusy(false);
    }
  };
  const saveGlobalName = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!editable || globalNameInput === null) return;
    const name = globalNameInput.trim();
    if (!validRouteName(name)) {
      setGlobalNameError("调用名支持 1 至 64 个大小写字母、数字、点、短横线或下划线。");
      return;
    }
    if (models.includes(name) || displayedLines.some((line) => line.id === name)) {
      setGlobalNameError("该调用名已被模型或其他线路使用。");
      return;
    }
    if (name !== globalName) {
      change({ settings: { ...settings, global_route_name: name } });
      setFailed(false);
      setMessage("调用名已保存到当前草稿，请校验并发布。");
    }
    setGlobalNameInput(null);
  };
  const beginLine = (line?: RoutingLine) => {
    setLineError("");
    setMessage("");
    setLineForm({ original: line ? draftKey(line.id) : null, line: line ?? {
      id: "", name: "", routing_strategy: defaults.routing_strategy, canvas: { nodes: [], edges: [] },
    } });
    setSelectedLine(null);
    requestAnimationFrame(() => tableRegion.current?.scrollIntoView({ block: "nearest" }));
  };
  const updateLine = (update: Partial<RoutingLine>) => {
    setLineForm((current) => current && { ...current, line: { ...current.line, ...update } });
    setLineError("");
  };
  const addModel = (model: string) => {
    if (!lineForm || !model) return;
    const canvas = lineForm.line.canvas;
    updateLine({ canvas: { ...canvas, nodes: [...canvas.nodes, {
      id: globalThis.crypto?.randomUUID?.() ?? `node-${Date.now()}-${canvas.nodes.length}`,
      model, mode: "balanced", priority: canvas.nodes.length + 1, ...nextNodePosition(canvas),
    }] } });
  };
  const saveLine = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!lineForm) return;
    const line = { ...lineForm.line, id: lineForm.line.id.trim(), name: lineForm.line.name.trim() };
    if (!line.name || !validRouteName(line.id) || [globalName, defaultGlobalRouteName].includes(line.id)) {
      setLineError("请填写名称及有效调用名。调用名支持大小写字母、数字、点、短横线和下划线。");
      return;
    }
    const original = lineForm.original;
    if (models.includes(line.id) ||
        publishedLines.some((item) => item.id !== original && (item.id === line.id || item.name === line.name)) ||
        displayedLines.some((item) => draftKey(item.id) !== original && (item.id === line.id || item.name === line.name))) {
      setLineError("线路名称或调用名已存在，请使用其他名称。");
      return;
    }
    if (!line.canvas.nodes.some((node) => (node.mode ?? "balanced") === "balanced")) {
      setLineError("请在下方画布接入至少一个参与负载均衡的模型节点。");
      return;
    }
    setBusy(true);
    try {
      await client.put(`/private/routing/drafts/${encodeURIComponent(original ?? line.id)}`, { accessToken, body: line });
      await savedDrafts.refetch();
      setSelectedLine(line.id);
      setLineForm(null);
      setValidated(null);
      setFailed(false);
      setMessage("已保存线路与画布草稿。校验并发布后生效。");
    } catch (error) {
      setLineError(error instanceof Error && /[\u4e00-\u9fff]/.test(error.message) ? error.message : "线路草稿保存失败，请重试。");
    } finally {
      setBusy(false);
    }
  };
  const deleteLine = async (line: RoutingLine) => {
    const key = draftKey(line.id);
    const removingDraft = key !== line.id && publishedLines.some((item) => item.id === key);
    if (!window.confirm(removingDraft ? "删除改名草稿并恢复显示已发布线路？" : `删除线路“${line.name}”？已发布线路的调用名将失效。`)) return;
    if (publishedLines.some((item) => item.id === line.id)) {
      await publish("publish", line.id, true);
      return;
    }
    setBusy(true);
    try {
      await client.delete(`/private/routing/drafts/${encodeURIComponent(key)}`, { accessToken });
      await savedDrafts.refetch();
      setSelectedLine(null);
      setValidated(null);
    } catch {
      setFailed(true);
      setMessage("线路草稿删除失败，请重试。");
    } finally {
      setBusy(false);
    }
  };
  const rowActions = (row: string | null) => {
    const payload = JSON.stringify(rowBody(row));
    const disabled = !editable || busy || configuration.isPending || configuration.isError;
    return <>
      <Button size="sm" variant="outline" disabled={disabled} onClick={() => void publish("preview", row)}>校验编排</Button>
      <Button size="sm" disabled={disabled || validated !== payload} onClick={() => void publish("publish", row)}>发布并生效</Button>
      <Button size="sm" variant="outline" disabled={disabled || !configuration.data?.line_rollback_ids?.includes(row ?? defaultGlobalRouteName)}
        onClick={() => {
          if (window.confirm("回退这条线路到上次发布的版本？")) void publish("rollback", row);
        }}>回退上一版</Button>
    </>;
  };
  return (
    <section className="monitor-surface space-y-4 p-4" aria-label="可视化路由配置">
      <div className="flex flex-wrap items-center justify-between gap-2" aria-label="路由编辑工具栏">
        <div className="flex shrink-0 flex-wrap gap-2" role="tablist" aria-label="路由编辑方式">
          <Button
            role="tab"
            aria-selected={editor === "canvas"}
            variant={editor === "canvas" ? "default" : "ghost"}
            disabled={busy}
            onClick={() => void switchEditor("canvas")}
          >
            画布编排
          </Button>
          <Button
            role="tab"
            aria-selected={editor === "code"}
            variant={editor === "code" ? "default" : "ghost"}
            disabled={busy || Boolean(lineForm)}
            onClick={() => void switchEditor("code")}
          >
            高级配置文件编辑
          </Button>
        </div>
        <div className="flex flex-wrap items-center justify-end gap-2" aria-label="编排发布操作">
        {editor === "code" && <><Button variant="outline" disabled={!editable || busy} onClick={() => void publish("preview")}>
          校验编排
        </Button>
        <Button disabled={!editable || busy || validated !== stamp} onClick={() => void publish("publish")}>
          {busy ? "正在处理…" : "发布并生效"}
        </Button></>}
        {editor === "canvas" && <Button disabled={!editable || busy || Boolean(lineForm) || configuration.isPending || savedDrafts.isPending || savedDrafts.isError}
          onClick={() => beginLine()}>新建线路</Button>}
        </div>
      </div>
      {editor === "canvas" && <section className="rounded-lg border bg-muted/20 p-4" aria-label="路由线路管理">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h3 className="text-sm font-semibold">路由线路</h3>
            <p className="mt-1 text-xs text-muted-foreground">每条线路使用一个调用名。发布后可在密钥页面授权，调用时执行这条线路的完整画布。</p>
          </div>
          <span className="text-xs text-muted-foreground">{graph.nodes.length ? '全局路由一条 · ' : ''}独立线路 {displayedLines.length} 条</span>
        </div>
        <div ref={tableRegion} className={`relative mt-3 ${lineForm ? "min-h-60 sm:min-h-48 xl:min-h-36" : ""}`}>
          <div className="overflow-x-auto" inert={lineForm ? true : undefined}>

          <table className="w-full text-left text-sm" aria-label="路由线路列表">
            <thead className="bg-muted"><tr>{["线路名称", "调用名", "负载均衡策略", "模型节点", "操作"].map((label) => <th key={label} className="p-2 font-medium">{label}</th>)}</tr></thead>
            <tbody>
              <tr className={`cursor-pointer border-b ${!lineInEditor ? "bg-accent" : "hover:bg-muted/50"}`}
                aria-label="全局模型路由"
                onClick={(event) => { if (!(event.target as Element).closest("button")) setSelectedLine(null); }}>
                <td className="p-2 font-medium">
                  <button type="button" aria-pressed={!lineInEditor} className="text-left hover:underline focus-visible:outline-2 focus-visible:outline-ring"
                    onClick={() => setSelectedLine(null)}>全局模型路由</button><span className="ml-2 text-xs text-muted-foreground">{configuration.data?.canvas && !draft ? '已发布' : '待发布'}</span></td>
                <td className="p-2 font-mono text-xs">{globalName}</td>
                <td className="p-2">{strategies[settings.routing_strategy] ?? settings.routing_strategy}</td>
                <td className="p-2">{graph.nodes.length}</td>
                <td className="p-2"><div className="flex flex-wrap gap-1">
                  <Button size="sm" variant="outline" aria-label="编辑全局模型路由" disabled={!editable || busy || !configuration.data || !deployments.data} onClick={() => {
                    setSelectedLine(null);
                    setGlobalNameError("");
                    setGlobalNameInput(globalName);
                  }}>编辑</Button>
                  {rowActions(null)}
                </div></td>
              </tr>
              {displayedLines.map((line) => (
                <tr key={line.id} className={`cursor-pointer border-b ${line.id === selectedLine ? "bg-accent" : "hover:bg-muted/50"}`}
                  onClick={(event) => { if (!(event.target as Element).closest("button")) setSelectedLine(line.id); }}>
                  <td className="p-2 font-medium"><button type="button" aria-pressed={line.id === selectedLine}
                    className="text-left hover:underline focus-visible:outline-2 focus-visible:outline-ring"
                    onClick={() => setSelectedLine(line.id)}>{line.name}</button>
                    {savedDrafts.data?.lines.some((draft) => draft.id === line.id) && <span className="ml-2 text-xs text-muted-foreground">待发布</span>}
                  </td>
                  <td className="p-2 font-mono text-xs">{line.id}</td>
                  <td className="p-2">{strategies[line.routing_strategy] ?? (line.routing_strategy === "priority" ? "固定优先级" : line.routing_strategy)}</td>
                  <td className="p-2">{line.canvas.nodes.length}</td>
                  <td className="p-2"><div className="flex flex-wrap gap-1">
                    <Button size="sm" variant="outline" aria-label={`编辑线路 ${line.name}`} disabled={!editable || busy} onClick={() => beginLine(line)}>编辑</Button>
                    {rowActions(line.id)}
                    <Button size="sm" variant="outline" aria-label={`删除线路 ${line.name}`} disabled={!editable || busy} onClick={() => void deleteLine(line)}>删除</Button>
                  </div></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {lineForm && (
          <div className="absolute inset-0 z-raised flex items-start justify-center overflow-auto rounded-md bg-muted/90 p-2 sm:p-3"
            role="dialog" aria-modal="false" aria-labelledby="route-line-form-title"
            onKeyDown={(event) => { if (event.key === "Escape" && !busy) setLineForm(null); }}>
            <form className="w-full max-w-4xl space-y-3 rounded-md border bg-background p-3" onSubmit={(event) => void saveLine(event)}>
              <h3 className="text-sm font-semibold" id="route-line-form-title">{lineForm.original ? "编辑线路" : "新建线路"}</h3>
              <div className="grid gap-2 sm:grid-cols-2 xl:grid-cols-4">
                <label className="grid gap-1 text-xs">线路名称<Input required maxLength={100} autoFocus
                  value={lineForm.line.name} onChange={(event) => updateLine({ name: event.target.value })} /></label>
                <label className="grid gap-1 text-xs">线路调用名<Input required maxLength={64}
                  value={lineForm.line.id} onChange={(event) => updateLine({ id: event.target.value })} /></label>
                <label className="grid gap-1 text-xs">负载均衡策略<select className="monitor-select w-full" value={lineForm.line.routing_strategy}
                  onChange={(event) => updateLine({ routing_strategy: event.target.value })}>
                  {["smart-load-balance", "simple-shuffle", "least-busy", "latency-based-routing", "usage-based-routing-v2", "priority"].map((strategy) => <option key={strategy} value={strategy}>{strategy === "priority" ? "固定优先级" : strategies[strategy]}</option>)}
                </select></label>
                <label className="grid gap-1 text-xs">添加模型节点<select className="monitor-select w-full" value="" onChange={(event) => addModel(event.target.value)}>
                  <option value="">选择模型并接入负载均衡</option>
                  {models.map((model) => <option key={model} value={model}>{model}</option>)}
                </select></label>
              </div>
              {lineForm.original && lineForm.line.id.trim() !== lineForm.original &&
                publishedLines.some((line) => line.id === lineForm.original) &&
                <p className="text-xs text-muted-foreground">旧调用名在发布前继续可用。发布后，请将关联密钥的授权和业务请求的 model 参数更新为新调用名。</p>}
              {lineError && <p role="alert" className="text-sm text-destructive">{lineError}</p>}
              <div className="flex justify-end gap-2">
                <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => setLineForm(null)}>取消</Button>
                <Button type="submit" size="sm" disabled={busy}>保存</Button>
              </div>
            </form>
          </div>
        )}
        </div>
        {lineInEditor && (
          <div className="mt-4">
            <h3 className="mb-3 text-sm font-semibold">{lineInEditor.name || "新建线路"} · 画布编排</h3>
            <GraphEditor
              key={lineForm ? "line-form" : lineInEditor.id}
              graph={lineInEditor.canvas}
              change={(canvas) => updateLine({ canvas })}
              editable={editable && !busy && Boolean(lineForm)}
              strategy={lineInEditor.routing_strategy}
              sessionAffinity={lineInEditor.session_affinity}
              onBalanceChange={(routing_strategy, session_affinity) => updateLine({ routing_strategy, session_affinity })}
              instances={instances}
              published={publishedLine}
              runtimeStatus={runtimeStatus}
              models={models}
              kind={kind}
              nodeParameters
              settings={settings}
              onKindChange={setKind}
            />
            <ConnectionControls graph={lineInEditor.canvas} change={(canvas) => updateLine({ canvas })} kind={kind} setKind={setKind} editable={editable && !busy && Boolean(lineForm)} hideKind />
          </div>
        )}
      </section>}
      <Dialog open={globalNameInput !== null} onOpenChange={(open) => { if (!open) setGlobalNameInput(null); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>编辑全局模型路由</DialogTitle>
            <DialogDescription>保存后在全局模型路由行校验并发布。改名生效后，业务请求与密钥授权需改用新调用名。</DialogDescription>
          </DialogHeader>
          <form onSubmit={saveGlobalName} className="space-y-4">
            <label className="grid gap-2 text-sm">线路调用名
              <Input required maxLength={64} value={globalNameInput ?? ""}
                onChange={(event) => { setGlobalNameInput(event.target.value); setGlobalNameError(""); }} />
            </label>
            {globalNameError && <p role="alert" className="text-sm text-destructive">{globalNameError}</p>}
            <div className="flex justify-end gap-2">
              <Button type="button" variant="outline" onClick={() => setGlobalNameInput(null)}>取消</Button>
              <Button type="submit">保存</Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>
      {message && (
        <p
          role={failed ? "alert" : "status"}
          className={`text-sm ${failed ? "text-destructive" : "text-emerald-700 dark:text-emerald-400"}`}
        >
          {message}
        </p>
      )}
      {(() => {
        if (configuration.isPending || deployments.isPending) return <p role="status">正在读取路由配置与模型部署…</p>;
        if (configuration.isError || deployments.isError)
          return (
            <div role="alert" className="space-y-3 text-sm">
              <p>路由配置或模型清单读取失败，请重新加载。</p>
              <Button
                variant="outline"
                onClick={() => {
                  void configuration.refetch();
                  void deployments.refetch();
                }}
              >
                重新加载
              </Button>
            </div>
          );
        return (
          <>
            {editor === "code" && (
              <label className="grid gap-2 text-sm">
                路由配置片段
                <textarea
                  className="min-h-[560px] w-full rounded-md border bg-background p-4 font-mono text-sm"
                  aria-label="路由配置片段"
                  value={code ?? body.yaml_text}
                  readOnly={!editable}
                  onChange={(event) => editCode(event.target.value)}
                />
                <span className="text-xs text-muted-foreground">
                  与画布使用同一份草稿、校验及发布流程。切回画布前会校验并同步节点与备用关系。
                </span>
              </label>
            )}
            {editor === "canvas" && !lineInEditor && (
              <div className="min-w-0 space-y-4">
                <h3 className="text-sm font-semibold">全局模型路由 · 画布编排</h3>
                <GraphEditor graph={graph} change={(value) => change({ graph: value })}
                  editable={editable && !busy} strategy={settings.routing_strategy}
                  sessionAffinity={settings.session_affinity}
                  onBalanceChange={(routing_strategy, session_affinity) => change({ settings: { ...settings, routing_strategy, session_affinity } })}
                  settings={settings} onSettingsChange={(value) => change({ settings: value })}
                  instances={instances} published={publishedGlobal} runtimeStatus={runtimeStatus}
                  models={models} kind={kind} onKindChange={setKind} />
                <ConnectionControls graph={graph} change={(value) => change({ graph: value })} editable={editable && !busy} kind={kind} setKind={setKind} hideKind />
                <div className="flex flex-wrap items-start justify-between gap-4 border-t pt-4">
                  <PressureRouting accessToken={accessToken} editable={editable && !busy} strategy={configuration.data?.settings?.routing_strategy ?? defaults.routing_strategy} />
                  <Button variant="ghost" size="sm" disabled={!editable || busy || !graph.nodes.length} onClick={() => change({ graph: { nodes: [], edges: [] } })}>清空画布重新编排</Button>
                </div>
              </div>
            )}
            {!editable && <p className="text-sm text-muted-foreground">当前账号为只读权限。</p>}
            <details className="text-xs text-muted-foreground">
              <summary className="cursor-pointer">执行范围与生效方式</summary>
              <div className="mt-3 space-y-2">
                <p>
                  按线路调用名进入画布。负载均衡节点在已接入的模型节点中选择，模型组内再选择可用副本。备用连线决定调用失败或上下文超限时的切换顺序。
                </p>
                <p>
                  发布复用数据库配置与并发修订检查，无需重启网关；工作进程在新请求进入时同步，通常不超过两秒。流式输出开始后不会拼接另一个模型的回答。节点统计来自实际观测，未知状态不视为健康。
                </p>
              </div>
            </details>
            <details className="text-sm">
              <summary className="cursor-pointer">预览生成配置</summary>
              <pre className="mt-3 max-h-80 overflow-auto rounded-lg bg-muted p-4 text-xs">{body.yaml_text}</pre>
            </details>
            {configuration.data?.sync_error && (
              <p role="alert" className="text-sm text-destructive">
                {configuration.data.sync_error}
              </p>
            )}
          </>
        );
      })()}
    </section>
  );
}
