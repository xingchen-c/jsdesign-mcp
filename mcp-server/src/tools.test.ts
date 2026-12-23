import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  CURRENT_PAGE_NODE_ID,
  handleToolCall,
  toolDefinitions,
} from './tools.js';
import { DesignStore } from './store.js';
import { PluginBridge } from './bridge.js';
import type { DesignPayload } from './types.js';

const payload: DesignPayload = {
  meta: { exportedAt: '2026-07-29T00:00:00.000Z', pageName: 'Home' },
  tokens: {
    colors: ['#000000'],
    fontSizes: [14],
    fontFamilies: ['Arial'],
    radii: [],
    spacings: [8],
  },
  root: {
    id: '1:1',
    name: 'Card',
    type: 'FRAME',
    box: { x: 0, y: 0, w: 100, h: 100 },
    children: [
      {
        id: '1:2',
        name: 'Label',
        type: 'TEXT',
        box: { x: 0, y: 0, w: 40, h: 20 },
        text: { characters: 'Hi', fontSize: 14 },
        children: [],
      },
    ],
  },
};

describe('MCP tools', () => {
  let tmp: string;
  let store: DesignStore;
  let bridge: PluginBridge;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jsdesign-tools-'));
    store = new DesignStore(tmp);
    bridge = new PluginBridge();
  });

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('lists primary url tool', () => {
    assert.ok(toolDefinitions.some((t) => t.name === 'get_node_by_url'));
    assert.ok(toolDefinitions.some((t) => t.name === 'get_current_page'));
    assert.ok(toolDefinitions.some((t) => t.name === 'get_plugin_status'));
    assert.ok(toolDefinitions.some((t) => t.name === 'list_assets'));
    assert.ok(toolDefinitions.some((t) => t.name === 'export_assets'));
  });

  it('export_assets 需要 ids 或 refs', async () => {
    const result = await handleToolCall('export_assets', {}, { store, bridge });
    assert.match(result.content[0].text, /请提供 ids/);
  });

  it('export_assets 在插件未连接时给出提示', async () => {
    const result = await handleToolCall(
      'export_assets',
      { ids: ['1:2'] },
      { store, bridge }
    );
    assert.match(result.content[0].text, /未连接/);
  });

  it('export_assets 返回落盘清单和未导出项的具体原因', async () => {
    const item = {
      nodeId: '1:2',
      nodeName: 'Label',
      field: 'slice' as const,
      key: '1:2',
      path: path.join(tmp, 'assets', 'Label-abc.svg'),
      mimeType: 'image/svg+xml',
      byteLength: 42,
    };
    const skipped = [{ key: '1:3', reason: '宿主节点查找失败 [HOST_NODE_LOOKUP_FAILED]' }];
    bridge.fetchAssets = async () => ({ items: [item], skipped });
    const result = await handleToolCall(
      'export_assets',
      { ids: ['1:2', '1:3'] },
      { store, bridge }
    );
    const parsed = JSON.parse(result.content[0].text);
    assert.equal(parsed.count, 1);
    assert.equal(parsed.assets[0].path, item.path);
    assert.deepEqual(parsed.skipped, skipped);
  });

  it('export_assets 对已落盘的图片 ref 直接复用磁盘，不往返插件', async () => {
    store.set(payload);
    const file = path.join(tmp, 'assets', 'Cached-abc.png');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, Buffer.from('x'));
    store.attachAsset({
      nodeId: '1:2',
      nodeName: 'Photo',
      field: 'image',
      key: 'hash-cached',
      ref: 'hash-cached',
      path: file,
      mimeType: 'image/png',
    });

    let called = 0;
    bridge.fetchAssets = async () => {
      called += 1;
      return { items: [], skipped: [] };
    };
    const result = await handleToolCall(
      'export_assets',
      { refs: ['hash-cached'] },
      { store, bridge }
    );
    const parsed = JSON.parse(result.content[0].text);
    assert.equal(called, 0);
    assert.equal(parsed.cached, true);
    assert.equal(parsed.count, 1);
  });

  it('prompts when no cached data', async () => {
    const result = await handleToolCall('get_selection_overview', {}, {
      store,
      bridge,
    });
    assert.match(result.content[0].text, /get_node_by_url/);
  });

  it('returns overview from cache', async () => {
    store.set(payload);
    const result = await handleToolCall('get_selection_overview', {}, {
      store,
      bridge,
    });
    const parsed = JSON.parse(result.content[0].text);
    assert.equal(parsed.root.name, 'Card');
  });

  it('get_node by name from cache', async () => {
    store.set(payload);
    const result = await handleToolCall(
      'get_node',
      { name: 'Label' },
      { store, bridge }
    );
    const parsed = JSON.parse(result.content[0].text);
    assert.equal(parsed.text.characters, 'Hi');
  });

  it('get_node_by_url fails when plugin disconnected', async () => {
    const result = await handleToolCall(
      'get_node_by_url',
      {
        url: 'https://js.design/f/tFH0Pj?p=jku4Hd4Ps7&mode=design&linkelement=82-2142',
      },
      { store, bridge }
    );
    assert.match(result.content[0].text, /未连接/);
  });

  it('get_current_page requests a shallow current-page export', async () => {
    let requestedNodeId = '';
    let requestedMaxDepth: number | undefined;
    bridge.fetchNode = async (nodeId: string, meta) => {
      requestedNodeId = nodeId;
      requestedMaxDepth = meta?.maxDepth;
      return payload;
    };

    const result = await handleToolCall('get_current_page', {}, {
      store,
      bridge,
    });
    const parsed = JSON.parse(result.content[0].text);

    assert.equal(requestedNodeId, CURRENT_PAGE_NODE_ID);
    assert.equal(requestedMaxDepth, 1);
    assert.equal(parsed.source, 'current-page');
    assert.equal(parsed.root.name, 'Card');
  });

  it('rejects bad url', async () => {
    const result = await handleToolCall(
      'get_node_by_url',
      { url: 'https://js.design/f/tFH0Pj' },
      { store, bridge }
    );
    assert.match(result.content[0].text, /无法解析/);
  });

  it('根深度 0 传到插件，未展开容器不报告为 0 个子节点', async () => {
    let depth: number | undefined;
    bridge.fetchNode = async (_, meta) => {
      depth = meta?.maxDepth;
      return {
        ...payload,
        root: { ...payload.root, children: [], childrenOmitted: true },
      };
    };
    const result = await handleToolCall('get_node_by_url', {
      url: '1:1', maxDepth: 0, detail: 'full',
    }, { store, bridge });
    const { root, overview } = JSON.parse(result.content[0].text);
    assert.equal(depth, 0);
    assert.equal(root.childrenOmitted, true);
    assert.equal(overview.root.childrenOmitted, true);
    assert.equal(overview.root.childCount, undefined);
  });

  it('拒绝非法深度和返回模式，不请求插件', async () => {
    for (const maxDepth of [-1, 1.5, '2', null]) {
      const result = await handleToolCall('get_node_by_url', { url: '1:1', maxDepth }, { store, bridge });
      assert.match(result.content[0].text, /maxDepth/);
    }
    const result = await handleToolCall('get_current_page', { detail: 'bad' }, { store, bridge });
    assert.match(result.content[0].text, /detail/);
  });

  it('outline 和默认 compact 精简返回，full 保留原始结构，均不修改缓存', async () => {
    const data = structuredClone(payload);
    data.root.svg = '<svg/>';
    data.root.children[0].image = { ref: 'sample' };
    data.meta.assets = [{ field: 'slice', path: 'sample.svg' }];
    bridge.fetchNode = async (_, meta) => {
      assert.equal(meta?.maxDepth, undefined);
      return data;
    };
    const read = async (detail?: string) => {
      const result = await handleToolCall('get_node_by_url', { url: '1:1', detail }, { store, bridge });
      return JSON.parse(result.content[0].text);
    };
    const outline = await read('outline');
    assert.deepEqual(outline.root.children[0].box, data.root.children[0].box);
    assert.equal(outline.root.children[0].text, undefined);
    const compact = await read();
    assert.equal(compact.root.children[0].image.ref, 'sample');
    assert.equal(compact.root.children[0].text.characters, 'Hi');
    assert.equal(compact.root.svg, undefined);
    assert.equal(compact.overview.root, undefined);
    assert.equal(compact.overview.tokens, undefined);
    assert.equal(compact.assets, undefined);
    const full = await read('full');
    assert.equal(full.root.svg, '<svg/>');
    assert.deepEqual(full.overview.tokens, data.tokens);
    assert.equal(full.overview.root.childCount, 1);
    assert.deepEqual(full.assets.items, data.meta.assets);
  });

  it('插件给了可读文件名时不被链接里的 fileKey 覆盖', async () => {
    bridge.fetchNode = async () => ({
      ...payload,
      meta: { ...payload.meta, fileName: '临沂大屏' },
    });
    const result = await handleToolCall(
      'get_node_by_url',
      { url: 'https://js.design/f/pEgzR6?p=Op09Jw7BeD&mode=design&linkelement=32-23' },
      { store, bridge }
    );
    const parsed = JSON.parse(result.content[0].text);
    assert.equal(parsed.overview.meta.fileName, '临沂大屏');
    assert.equal(parsed.link.fileKey, 'pEgzR6');
  });

  it('插件没给文件名时退回链接里的 fileKey', async () => {
    bridge.fetchNode = async () => payload;
    const result = await handleToolCall(
      'get_node_by_url',
      { url: 'https://js.design/f/pEgzR6?p=Op09Jw7BeD&mode=design&linkelement=32-23' },
      { store, bridge }
    );
    const parsed = JSON.parse(result.content[0].text);
    assert.equal(parsed.overview.meta.fileName, 'pEgzR6');
  });

  it('list_assets returns empty after cache without binaries', async () => {
    store.set(payload);
    const result = await handleToolCall('list_assets', {}, { store, bridge });
    const parsed = JSON.parse(result.content[0].text);
    assert.equal(parsed.count, 0);
    assert.ok(parsed.assetsDir.includes('jsdesign-tools-') || parsed.assetsDir);
  });
});
