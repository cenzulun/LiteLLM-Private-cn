"use client";
import { Button } from "@/components/ui/button";
import type { Graph, GraphEdge } from "./graph";

export default function ConnectionControls({
  graph,
  change,
  editable,
  kind,
  setKind,
  hideKind = false,
}: {
  graph: Graph;
  change: (graph: Graph) => void;
  editable: boolean;
  kind: GraphEdge["kind"];
  setKind: (kind: GraphEdge["kind"]) => void;
  hideKind?: boolean;
}) {
  return (
    <div className="space-y-3" aria-label="连接设置">
      {!hideKind && <label className="grid gap-2 text-sm font-medium">
        连接类型
        <select
          className="monitor-select w-full"
          value={kind}
          disabled={!editable}
          onChange={(event) => setKind(event.target.value as GraphEdge["kind"])}
        >
          <option value="fallback">调用失败后切换</option>
          <option value="context">上下文超限后切换</option>
        </select>
      </label>}
      <details className="text-sm">
        <summary className="cursor-pointer text-primary">连接关系与优先级（{graph.edges.length}）</summary>
        <div className="mt-3 max-h-64 space-y-3 overflow-auto">
          {!graph.edges.length && <p className="text-xs text-muted-foreground">暂无备用连接</p>}
          {graph.edges.map((edge, index) => (
            <div key={`${edge.source}-${edge.target}-${edge.kind}`} className="space-y-2 rounded-md bg-muted p-3">
              <p className="break-words text-xs">
                {graph.nodes.find((node) => node.id === edge.source)?.model} →{" "}
                {graph.nodes.find((node) => node.id === edge.target)?.model}
              </p>
              <p className="text-xs text-muted-foreground">
                {edge.kind === "fallback" ? "调用失败" : "上下文超限"} · 顺序{" "}
                {
                  graph.edges
                    .slice(0, index + 1)
                    .filter((item) => item.source === edge.source && item.kind === edge.kind).length
                }
              </p>
              <div className="flex flex-wrap gap-1">
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={
                    !editable ||
                    !graph.edges.slice(0, index).some((item) => item.source === edge.source && item.kind === edge.kind)
                  }
                  onClick={() => {
                    const previous = graph.edges
                      .slice(0, index)
                      .reduce(
                        (last, item, i) => (item.source === edge.source && item.kind === edge.kind ? i : last),
                        -1,
                      );
                    change({
                      ...graph,
                      edges: graph.edges.map((item, i) => {
                        if (i === previous) return edge;
                        return i === index ? graph.edges[previous] : item;
                      }),
                    });
                  }}
                >
                  上移
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={!editable}
                  onClick={() => change({ ...graph, edges: graph.edges.filter((_, i) => i !== index) })}
                >
                  移除连接
                </Button>
              </div>
            </div>
          ))}
        </div>
      </details>
    </div>
  );
}
