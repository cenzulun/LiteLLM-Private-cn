import { describe, it, expect } from "vitest";
import { anchorCenters, arrangeGraph, compileGraph, connectionError, defaults, displayLayout, graphFromSettings, modelCardHeight, nextNodePosition, visibleNodePosition } from "./graph";
describe("路由画布编译", () => {
  it('新增节点不会遮挡已经移动过的入口或负载均衡节点', () => {
    const layout = { entry: { x: 800, y: 600 }, balance: { x: 1100, y: 600 } };
    const point = visibleNodePosition({ nodes: [], edges: [], layout }, { x: 1000, y: 650 });
    for (const anchor of Object.values(layout)) {
      expect(point.x + 240 <= anchor.x || anchor.x + 200 <= point.x || point.y + 380 <= anchor.y || anchor.y + 220 <= point.y).toBe(true);
    }
  });
  it('新增节点优先使用当前视野附近的空位，不跟随远处节点落到底部', () => {
    const graph={nodes:[{id:'far',model:'Qwen',x:500,y:9000}],edges:[]};
    const point=visibleNodePosition(graph,{x:700,y:200});
    expect(point.y).toBe(200);
    expect(point.x).toBeGreaterThanOrEqual(0);
  });
  it("整理十四个高度不同的重叠节点后，每对节点均有间隔", () => {
    const nodes = Array.from({ length: 14 }, (_, index) => ({ id: String(index), model: `Qwen-长名称模型-${index}`, x: 440, y: 40 }));
    const sizes = nodes.map((_, index) => ({ width: 240, height: 200 + index * 15 }));
    const arranged = arrangeGraph({ nodes, edges: [] }, sizes);
    for (const [i, a] of arranged.nodes.entries()) for (const [j, b] of arranged.nodes.entries()) {
      if (i >= j) continue;
      expect(a.x + sizes[i].width <= b.x || b.x + sizes[j].width <= a.x || a.y + sizes[i].height <= b.y || b.y + sizes[j].height <= a.y).toBe(true);
    }
  });
  it("同层节点竖向对齐，备用层位于下一列", () => {
    const graph=graphFromSettings({...defaults,fallbacks:[{Qwen:['GLM']},{GLM:['Kimi']}]},['Qwen','DeepSeek','GLM','Kimi']);
    const byName=Object.fromEntries(graph.nodes.map(node=>[node.model,node]));
    expect(byName.Qwen.x).toBe(byName.DeepSeek.x);
    expect(byName.GLM.x).toBeGreaterThan(byName.Qwen.x);
    expect(byName.Kimi.x).toBeGreaterThan(byName.GLM.x);
  });
  it("已保存画布的第一级和第二级在全部直连模型间居中", () => {
    const graph = graphFromSettings(defaults, ["Qwen", "GLM", "Kimi"]);
    const layout = displayLayout(graph);
    const middle = (graph.nodes[0].y + graph.nodes[2].y + modelCardHeight) / 2;
    expect(layout.entry.y + anchorCenters.entry).toBe(middle);
    expect(layout.balance.y + anchorCenters.balance).toBe(middle);
    const custom = { ...layout, entry: { ...layout.entry, y: 200 } };
    const stored = { ...graph, layout: custom, nodes: graph.nodes.map((node, index) => ({ ...node, x: node.x + index })) };
    expect(displayLayout(stored, new Map([[stored.nodes[2].id, modelCardHeight + 20]]))).toEqual({
      entry: { x: custom.entry.x, y: middle + 10 - anchorCenters.entry },
      balance: { x: custom.balance.x, y: middle + 10 - anchorCenters.balance },
    });
  });
  it("移除中间节点后新增位置不会覆盖已有节点", () => {
    const original=graphFromSettings(defaults,["Qwen","GLM","Kimi"]);
    const graph={...original,nodes:original.nodes.filter(node=>node.model!=="GLM")};
    const position=nextNodePosition(graph);
    expect(graph.nodes.some(node=>node.x===position.x&&node.y===position.y)).toBe(false);
  });
  it("默认布局为模型卡片保留足够间距", () => {
    const graph = graphFromSettings(defaults, ["Qwen", "GLM", "Kimi", "DeepSeek"]);
    expect(graph.nodes[0].y).toBe(40);
    expect(graph.nodes[3].y - graph.nodes[0].y).toBeGreaterThanOrEqual(240);
    expect(graph.nodes[1].x).toBe(graph.nodes[0].x);
    expect(graph.nodes[1].y).toBeGreaterThan(graph.nodes[0].y);
  });
  it("保留两类备用映射及备用优先级", () => {
    const settings = {
      ...defaults,
      fallbacks: [{ Qwen: ["GLM", "Kimi"] }],
      context_window_fallbacks: [{ Qwen: ["Kimi"] }],
    };
    const graph = graphFromSettings(settings, ["Qwen", "GLM", "Kimi"]);
    expect(compileGraph(graph, settings)).toEqual(settings);
  });
  it("将每条独立线路的备用连线合并进网关可执行配置", () => {
    const line = {
      id: "qwen-line",
      name: "Qwen 线路",
      routing_strategy: "least-busy",
      canvas: graphFromSettings({ ...defaults, fallbacks: [{ Qwen: ["GLM"] }] }, ["Qwen", "GLM"]),
    };
    expect(compileGraph({ nodes: [], edges: [] }, defaults, [line]).fallbacks).toEqual([
      { "qwen-line": ["qwen-line__model-0", "qwen-line__model-1"] },
      { "qwen-line__model-0": ["qwen-line__model-1"] },
    ]);
  });
  it("拒绝跨类型循环与重复连接", () => {
    const graph = graphFromSettings({ ...defaults, fallbacks: [{ Qwen: ["GLM"] }] }, ["Qwen", "GLM"]);
    const [a, b] = graph.nodes;
    expect(connectionError(graph, { source: b.id, target: a.id, kind: "context" })).toContain("循环");
    expect(connectionError(graph, { source: a.id, target: b.id, kind: "fallback" })).toContain("已存在");
  });
});
