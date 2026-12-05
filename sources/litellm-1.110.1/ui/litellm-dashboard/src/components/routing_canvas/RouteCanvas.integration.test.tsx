import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, renderWithProviders, screen, testQueryClient, within } from "../../../tests/test-utils";
import RouteCanvas from "./RouteCanvas";
import { defaults, type RoutingLine } from "./graph";

let published: { revision: number; yaml_text: string; canvas?: { edges: unknown[] }; lines?: RoutingLine[] }[];
let drafts: RoutingLine[];
let live: RoutingLine[];
beforeEach(() => {
  testQueryClient.clear();
  published = [];
  drafts = [];
  live = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input);
      if (path.includes("/routing-monitor/dashboard")) return Response.json({ instances: [] });
      if (path.includes("/direct/deployments"))
        return Response.json({
          deployments: [
            { id: "qa", model: "Qwen", endpoint: "engine-a:8000" },
            { id: "gb", model: "GLM", endpoint: "engine-b:8000" },
          ],
        });
      if (path.includes("/direct/configuration"))
        return Response.json({ sources: [], routing_enabled: false, retention_days: 7 });
      if (path.includes("/direct/snapshot")) return Response.json({ sources: [], alerts: [] });
      if (path.endsWith("/private/routing/drafts")) return Response.json({ lines: drafts });
      if (path.includes("/private/routing/drafts/") && init?.method === "PUT") {
        const line: RoutingLine = JSON.parse(String(init.body));
        drafts = [...drafts.filter((item) => item.id !== line.id), line];
        return Response.json({ message: "草稿已保存" });
      }
      if (path.endsWith("/private/routing/lines")) return Response.json({ lines: [] });
      if (path.endsWith("/preview"))
        return Response.json({
          valid: true,
          lines: JSON.parse(JSON.parse(String(init?.body)).yaml_text).routing_lines ?? JSON.parse(String(init?.body)).lines ?? [],
          settings: JSON.parse(String(init?.body)).yaml_text
            ? JSON.parse(JSON.parse(String(init?.body)).yaml_text).router_settings
            : defaults,
          message: "编排校验通过，尚未发布",
        });
      if (init?.method === "PUT") {
        const request = JSON.parse(String(init.body));
        published.push(request);
        live = request.lines ?? [];
        drafts = drafts.filter((line) => !live.some((item) => item.id === line.id));
        return Response.json({ revision: 4, message: "已发布，无需重启", sync_error: null });
      }
      return Response.json({
        revision: 3 + published.length,
        lines: live,
        applied_revision: 3,
        settings: defaults,
        canvas: null,
        previous_available: true,
        sync_error: null,
      });
    }),
  );
});
afterEach(() => vi.unstubAllGlobals());

const globalRow = () => within(screen.getByRole("row", { name: "全局模型路由" }));
const lineRow = (name: string) => within(screen.getByRole("button", { name, exact: true }).closest("tr")!);
const editNew = (name: string, id: string, models: string[]) => {
  fireEvent.click(screen.getByRole("button", { name: "新建线路" }));
  const editor = within(screen.getByRole("dialog", { name: "新建线路" }));
  fireEvent.change(editor.getByLabelText("线路名称"), { target: { value: name } });
  fireEvent.change(editor.getByLabelText("线路调用名"), { target: { value: id } });
  for (const model of models) fireEvent.change(editor.getByLabelText("添加模型节点"), { target: { value: model } });
  return editor;
};
const saveDraft = async (editor: ReturnType<typeof within>) => {
  fireEvent.click(editor.getByRole("button", { name: "保存", exact: true }));
  expect(await screen.findByText(/已保存线路与画布草稿/)).toBeVisible();
};
const publishRow = async (row: ReturnType<typeof within>) => {
  fireEvent.click(row.getByRole("button", { name: "校验编排" }));
  expect(await screen.findByText("编排校验通过，尚未发布")).toBeVisible();
  fireEvent.click(row.getByRole("button", { name: "发布并生效" }));
  expect(await screen.findByText("已发布，无需重启")).toBeVisible();
};

