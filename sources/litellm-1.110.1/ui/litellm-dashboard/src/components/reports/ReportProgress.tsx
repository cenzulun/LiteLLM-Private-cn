"use client";

import { useEffect, useState } from "react";
import { getProxyBaseUrl } from "@/components/networking";
import { createApiClient } from "@/lib/http/client";

const client = createApiClient({ getBaseUrl: () => getProxyBaseUrl() });
const stages: Record<string, string> = {
  collecting: "正在汇总监控指标",
  analyzing: "正在生成分析",
  continuing: "正在精简上下文并续写报告",
  rendering: "正在排版并保存报告",
};
type Progress = { status: string; stage?: string; text?: string };

export default function ReportProgress({ id, accessToken, onFinish }: {
  id: string;
  accessToken: string | null;
  onFinish: () => void;
}) {
  const [progress, setProgress] = useState<Progress>();
  const [disconnected, setDisconnected] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    async function follow() {
      const stream = await client.getStream(`/private/reports/${id}/progress`, {
        accessToken, signal, headers: { Accept: "text/event-stream" },
      });
      const reader = stream.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      try {
        for (;;) {
          const chunk = await reader.read();
          if (chunk.done || signal.aborted) break;
          buffer += decoder.decode(chunk.value, { stream: true });
          let end = buffer.indexOf("\n\n");
          while (end !== -1) {
            const frame = buffer.slice(0, end);
            buffer = buffer.slice(end + 2);
            end = buffer.indexOf("\n\n");
            if (!frame.startsWith("data: ")) continue;
            const update: Progress = JSON.parse(frame.slice(6));
            setProgress(update);
            if (update.status === "completed" || update.status === "failed") {
              onFinish();
              return;
            }
          }
        }
        if (!signal.aborted) setDisconnected(true);
      } finally {
        await reader.cancel().catch(() => undefined);
        reader.releaseLock();
      }
    }
    void follow().catch(() => { if (!signal.aborted) setDisconnected(true); });
    return () => controller.abort();
  }, [id, accessToken, onFinish]);

  const stage = progress?.stage ? stages[progress.stage] : undefined;
  return (
    <section className="min-h-0 flex-1 space-y-3 overflow-auto p-4" aria-label="报告生成预览">
      <p role="status" className="text-sm font-medium">{stage ?? "等待后台生成报告"}</p>
      {disconnected && <p className="text-sm text-muted-foreground">实时预览已断开，任务状态会继续更新。</p>}
      {progress?.text && <div className="whitespace-pre-wrap break-words rounded-lg border bg-muted/40 p-4 text-sm leading-relaxed">
        {progress.text}
      </div>}
    </section>
  );
}
