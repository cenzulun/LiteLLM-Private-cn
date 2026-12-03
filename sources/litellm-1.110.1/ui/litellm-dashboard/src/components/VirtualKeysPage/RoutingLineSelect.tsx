"use client";

import { useQuery } from "@tanstack/react-query";
import { getPrivateRoutingLinesCall } from "@/components/networking";
import { MultiSelect } from "@/components/shared/MultiSelect";
import { Button } from "@/components/ui/button";

export default function RoutingLineSelect({ accessToken, value, onChange, disabled = false }: {
  accessToken: string | null;
  value: string[];
  onChange: (value: string[]) => void;
  disabled?: boolean;
}) {
  const query = useQuery({
    queryKey: ["private-routing-lines", accessToken],
    queryFn: () => getPrivateRoutingLinesCall(accessToken!),
    enabled: Boolean(accessToken),
    staleTime: 0,
  });
  const lines = query.data?.lines ?? [];
  const identifiers = new Set(lines.map((line) => line.id));
  const selected = value.filter((name) => identifiers.has(name));
  return <section className="space-y-2" aria-label="路由线路授权">
      <label htmlFor="key-routing-lines" className="text-sm font-medium">路由线路</label>
      {query.isError ? <p role="alert" className="text-sm text-destructive">线路读取失败。<Button type="button" variant="link" onClick={() => void query.refetch()}>重试</Button></p> : <MultiSelect id="key-routing-lines" loading={query.isPending} disabled={disabled || query.isPending} placeholder="选择路由线路" emptyText="尚无已发布的路由线路" options={lines.map((line) => ({ value: line.id, label: line.name, description: line.id }))} value={selected} onValueChange={(chosen) => onChange([...value.filter((name) => !identifiers.has(name) && !["all-team-models", "all-proxy-models"].includes(name)), ...chosen])} />}
      <p className="text-xs text-muted-foreground">每项授权对应一条完整线路。客户端在模型字段填写线路调用名。<a className="ml-2 text-primary underline" href="/ui/router-settings/">配置路由线路</a></p>
  </section>;
}