describe("路由画布执行配置", () => {
  it("全局调用名可以保存到草稿并使用行内操作发布", async () => {
    renderWithProviders(<RouteCanvas accessToken="test" userRole="Admin" />);
    await screen.findByRole("heading", { name: "全局模型路由 · 画布编排" });
    fireEvent.click(globalRow().getByRole("button", { name: "编辑全局模型路由" }));
    const dialog = within(screen.getByRole("dialog", { name: "编辑全局模型路由" }));
    fireEvent.change(dialog.getByLabelText("线路调用名"), { target: { value: "Qwen.Global-v2" } });
    fireEvent.click(dialog.getByRole("button", { name: "保存" }));
    expect(globalRow().getByText("Qwen.Global-v2")).toBeVisible();
    expect(published).toHaveLength(0);
    await publishRow(globalRow());
    expect(JSON.parse(published[0].yaml_text).router_settings.global_route_name).toBe("Qwen.Global-v2");
  });

  it("新建弹窗需要至少一个均衡节点，取消不会新增线路", async () => {
    renderWithProviders(<RouteCanvas accessToken="test" userRole="Admin" />);
    await screen.findByLabelText("路由画布");
    const editor = editNew("空线路", "empty-line", []);
    fireEvent.click(editor.getByRole("button", { name: "保存", exact: true }));
    expect(editor.getByRole("alert")).toHaveTextContent("请在下方画布接入至少一个参与负载均衡的模型节点");
    fireEvent.click(editor.getByRole("button", { name: "取消", exact: true }));
    expect(screen.getByRole("row", { name: "全局模型路由" })).toBeVisible();
    expect(drafts).toHaveLength(0);
  });
  it("连线编译为真实备用映射，校验不会发布且修改使校验失效", async () => {
    renderWithProviders(<RouteCanvas accessToken="test" userRole="Admin" />);
    const canvas = await screen.findByLabelText("路由画布");
    const starts = within(canvas).getAllByRole("button", { name: "连接备用" });
    fireEvent.click(starts[0]);
    fireEvent.click(within(canvas).getAllByRole("button", { name: "接入此处" })[1]);
    fireEvent.click(globalRow().getByRole("button", { name: "校验编排" }));
    expect(await screen.findByText("编排校验通过，尚未发布")).toBeVisible();
    expect(published).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "配置请求入口" }));
    fireEvent.change(screen.getByLabelText("请求超时（秒）"), { target: { value: "120" } });
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "保存节点配置" }));
    expect(globalRow().getByRole("button", { name: "发布并生效" })).toBeDisabled();
    fireEvent.click(globalRow().getByRole("button", { name: "校验编排" }));
    expect(await screen.findByText("编排校验通过，尚未发布")).toBeVisible();
    fireEvent.click(globalRow().getByRole("button", { name: "发布并生效" }));
    expect(await screen.findByText("已发布，无需重启")).toBeVisible();
    expect(published[0].revision).toBe(3);
    expect(JSON.parse(published[0].yaml_text).router_settings).toEqual(
      expect.objectContaining({ timeout: 120, fallbacks: [{ Qwen: ["GLM"] }] }),
    );
    expect(published[0].canvas?.edges).toHaveLength(1);
  });
  it("只读账户不能连线或发布", async () => {
    renderWithProviders(<RouteCanvas accessToken="test" userRole="Admin Viewer" />);
    const canvas = await screen.findByLabelText("路由画布");
    expect(within(canvas).getAllByRole("button", { name: "连接备用" })[0]).toBeDisabled();
    expect(globalRow().getByRole("button", { name: "发布并生效" })).toBeDisabled();
  });
  it("允许同模型在不同节点重复使用，节点身份和连线保持独立", async () => {
    renderWithProviders(<RouteCanvas accessToken="test" userRole="Admin" />);
    const canvas = await screen.findByLabelText("路由画布");
    fireEvent.click(within(canvas).getByRole("button", { name: "配置节点 Qwen" }));
    const editor = within(screen.getByRole("dialog", { name: "Qwen · 节点参数" }));
    fireEvent.change(editor.getByLabelText("节点模型"), { target: { value: "GLM" } });
    fireEvent.click(editor.getByRole("button", { name: "保存节点配置" }));
    expect(within(canvas).getAllByLabelText("模型节点 GLM")).toHaveLength(2);
    expect(within(canvas).queryByLabelText("模型节点 Qwen")).not.toBeInTheDocument();
    fireEvent.click(within(canvas).getAllByRole("button", { name: "连接备用" })[0]);
    fireEvent.click(within(canvas).getAllByRole("button", { name: "接入此处" })[1]);
    fireEvent.click(globalRow().getByRole("button", { name: "校验编排" }));
    expect(await screen.findByText("编排校验通过，尚未发布")).toBeVisible();
    fireEvent.click(globalRow().getByRole("button", { name: "发布并生效" }));
    expect(await screen.findByText("已发布，无需重启")).toBeVisible();
    expect(JSON.parse(published[0].yaml_text).router_settings.fallbacks).toEqual(
      [],
    );
  });
  it("移除后可新增模型节点，高级配置修改同步到画布参数", async () => {
    renderWithProviders(<RouteCanvas accessToken="test" userRole="Admin" />);
    await screen.findByLabelText("路由画布");
    fireEvent.click(screen.getByRole("button", { name: "删除节点 GLM" }));
    expect(screen.queryByLabelText("模型节点 GLM")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "自定义添加节点" }));
    fireEvent.change(screen.getByLabelText("新增节点模型"), { target: { value: "GLM" } });
    fireEvent.click(screen.getByRole("button", { name: "添加节点", exact: true }));
    expect(screen.getByLabelText("模型节点 GLM")).toBeVisible();
    fireEvent.click(screen.getByRole("tab", { name: "高级配置文件编辑" }));
    fireEvent.change(screen.getByLabelText("路由配置片段"), {
      target: {
        value: JSON.stringify({ router_settings: { ...defaults, timeout: 245, fallbacks: [{ Qwen: ["GLM"] }] } }),
      },
    });
    fireEvent.click(screen.getByRole("tab", { name: "画布编排" }));
    await screen.findByLabelText("路由画布");
    fireEvent.click(screen.getByRole("button", { name: "配置请求入口" }));
    expect(screen.getByLabelText("请求超时（秒）")).toHaveValue(245);
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "保存节点配置" }));
    fireEvent.click(globalRow().getByRole("button", { name: "校验编排" }));
    expect(await screen.findByText("编排校验通过，尚未发布")).toBeVisible();
    fireEvent.click(globalRow().getByRole("button", { name: "发布并生效" }));
    expect(await screen.findByText("已发布，无需重启")).toBeVisible();
    expect(JSON.parse(published[0].yaml_text).router_settings.fallbacks).toEqual([{ Qwen: ["GLM"] }]);
  });
  it("创建多模型线路后发布为可授权的独立线路调用名", async () => {
    renderWithProviders(<RouteCanvas accessToken="test" userRole="Admin" />);
    await screen.findByLabelText("路由画布");
    const editor = editNew("Qwen 专用线路", "Qwen3.5-Special", ["Qwen", "GLM"]);
    fireEvent.click(screen.getByRole("button", { name: "配置负载均衡" }));
    const balance = within(screen.getByRole("dialog", { name: "负载均衡参数" }));
    expect(balance.getByRole("switch", { name: "会话亲和" })).not.toBeChecked();
    fireEvent.click(balance.getByRole("switch", { name: "会话亲和" }));
    fireEvent.change(balance.getByLabelText("负载均衡策略"), { target: { value: "smart-load-balance" } });
    fireEvent.click(balance.getByRole("button", { name: "保存节点配置" }));
    await saveDraft(editor);
    expect(published).toHaveLength(0);
    const row = lineRow("Qwen 专用线路");
    expect(row.getByRole("button", { name: "Qwen 专用线路", pressed: true })).toBeVisible();
    expect(row.getAllByRole("button").slice(1).map((button) => button.textContent)).toEqual(
      ["编辑", "校验编排", "发布并生效", "回退上一版", "删除"],
    );
    await publishRow(row);
    expect(screen.getByRole("heading", { name: "Qwen 专用线路 · 画布编排" })).toBeVisible();
    fireEvent.click(globalRow().getByRole("button", { name: "全局模型路由", exact: true }));
    expect(screen.getByRole("heading", { name: "全局模型路由 · 画布编排" })).toBeVisible();
    fireEvent.click(row.getByText("Qwen3.5-Special", { selector: "td" }));
    expect(screen.getByRole("heading", { name: "Qwen 专用线路 · 画布编排" })).toBeVisible();
    expect(published[0].lines).toEqual([
      expect.objectContaining({
        id: "Qwen3.5-Special",
        routing_strategy: "smart-load-balance",
        session_affinity: true,
        name: "Qwen 专用线路",
        canvas: expect.objectContaining({ nodes: expect.arrayContaining([
          expect.objectContaining({ model: "Qwen", mode: "balanced" }),
          expect.objectContaining({ model: "GLM", mode: "balanced" }),
        ]) }),
      }),
    ]);
  });
  it("允许多条独立线路复用同一个模型组", async () => {
    renderWithProviders(<RouteCanvas accessToken="test" userRole="Admin" />);
    await screen.findByLabelText("路由画布");
    await saveDraft(editNew("线路一", "line-one", ["Qwen"]));
    await saveDraft(editNew("线路二", "line-two", ["Qwen"]));
    await publishRow(lineRow("线路一"));
    expect(published[0].lines?.map((line) => line.id)).toEqual(["line-one"]);
    expect(drafts.map((line) => line.id)).toEqual(["line-two"]);
    await publishRow(lineRow("线路二"));
    expect(published[1].lines?.map((line) => line.id)).toEqual(["line-one", "line-two"]);
  });
  it("支持设置节点参与模式、超时、并发上限和备用连线", async () => {
    renderWithProviders(<RouteCanvas accessToken="test" userRole="Admin" />);
    await screen.findByLabelText("路由画布");
    const editor = editNew("Qwen 节点策略", "qwen-node-policy", ["Qwen", "GLM"]);
    const lineEditor = within(screen.getByLabelText("路由线路管理"));
    fireEvent.click(lineEditor.getByRole("button", { name: "配置节点 GLM" }));
    const node = within(screen.getByRole("dialog", { name: "GLM · 节点参数" }));
    fireEvent.change(node.getByLabelText("节点模式"), { target: { value: "backup" } });
    fireEvent.change(node.getByLabelText("请求超时（秒）"), { target: { value: "120" } });
    fireEvent.change(node.getByLabelText("副本最大并发请求数"), { target: { value: "8" } });
    fireEvent.click(node.getByRole("button", { name: "保存节点配置" }));
    fireEvent.click(within(lineEditor.getByLabelText("模型节点 Qwen")).getByRole("button", { name: "连接备用" }));
    fireEvent.click(within(lineEditor.getByLabelText("模型节点 GLM")).getByRole("button", { name: "接入此处" }));
    await saveDraft(editor);
    await publishRow(lineRow("Qwen 节点策略"));
    const [source, backup] = published[0].lines![0].canvas.nodes;
    expect(backup).toMatchObject({ model: "GLM", mode: "backup", timeout_seconds: 120, max_parallel_requests: 8 });
    expect(JSON.parse(published[0].yaml_text).router_settings.fallbacks).toContainEqual({
      [`qwen-node-policy__${source.id}`]: [`qwen-node-policy__${backup.id}`],
    });
  });
  it("取消线路编辑会恢复节点草稿", async () => {
    renderWithProviders(<RouteCanvas accessToken="test" userRole="Admin" />);
    await screen.findByLabelText("路由画布");
    await saveDraft(editNew("取消编辑验收", "cancel-edit-line", ["Qwen"]));
    fireEvent.click(screen.getByRole("button", { name: "编辑线路 取消编辑验收" }));
    fireEvent.click(screen.getByRole("button", { name: "删除节点 Qwen" }));
    expect(screen.queryByLabelText("模型节点 Qwen")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "取消", exact: true }));
    fireEvent.click(screen.getByRole("button", { name: "编辑线路 取消编辑验收" }));
    expect(screen.getByLabelText("模型节点 Qwen")).toBeVisible();
  });
  it("独立线路与高级编辑互相切换，不将内部调用名加入全局画布", async () => {
    renderWithProviders(<RouteCanvas accessToken="test" userRole="Admin" />);
    await screen.findByLabelText("路由画布");
    await saveDraft(editNew("往返编辑线路", "round-trip", ["Qwen"]));
    await publishRow(lineRow("往返编辑线路"));
    await screen.findByRole("button", { name: "往返编辑线路", exact: true });
    fireEvent.click(screen.getByRole("tab", { name: "高级配置文件编辑" }));
    const document = JSON.parse((screen.getByLabelText("路由配置片段") as HTMLTextAreaElement).value);
    expect(document.routing_lines[0].id).toBe("round-trip");
    document.routing_lines[0].name = "代码修改线路";
    document.router_settings.timeout = 123;
    fireEvent.change(screen.getByLabelText("路由配置片段"), { target: { value: JSON.stringify(document) } });
    fireEvent.click(screen.getByRole("tab", { name: "画布编排" }));
    expect(await screen.findByRole("button", { name: "代码修改线路", exact: true })).toBeVisible();
    fireEvent.click(globalRow().getByRole("button", { name: "全局模型路由", exact: true }));
    fireEvent.click(screen.getByRole("button", { name: "配置请求入口" }));
    expect(screen.getByLabelText("请求超时（秒）")).toHaveValue(123);
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "保存节点配置" }));
    expect(within(screen.getByLabelText("路由画布")).queryByLabelText("模型节点 round-trip")).not.toBeInTheDocument();
    await publishRow(lineRow("代码修改线路"));
    expect(published[1].lines?.[0].name).toBe("代码修改线路");
  });

});
