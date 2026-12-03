import { beforeEach, afterEach, it, expect, vi } from "vitest";
import { useState } from "react";
import { fireEvent, renderWithProviders, screen, testQueryClient } from "../../../tests/test-utils";
import RoutingLineSelect from "./RoutingLineSelect";

beforeEach(() => {
  testQueryClient.clear();
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ lines: [{ id: 'qwen-line', name: 'Qwen 专用线路' }] })));
});
afterEach(() => vi.unstubAllGlobals());

it('单击线路输入框直接打开选项，授权线路时保留普通模型授权', async () => {
  function Editor() {
    const [models, setModels] = useState(['Qwen']);
    return <><RoutingLineSelect accessToken="test-only" value={models} onChange={setModels} /><output aria-label="授权结果">{models.join(',')}</output></>;
  }
  renderWithProviders(<Editor />);
  fireEvent.click(await screen.findByPlaceholderText('选择路由线路'));
  fireEvent.click(await screen.findByRole('option', { name: /Qwen 专用线路/ }));
  expect(screen.getByLabelText('授权结果')).toHaveTextContent('Qwen,qwen-line');
  expect(screen.getByText('Qwen 专用线路')).toBeVisible();
});
