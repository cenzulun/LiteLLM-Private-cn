"use client";

import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { getProxyBaseUrl } from "@/components/networking";
import { createApiClient } from "@/lib/http/client";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { isProxyAdminRole } from "@/utils/roles";
import { createSource, Settings, Source } from "./types";

const client = createApiClient({ getBaseUrl: () => getProxyBaseUrl() ?? "" });
const fieldClass = "grid gap-2 text-sm";
const selectClass =
  "h-10 w-full rounded-md border bg-background px-3 focus-visible:outline-2 focus-visible:outline-ring";

export default function DirectConfiguration({
  accessToken,
  userRole,
  externalOpen,
  sourceKind,
}: {
  accessToken: string | null;
  userRole: string;
  externalOpen?: boolean;
  sourceKind?: "engine" | "npu";
}) {
  const [internalOpen, setOpen] = useState(false);
  const open = externalOpen ?? internalOpen;
  const [selectedId, setSelectedId] = useState("");
  const [draft, setDraft] = useState<Settings | null>(null);
  const [message, setMessage] = useState("");
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [batch, setBatch] = useState("");
  const [batchKind, setBatchKind] = useState<"npu" | "gpu">("npu");
  const [batchAuth, setBatchAuth] = useState<"password" | "key">("password");
  const [batchKey, setBatchKey] = useState("");
  const editable = isProxyAdminRole(userRole);
  const cache = useQueryClient();
  const query = useQuery({
    queryKey: ["direct-monitor-configuration", accessToken],
    enabled: open && Boolean(accessToken),
    queryFn: () => client.get<Settings>("/private/monitor/direct/configuration", { accessToken }),
    retry: false,
  });
  const deployments = useQuery({
    queryKey: ["direct-monitor-deployments", accessToken],
    enabled: open && Boolean(accessToken),
    queryFn: () =>
      client.get<{ deployments: { id: string; model: string; endpoint: string }[] }>(
        "/private/monitor/direct/deployments",
        { accessToken },
      ),
    retry: false,
  });
  const settings = draft ?? query.data ?? { sources: [], retention_days: 7, routing_enabled: false };
  const visibleSources = settings.sources.filter((source) => !sourceKind || (sourceKind === "npu" ? ["npu", "gpu"].includes(source.kind) : !["npu", "gpu"].includes(source.kind)));
  const addBatch = () => {
    const rows = batch.split(/\r?\n/).map((row) => row.trim()).filter(Boolean);
    const sources = rows.map((row) => {
      const [name, url, ssh_host_key] = row.split("|").map((field) => field.trim());
      return { ...createSource(), name, url, ssh_host_key, kind: batchKind, ssh_auth: batchAuth, ssh_credential: batchKey, interval_seconds: 30, timeout_seconds: 10 };
    });
    const addresses = [...settings.sources, ...sources].map((source) => source.url).filter((url) => url?.startsWith("ssh://"));
    if (!sources.length || !batchKey || settings.sources.length + sources.length > 100 ||
        new Set(addresses).size !== addresses.length ||
        sources.some((source) => !source.name || !source.url?.startsWith("ssh://") || !source.ssh_host_key)) {
      setFailed(true);
      setMessage("请核对每行的节点名称、SSH 地址和主机公钥，填写认证凭据，地址不得重复，采集源最多一百个。");
      return;
    }
    setDraft({ ...settings, sources: [...settings.sources, ...sources] });
    setSelectedId(sources[0].id);
    setBatch("");
    setBatchKey("");
    setFailed(false);
    setMessage(`已加入 ${sources.length} 个节点，保存采集配置后开始采集。`);
  };
  const active = visibleSources.find((source) => source.id === selectedId) ?? visibleSources[0];
  const add = () => {
    const source = { ...createSource(), kind: sourceKind ?? "engine" };
    setDraft({ ...settings, sources: [...settings.sources, source] });
    setSelectedId(source.id);
    setMessage("");
  };
  const remove = () => {
    if (!active) return;
    if (active.automatic) {
      update(active.id, { enabled: false });
      setMessage("模型自动关联的采集源已在草稿中停用，保存后生效；模型登记保持不变。");
      return;
    }
    setDraft({ ...settings, sources: settings.sources.filter((source) => source.id !== active.id) });
    setSelectedId("");
    setMessage("已从草稿移除，保存后生效。");
  };
  const update = (id: string, change: Partial<Source>) => {
    setDraft({
      ...settings,
      sources: settings.sources.map((source) => (source.id === id ? { ...source, ...change } : source)),
    });
    setMessage("");
  };
  const body = (value: Settings) => ({
    ...value,
    sources: value.sources.map(({ has_api_key: _saved, ...source }) => ({
      ...source,
      api_key: source.api_key || undefined,
      ssh_credential: source.ssh_credential || undefined,
    })),
  });
  const submit = async (source?: Source) => {
    setBusy(true);
    setMessage("");
    setFailed(false);
    try {
      if (source) {
        const result = await client.post<{ message: string; metric_count: number }>("/private/monitor/direct/test", {
          accessToken,
          body: { source: body({ ...settings, sources: [source] }).sources[0] },
        });
        setMessage(`${result.message}，发现 ${result.metric_count} 条指标序列。`);
      } else {
        await client.put("/private/monitor/direct/configuration", { accessToken, body: body(settings) });
        setDraft(null);
        await cache.invalidateQueries({
          predicate: (item) =>
            String(item.queryKey[0]).startsWith("direct-monitor") ||
            ["routing-dashboard", "private-routing-state"].includes(String(item.queryKey[0])),
        });
        setMessage("配置已保存，后台持续采集。");
      }
    } catch (error) {
      setFailed(true);
      setMessage(
        error instanceof Error && /[\u4e00-\u9fff]/.test(error.message)
          ? error.message
          : "操作失败，请检查采集地址、调用密钥、配置范围和管理员权限。",
      );
    } finally {
      setBusy(false);
    }
  };
  if (externalOpen === false) return null;
  return (
    <section className="monitor-surface space-y-4 p-5" aria-label="源采集配置">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="font-semibold">源采集配置</h2>
        </div>
        {externalOpen === undefined && (
          <Button variant="outline" onClick={() => setOpen(!open)} aria-expanded={open}>
            {open ? "收起采集配置" : "配置源采集"}
          </Button>
        )}
      </div>
      {open && query.isPending && <p role="status">正在读取采集配置…</p>}
      {open && query.isError && (
        <p role="alert">
          配置读取失败。
          <Button variant="outline" onClick={() => void query.refetch()}>
            重新读取
          </Button>
        </p>
      )}
      {open && !query.isPending && !query.isError && (
        <form
          className="space-y-6"
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <div className="flex flex-wrap items-end justify-between gap-4">
            <label className="grid min-w-0 flex-1 gap-2 text-sm">
              选择采集源
              <select
                className={selectClass}
                value={active?.id ?? ""}
                onChange={(event) => setSelectedId(event.target.value)}
              >
                {!active && <option value="">尚无采集源，请点击新增</option>}
                {visibleSources.map((source, index) => (
                  <option key={source.id} value={source.id}>
                    {source.name || `未命名采集源 ${index + 1}`}
                  </option>
                ))}
              </select>
            </label>
            <span className="pb-2 text-sm text-muted-foreground">
              共 {visibleSources.length} 个采集源 · 每次编辑一个
            </span>
          </div>
          {sourceKind === "npu" && editable && <details className="rounded-lg border p-3">
            <summary className="cursor-pointer text-sm font-medium">批量添加 SSH 节点</summary>
            <div className="mt-3 grid gap-3 md:grid-cols-2">
              <label className={fieldClass}>设备类型<select className={selectClass} value={batchKind} onChange={(event) => setBatchKind(event.target.value as "npu" | "gpu")}><option value="npu">昇腾设备</option><option value="gpu">英伟达 GPU</option></select></label>
              <label className={fieldClass}>认证方式<select className={selectClass} value={batchAuth} onChange={(event) => { setBatchAuth(event.target.value as "password" | "key"); setBatchKey(""); }}><option value="password">密码</option><option value="key">私钥</option></select></label>
              <label className={fieldClass}>节点列表（每行一个）<textarea className="min-h-24 rounded-md border bg-background p-2" value={batch} onChange={(event) => setBatch(event.target.value)} placeholder="节点名称 | ssh://账号@主机:22 | SSH 主机公钥" /></label>
              <label className={fieldClass}>{batchAuth === "key" ? "共用私钥" : "共用密码"}{batchAuth === "key" ?
                <textarea className="min-h-24 rounded-md border bg-background p-2" value={batchKey} onChange={(event) => setBatchKey(event.target.value)} /> :
                <Input type="password" autoComplete="new-password" value={batchKey} onChange={(event) => setBatchKey(event.target.value)} />}</label>
              <div><Button type="button" variant="outline" onClick={addBatch} disabled={busy}>加入采集配置</Button></div>
            </div>
          </details>}
          <details>
            <summary className="cursor-pointer text-sm font-medium">采集全局设置</summary>
            <div className="mt-4 flex flex-wrap items-center gap-5">
              {sourceKind !== "npu" && <label className="flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={settings.automatic_discovery !== false}
                  disabled={!editable || busy}
                  onChange={(event) => setDraft({ ...settings, automatic_discovery: event.target.checked })}
                />
                自动关联已登记模型的指标接口
              </label>}
              <label className={fieldClass}>
                历史保留天数
                <Input
                  type="number"
                  min={1}
                  max={30}
                  value={settings.retention_days}
                  disabled={!editable || busy}
                  onChange={(event) => setDraft({ ...settings, retention_days: Number(event.target.value) })}
                />
              </label>
              {sourceKind !== "npu" && <label className="flex max-w-xl items-start gap-2 text-sm">
                <input
                  type="checkbox"
                  className="mt-1"
                  checked={settings.routing_enabled}
                  disabled={!editable || busy}
                  onChange={(event) => setDraft({ ...settings, routing_enabled: event.target.checked })}
                />
                <span>
                  将源采集的运行与排队压力用于实例选择
                  <p className="mt-1 text-xs text-muted-foreground">
                    需绑定独立模型部署，并使用历史时延路由。数据异常或无法匹配时回退到历史时延，不影响模型调用。
                  </p>
                </span>
              </label>}
            </div>
            <p className="text-xs text-muted-foreground">配置与密钥加密存储在数据库，历史存储在持久化卷。</p>
          </details>
          {(active ? [active] : []).map((source) => (
            <fieldset className="space-y-4 border-t pt-5" key={source.id} disabled={!editable || busy}>
              <legend className="px-1 text-sm font-semibold">
                当前采集源
                {source.name ? ` · ${source.name}` : ""}
              </legend>
              <div className="grid gap-4 md:grid-cols-2">
                <label className={fieldClass}>
                  采集名称
                  <Input
                    required
                    value={source.name}
                    maxLength={80}
                    onChange={(event) => update(source.id, { name: event.target.value })}
                    placeholder={source.kind === "npu" ? "设备节点或采集服务名称" : "自定义名称，便于区分模型实例"}
                  />
                </label>
                <label className={fieldClass}>
                  指标类型
                  <select
                    className={selectClass}
                    value={source.kind}
                    disabled={sourceKind === "engine"}
                    onChange={(event) => update(source.id, { kind: event.target.value as Source["kind"] })}
                  >
                    {sourceKind !== "npu" && <option value="engine">推理引擎</option>}
                    <option value="npu">昇腾设备</option>
                    {sourceKind !== "engine" && <option value="gpu">英伟达 GPU</option>}
                    {sourceKind !== "npu" && <option value="gateway">网关指标</option>}
                  </select>
                </label>
                <label className={fieldClass}>
                  {sourceKind === "npu" ? "SSH 或指标地址" : "完整指标地址"}
                  <Input
                    required
                    type="url"
                    value={source.url}
                    onChange={(event) => update(source.id, { url: event.target.value, automatic: false })}
                    placeholder={sourceKind === "npu" ? "ssh://账号@主机:22 或 http://节点:端口/metrics" : "http://模型实例:端口/metrics"}
                  />
                  <span className="text-xs text-muted-foreground">
                    {source.automatic && "已按模型地址自动关联；修改后使用自定义指标地址。"}
                    {sourceKind === "npu" && "SSH 直接查询服务器驱动。昇腾也可填写已有设备导出器的指标地址。"}
                  </span>
                </label>
                {source.url.startsWith("ssh://") ? <>
                  <label className={fieldClass}>服务器 SSH 主机公钥<Input required value={source.ssh_host_key ?? ""} onChange={(event) => update(source.id, { ssh_host_key: event.target.value })} placeholder="ssh-ed25519 AAAA…" /></label>
                  <label className={fieldClass}>认证方式<select className={selectClass} value={source.ssh_auth ?? "password"} onChange={(event) => update(source.id, { ssh_auth: event.target.value as "password" | "key", ssh_credential: "" })}><option value="password">密码</option><option value="key">私钥</option></select></label>
                  <label className={fieldClass}>{source.ssh_auth === "key" ? "SSH 私钥" : "SSH 密码"}{source.ssh_auth === "key" ?
                    <textarea className="min-h-20 rounded-md border bg-background p-2" value={source.ssh_credential ?? ""} onChange={(event) => update(source.id, { ssh_credential: event.target.value })} placeholder={source.has_api_key ? "留空保留已保存的凭据" : ""} /> :
                    <Input type="password" autoComplete="new-password" value={source.ssh_credential ?? ""} onChange={(event) => update(source.id, { ssh_credential: event.target.value })} placeholder={source.has_api_key ? "留空保留已保存的凭据" : ""} />}</label>
                </> : <div className={fieldClass}>
                  <label htmlFor={`source-key-${source.id}`}>API Key（选填）</label>
                  <Input
                    id={`source-key-${source.id}`}
                    type="password"
                    autoComplete="new-password"
                    maxLength={4096}
                    value={source.api_key ?? ""}
                    onChange={(event) => update(source.id, { api_key: event.target.value, inherit_api_key: false })}
                    placeholder={source.has_api_key ? "已保存，留空保留" : "填写模型指标接口的密钥，无鉴权时留空"}
                  />
                  <span className="text-xs text-muted-foreground">
                    {source.inherit_api_key
                      ? "后台复用已登记模型的密钥，修改模型密钥后自动同步。"
                      : "通过 Authorization: Bearer 发送。"}
                  </span>
                  {source.deployment_id && (
                    <label className="flex items-center gap-2 text-sm">
                      <input
                        type="checkbox"
                        checked={source.inherit_api_key === true}
                        onChange={(event) =>
                          update(source.id, {
                            inherit_api_key: event.target.checked,
                            api_key: "",
                            clear_api_key: false,
                          })
                        }
                      />
                      复用模型调用密钥
                    </label>
                  )}
                </div>}
                {sourceKind !== "npu" && <label className={fieldClass}>
                  关联模型部署
                  <select
                    className={selectClass}
                    value={source.deployment_id}
                    onChange={(event) =>
                      update(source.id, {
                        deployment_id: event.target.value,
                        automatic: false,
                        inherit_api_key: Boolean(event.target.value) && source.inherit_api_key,
                      })
                    }
                  >
                    <option value="">暂不关联，仅展示监控</option>
                    {deployments.data?.deployments.map((item) => (
                      <option key={item.id} value={item.id}>
                        {item.model} · {item.endpoint} · {item.id.slice(0, 8)}
                      </option>
                    ))}
                    {source.deployment_id &&
                      !deployments.data?.deployments.some((item) => item.id === source.deployment_id) && (
                        <option value={source.deployment_id}>原部署不可用：{source.deployment_id}</option>
                      )}
                  </select>
                  <span className="text-xs text-muted-foreground">
                    同一模型的每个副本分别配置，压力用于路由前必须唯一绑定。
                  </span>
                  {deployments.isError && (
                    <span className="text-xs text-destructive">部署列表读取失败，请刷新后重新选择。</span>
                  )}
                </label>}
              </div>
              <details>
                <summary className="cursor-pointer text-sm">采集周期与高级选项</summary>
                <div className="mt-3 grid gap-4 md:grid-cols-3">
                  {sourceKind !== "npu" && <label className={fieldClass}>
                    模型标签过滤（选填）
                    <Input
                      value={source.model_name}
                      onChange={(event) => update(source.id, { model_name: event.target.value })}
                      placeholder="填写指标中 model_name 的完整原值"
                    />
                    <span className="text-xs text-muted-foreground">
                      单个指标接口包含多个模型时，用此项限定采集范围。
                    </span>
                  </label>}
                  <label className={fieldClass}>
                    采集周期（秒）
                    <Input
                      required
                      type="number"
                      min={5}
                      max={300}
                      value={source.interval_seconds}
                      onChange={(event) => update(source.id, { interval_seconds: Number(event.target.value) })}
                    />
                  </label>
                  <label className={fieldClass}>
                    连接超时（秒）
                    <Input
                      required
                      type="number"
                      min={2}
                      max={20}
                      value={source.timeout_seconds}
                      onChange={(event) => update(source.id, { timeout_seconds: Number(event.target.value) })}
                    />
                  </label>
                </div>
              </details>
              <details>
                <summary className="cursor-pointer text-sm">站内告警阈值</summary>
                {sourceKind === "npu" ? <div className="mt-3 grid gap-4 md:grid-cols-2">
                  {([
                    ["npu_utilization_threshold", "核心利用率上限（%）", 95, 100],
                    ["npu_memory_threshold", "显存占用率上限（%）", 90, 100],
                    ["npu_temperature_threshold", "芯片温度上限（摄氏度）", 85, 150],
                    ["npu_power_threshold", "单芯片功耗上限（瓦）", 400, 2000],
                  ] as const).map(([key, label, fallback, max]) => <label className={fieldClass} key={key}>{label}<Input required type="number" min={1} max={max} value={source[key] ?? fallback} onChange={(event) => update(source.id, { [key]: Number(event.target.value) })} /></label>)}
                </div> : <div className="mt-3 grid gap-4 md:grid-cols-3">
                  <label className={fieldClass}>
                    排队请求数上限
                    <Input
                      required
                      type="number"
                      min={1}
                      max={100000}
                      value={source.queue_threshold}
                      onChange={(event) => update(source.id, { queue_threshold: Number(event.target.value) })}
                    />
                  </label>
                  <label className={fieldClass}>
                    缓存占用率上限（%）
                    <Input
                      required
                      type="number"
                      min={1}
                      max={100}
                      value={source.cache_threshold}
                      onChange={(event) => update(source.id, { cache_threshold: Number(event.target.value) })}
                    />
                  </label>
                  <label className={fieldClass}>
                    首Token时延上限（秒）
                    <Input
                      required
                      type="number"
                      step="any"
                      min={0.01}
                      max={3600}
                      value={source.latency_threshold}
                      onChange={(event) => update(source.id, { latency_threshold: Number(event.target.value) })}
                    />
                  </label>
                </div>}
              </details>
              <div className="flex flex-wrap gap-4 text-sm">
                <label className="flex items-center gap-2">
                  <input
                    type="checkbox"
                    checked={source.enabled}
                    onChange={(event) => update(source.id, { enabled: event.target.checked })}
                  />
                  启用采集
                </label>
                {!source.url.startsWith("ssh://") && <label className="flex items-center gap-2">
                  <input
                    type="checkbox"
                    checked={source.verify_tls}
                    onChange={(event) => update(source.id, { verify_tls: event.target.checked })}
                  />
                  验证 TLS 证书
                </label>}
                {source.has_api_key && !source.url.startsWith("ssh://") && (
                  <label className="flex items-center gap-2">
                    <input
                      type="checkbox"
                      checked={source.clear_api_key ?? false}
                      onChange={(event) => update(source.id, { clear_api_key: event.target.checked })}
                    />
                    清除已保存密钥
                  </label>
                )}
              </div>
            </fieldset>
          ))}
          {editable ? (
            <div className="flex flex-wrap items-center gap-3 border-t pt-4" aria-label="采集配置操作">
              <Button
                type="button"
                variant="outline"
                disabled={busy || !active?.url || !active?.name}
                onClick={() => active && void submit(active)}
              >
                测试指标连接
              </Button>
              <Button type="button" variant="outline" disabled={busy || !active} onClick={remove}>
                移除采集源
              </Button>
              <Button type="button" variant="outline" disabled={busy || settings.sources.length >= 100} onClick={add}>
                新增采集源
              </Button>
              <Button type="submit" disabled={busy}>
                {busy ? "正在处理…" : "保存采集配置"}
              </Button>
            </div>
          ) : (
            <p className="text-sm text-muted-foreground">当前账号仅可查看配置，请联系平台管理员修改。</p>
          )}
          {message && (
            <p role={failed ? "alert" : "status"} className={failed ? "text-sm text-destructive" : "text-sm"}>
              {message}
            </p>
          )}
        </form>
      )}
    </section>
  );
}
