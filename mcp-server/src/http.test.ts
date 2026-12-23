import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Server } from 'node:http';
import { createHttpApp } from './http.js';
import { DesignStore } from './store.js';
import { PluginBridge } from './bridge.js';
import { createRemoteToolContext, syncLatest } from './remote.js';
import { CURRENT_PAGE_NODE_ID, handleToolCall } from './tools.js';

describe('HTTP API', () => {
  let server: Server;
  let base: string;
  let store: DesignStore;
  let bridge: PluginBridge;
  let tmp: string;

  before(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jsdesign-http-'));
    store = new DesignStore(tmp);
    bridge = new PluginBridge();
    const app = createHttpApp(store, bridge);
    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('no port');
    base = `http://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve()))
    );
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('GET /health', async () => {
    const res = await fetch(`${base}/health`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.role, 'bridge');
    assert.equal(body.hasData, false);
    assert.equal(body.pluginConnected, false);
    assert.equal(body.lastPollAt, null);
    assert.deepEqual(body.pendingJobs, []);
  });

  it('reports job stages and accepts monotonic progress without requiring acknowledgements', async () => {
    const sessionId = bridge.connect().sessionId;
    const pending = bridge.fetchNode('progress-node');
    void pending.catch(() => {});
    const requestId = bridge.pendingJobs[0].requestId;
    const progress = async (stage: string, id = requestId) => {
      const response = await fetch(`${base}/plugin/progress`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ requestId: id, stage }),
      });
      return { status: response.status, body: await response.json() };
    };
    try {
      let health = await (await fetch(`${base}/health`)).json();
      assert.deepEqual(health.pendingJobs, [{ requestId, target: '节点 progress-node', stage: 'queued' }]);
      assert.deepEqual((await progress('received')).body, { ok: true, accepted: false });
      const poll = await (await fetch(`${base}/plugin/wait?sessionId=${sessionId}`)).json();
      assert.equal(poll.job.requestId, requestId);
      health = await (await fetch(`${base}/health`)).json();
      assert.equal(typeof health.lastPollAt, 'number');
      assert.equal(health.pendingJobs[0].stage, 'dispatched');
      assert.deepEqual((await progress('received')).body, { ok: true, accepted: true });
      assert.equal((await (await fetch(`${base}/health`)).json()).pendingJobs[0].stage, 'received');
      assert.deepEqual((await progress('returning')).body, { ok: true, accepted: true });
      assert.deepEqual((await progress('received')).body, { ok: true, accepted: false });
      assert.equal((await (await fetch(`${base}/health`)).json()).pendingJobs[0].stage, 'returning');
      assert.equal((await progress('dispatched')).status, 400);
      assert.deepEqual((await progress('returning', 'unknown')).body, { ok: true, accepted: false });
      bridge.completePayload(requestId, { ok: false, error: 'finished' });
      await assert.rejects(pending, /finished/);
      assert.deepEqual((await (await fetch(`${base}/health`)).json()).pendingJobs, []);
      assert.deepEqual((await progress('returning')).body, { ok: true, accepted: false });
    } finally {
      bridge.completePayload(requestId, { ok: false, error: 'test cleanup' });
      bridge.disconnect(sessionId);
    }
  });

  it('cancels a closed HTTP long poll before it can consume another job', { timeout: 3000 }, async () => {
    const sessionId = bridge.connect().sessionId;
    const originalWait = bridge.waitForJob.bind(bridge);
    let started!: () => void;
    let cancelled!: () => void;
    const waiting = new Promise<void>((resolve) => { started = resolve; });
    const cancellation = new Promise<void>((resolve) => { cancelled = resolve; });
    bridge.waitForJob = (session, waitMs, signal) => {
      assert.equal(waitMs, 25_000);
      const pending = originalWait(session, waitMs, signal);
      signal!.addEventListener('abort', cancelled, { once: true });
      started();
      return pending;
    };
    const controller = new AbortController();
    try {
      const aborted = assert.rejects(
        fetch(`${base}/plugin/wait?sessionId=${sessionId}`, { signal: controller.signal }),
        { name: 'AbortError' }
      );
      await waiting;
      controller.abort();
      await aborted;
      await cancellation;
      bridge.waitForJob = originalWait;
      const pending = bridge.fetchNode('after-close');
      const job = await bridge.waitForJob(sessionId, 0);
      assert.ok(job);
      assert.equal(job.nodeId, 'after-close');
      bridge.completePayload(job.requestId, { ok: false, error: 'finished' });
      await assert.rejects(pending, /finished/);
    } finally {
      controller.abort();
      bridge.waitForJob = originalWait;
      bridge.disconnect(sessionId);
    }
  });

  it('rejects missing progress fields and disconnected poll sessions', async () => {
    const response = await fetch(`${base}/plugin/progress`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ requestId: 'missing-stage' }),
    });
    assert.equal(response.status, 400);
    const wait = await fetch(`${base}/plugin/wait?sessionId=missing`);
    assert.equal(wait.status, 401);
  });

  it('POST /ingest rejects invalid body', async () => {
    const res = await fetch(`${base}/ingest`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ foo: 1 }),
    });
    assert.equal(res.status, 400);
  });

  it('POST /ingest accepts payload', async () => {
    const payload = {
      meta: { exportedAt: '2026-07-29T00:00:00.000Z' },
      tokens: {
        colors: [],
        fontSizes: [],
        fontFamilies: [],
        radii: [],
        spacings: [],
      },
      root: {
        id: '1:1',
        name: 'A',
        type: 'FRAME',
        box: { x: 0, y: 0, w: 1, h: 1 },
        children: [],
      },
    };
    const res = await fetch(`${base}/ingest`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    assert.equal(res.status, 200);
    assert.equal(store.get()?.root.name, 'A');
    const health = await (await fetch(`${base}/health`)).json();
    assert.equal(health.hasData, true);
  });

  it('get_current_page forwards shallow metadata through the remote bridge and caches its result', async () => {
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('no port');
    const localStore = new DesignStore(path.join(tmp, 'mcp'));
    const ctx = createRemoteToolContext(addr.port, localStore);
    const { sessionId } = bridge.connect();

    try {
      const pending = handleToolCall('get_current_page', {}, ctx);
      const job = await bridge.waitForJob(sessionId, 1000);
      assert.ok(job);
      assert.equal(job.kind, 'payload');
      assert.equal(job.nodeId, CURRENT_PAGE_NODE_ID);
      assert.equal(job.meta.maxDepth, 1);
      assert.equal(job.meta.url, 'current-page');

      const payload = store.get()!;
      payload.meta.maxDepth = 1;
      const res = await fetch(`${base}/plugin/result`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ requestId: job.requestId, ok: true, payload }),
      });
      assert.equal(res.status, 200);
      const result = JSON.parse((await pending).content[0].text);
      assert.equal(result.source, 'current-page');
      assert.equal(result.root.id, payload.root.id);
      assert.equal(localStore.get()?.meta.maxDepth, 1);
      assert.equal(store.get()?.meta.maxDepth, 1);
      assert.equal(localStore.version, store.version);
      const snapshot = localStore.get();
      const unchanged = await fetch(`${base}/internal/latest?version=${localStore.version}`);
      assert.equal(unchanged.status, 204);
      assert.equal(await unchanged.text(), '');
      await syncLatest(addr.port, localStore);
      assert.equal(localStore.get(), snapshot);
      assert.equal(fs.existsSync(path.join(tmp, 'mcp', 'latest.json')), false);
      assert.equal(fs.existsSync(path.join(tmp, 'mcp', 'assets.json')), false);
    } finally {
      bridge.disconnect(sessionId);
    }
  });
});

describe('按需切图 HTTP 链路', () => {
  let server: Server;
  let base: string;
  let store: DesignStore;
  let bridge: PluginBridge;
  let tmp: string;

  const PNG_B64 =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

  function payloadWithImage() {
    return {
      meta: { exportedAt: '2026-07-29T00:00:00.000Z' },
      tokens: {
        colors: [],
        fontSizes: [],
        fontFamilies: [],
        radii: [],
        spacings: [],
      },
      root: {
        id: '1:1',
        name: 'Card',
        type: 'FRAME',
        box: { x: 0, y: 0, w: 100, h: 100 },
        children: [
          {
            id: '1:2',
            name: 'Hero',
            type: 'RECTANGLE',
            box: { x: 0, y: 0, w: 40, h: 40 },
            image: { ref: 'hash-hero' },
            children: [],
          },
        ],
      },
    };
  }

  before(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jsdesign-assets-http-'));
    store = new DesignStore(tmp);
    bridge = new PluginBridge();
    const app = createHttpApp(store, bridge);
    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('no port');
    base = `http://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve()))
    );
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('插件未连接时 /internal/export-assets 返回 503', async () => {
    const res = await fetch(`${base}/internal/export-assets`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ nodeIds: ['1:2'] }),
    });
    assert.equal(res.status, 503);
    const body = await res.json();
    assert.match(body.error, /未连接/);
  });

  it('缺 nodeIds/refs 时 400', async () => {
    const res = await fetch(`${base}/internal/export-assets`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(res.status, 400);
  });

  it('插件直传原始字节：落盘并回填节点路径', async () => {
    store.set(payloadWithImage() as never);
    const bytes = Buffer.from(PNG_B64, 'base64');
    const query = new URLSearchParams({
      requestId: 'req-direct',
      key: 'hash-hero',
      nodeId: '1:2',
      nodeName: 'Hero',
      field: 'image',
      kind: 'image_fill',
      mime: 'image/png',
    });
    const res = await fetch(`${base}/plugin/asset-bin?${query}`, {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream' },
      body: bytes,
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.ok(body.item.path.endsWith('.png'));
    assert.equal(fs.readFileSync(body.item.path).length, bytes.length);
    assert.equal(store.get()!.root.children[0].image?.path, body.item.path);
    assert.equal(store.getAssets().length, 1);
  });

  it('asset-bin 拒绝空 body', async () => {
    const res = await fetch(`${base}/plugin/asset-bin?key=empty`, {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream' },
      body: Buffer.alloc(0),
    });
    assert.equal(res.status, 400);
  });

  it('任务全链路：直传项与兜底 base64 项都由 bridge 落盘', async () => {
    store.set(payloadWithImage() as never);
    const port = Number(new URL(base).port);
    const local = new DesignStore(path.join(tmp, 'mcp'));
    await syncLatest(port, local);
    assert.equal(local.version, store.version);
    assert.equal(local.getAssets().length, 0);
    const { sessionId } = bridge.connect();

    const pending = fetch(`${base}/internal/export-assets`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ nodeIds: ['1:2'], refs: ['hash-hero'] }),
    });

    const waited = await (
      await fetch(
        `${base}/plugin/wait?sessionId=${encodeURIComponent(sessionId)}`
      )
    ).json();
    assert.equal(waited.job.kind, 'assets');
    assert.deepEqual(waited.job.nodeIds, ['1:2']);
    assert.deepEqual(waited.job.refs, ['hash-hero']);

    // 第一项走直传
    const bytes = Buffer.from(PNG_B64, 'base64');
    const direct = await (
      await fetch(
        `${base}/plugin/asset-bin?${new URLSearchParams({
          requestId: waited.job.requestId,
          key: 'hash-hero',
          nodeId: '1:2',
          nodeName: 'Hero',
          field: 'image',
          kind: 'image_fill',
          mime: 'image/png',
        })}`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/octet-stream' },
          body: bytes,
        }
      )
    ).json();
    assert.equal(direct.ok, true);
    assert.equal(store.version, local.version, '批次中途不重复写快照');

    // 第二项走兜底 base64
    const result = await (
      await fetch(`${base}/plugin/result`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          type: 'export-assets-result',
          requestId: waited.job.requestId,
          ok: true,
          assets: [
            {
              key: 'hash-hero',
              nodeId: '1:2',
              nodeName: 'Hero',
              field: 'image',
              kind: 'image_fill',
              mimeType: 'image/png',
              path: direct.item.path,
            },
            {
              key: '1:1',
              nodeId: '1:1',
              nodeName: 'Card',
              field: 'slice',
              kind: 'icon_slice',
              mimeType: 'image/png',
              data: PNG_B64,
            },
          ],
          skipped: [
            { key: '4:4', reason: '未找到节点', debug: '不应透传' },
            { key: 'host-image', reason: '宿主读取图片失败' },
            null,
            'invalid',
            { key: 123, reason: '错误' },
            { key: 'missing-reason' },
            { key: 'invalid-reason', reason: {} },
          ],
        }),
      })
    ).json();
    assert.equal(result.ok, true);
    assert.equal(result.items.length, 2);

    const body = await (await pending).json();
    assert.equal(body.ok, true);
    assert.equal(body.items.length, 2);
    assert.deepEqual(body.skipped, [
      { key: '4:4', reason: '未找到节点' },
      { key: 'host-image', reason: '宿主读取图片失败' },
    ]);
    for (const item of body.items as Array<{ path: string }>) {
      assert.ok(fs.existsSync(item.path), `${item.path} should exist`);
    }
    assert.equal(store.getAssets().length, 2);
    assert.equal(store.get()!.root.slice?.path, result.items[1].path);
    assert.notEqual(store.version, local.version);
    await syncLatest(port, local);
    assert.equal(local.version, store.version);
    assert.equal(local.getAssets().length, 2);
    assert.equal(local.get()!.root.slice?.path, result.items[1].path);
    assert.equal(fs.existsSync(path.join(tmp, 'mcp', 'latest.json')), false);
    assert.equal(new DesignStore(tmp).getAssets().length, 2);
    bridge.disconnect(sessionId);
  });

  it('返回仅 skipped 的宿主错误，并兼容缺省或无效 skipped', async () => {
    const { sessionId } = bridge.connect();
    const cases = [
      { skipped: undefined, expected: [] },
      { skipped: null, expected: [] },
      { skipped: { key: 'broken', reason: '错误' }, expected: [] },
      {
        skipped: [{ key: 'broken', reason: '宿主读取图片失败', debug: '不应透传' }],
        expected: [{ key: 'broken', reason: '宿主读取图片失败' }],
      },
    ];
    try {
      for (const { skipped, expected } of cases) {
        const pending = fetch(`${base}/internal/export-assets`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ refs: ['broken'] }),
        });
        const job = await bridge.waitForJob(sessionId, 1000);
        assert.ok(job);
        const response = await fetch(`${base}/plugin/result`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ requestId: job.requestId, ok: true, assets: [], skipped }),
        });
        assert.equal((await response.json()).ok, true);
        const body = await (await pending).json();
        assert.equal(body.ok, true);
        assert.deepEqual(body.items, []);
        assert.deepEqual(body.skipped, expected);
      }
    } finally {
      bridge.disconnect(sessionId);
    }
  });

  it('插件报错时依然持久化已直传的图片，MCP 不写缓存文件', async () => {
    store.set(payloadWithImage() as never);
    const { sessionId } = bridge.connect();
    const port = Number(new URL(base).port);
    const local = new DesignStore(path.join(tmp, 'mcp'));
    const ctx = createRemoteToolContext(port, local);
    const pending = handleToolCall('export_assets', { ids: ['1:2'] }, ctx);
    const job = await bridge.waitForJob(sessionId, 1000);
    assert.ok(job);
    const query = new URLSearchParams({
      requestId: job.requestId, key: 'hash-hero', nodeId: '1:2', field: 'image', mime: 'image/png',
    });
    const upload = await fetch(`${base}/plugin/asset-bin?${query}`, {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream' },
      body: Buffer.from(PNG_B64, 'base64'),
    });
    assert.equal(upload.status, 200);
    const { item } = await upload.json();
    await fetch(`${base}/plugin/result`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ requestId: job.requestId, ok: false, error: '导出中断' }),
    });
    assert.match((await pending).content[0].text, /导出中断/);
    assert.equal(new DesignStore(tmp).get()!.root.children[0].image?.path, item.path);
    await syncLatest(port, local);
    assert.equal(local.getAssets().length, 1);
    assert.equal(fs.existsSync(path.join(tmp, 'mcp', 'assets.json')), false);
    bridge.disconnect(sessionId);
  });
});
