import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { PluginBridge } from './bridge.js';
import type { DesignPayload } from './types.js';

const payload: DesignPayload = {
  meta: { exportedAt: '2026-12-23T00:00:00.000Z' },
  tokens: { colors: [], fontSizes: [], fontFamilies: [], radii: [], spacings: [] },
  root: { id: '1:1', name: 'Frame', type: 'FRAME', box: { x: 0, y: 0, w: 1, h: 1 }, children: [] },
};

describe('PluginBridge reliability', () => {
  it('expires sessions from connect or their last poll, but status checks do not extend them', async () => {
    const bridge = new PluginBridge();
    const originalNow = Date.now;
    let now = originalNow();
    Date.now = () => now;
    try {
      const idle = bridge.connect().sessionId;
      const active = bridge.connect().sessionId;
      now += 40_000;
      await bridge.waitForJob(active, 0);
      assert.equal(bridge.lastPollAt, now);
      assert.equal(bridge.touch(idle), true);
      now += 20_000;
      assert.equal(bridge.connectionCount, 1);
      assert.equal(bridge.touch(idle), false);
      assert.equal(bridge.touch(active), true);
      now += 40_000;
      assert.equal(bridge.pluginConnected, false);
      await assert.rejects(bridge.waitForJob(active, 0), /session invalid/);
      await assert.rejects(bridge.fetchNode('1:1'), /打开本插件，插件会自动连接/);
    } finally {
      Date.now = originalNow;
      bridge.disconnect();
    }
  });

  it('disconnects only the matching session waiter', async () => {
    const bridge = new PluginBridge();
    const first = bridge.connect().sessionId;
    const second = bridge.connect().sessionId;
    const firstWait = bridge.waitForJob(first);
    const secondWait = bridge.waitForJob(second);
    bridge.disconnect(first);
    assert.equal(await firstWait, null);
    const pending = bridge.fetchNode('1:1');
    const job = await secondWait;
    assert.ok(job);
    assert.equal(job.nodeId, '1:1');
    bridge.completePayload(job.requestId, { ok: true, payload });
    assert.equal(await pending, payload);
    bridge.disconnect();
  });

  it('removes cancelled waiters without consuming a later job', async () => {
    const bridge = new PluginBridge();
    const session = bridge.connect().sessionId;
    const controller = new AbortController();
    const cancelled = bridge.waitForJob(session, 25_000, controller.signal);
    controller.abort();
    assert.equal(await cancelled, null);
    const pending = bridge.fetchNode('1:1');
    const job = await bridge.waitForJob(session, 0);
    assert.ok(job);
    bridge.completePayload(job.requestId, { ok: true, payload });
    assert.equal(await pending, payload);
    const aborted = new AbortController();
    aborted.abort();
    assert.equal(await bridge.waitForJob(session, 0, aborted.signal), null);
    bridge.disconnect();
  });

  it('expires only the stale session waiter while a newer session still receives work', async () => {
    const bridge = new PluginBridge();
    const originalNow = Date.now;
    let now = originalNow();
    Date.now = () => now;
    try {
      const stale = bridge.connect().sessionId;
      const staleWait = bridge.waitForJob(stale);
      now += 30_000;
      const active = bridge.connect().sessionId;
      const activeWait = bridge.waitForJob(active);
      now += 30_000;
      assert.equal(bridge.connectionCount, 1);
      assert.equal(await staleWait, null);
      const pending = bridge.fetchNode('active-node');
      const job = await activeWait;
      assert.ok(job);
      bridge.completePayload(job.requestId, { ok: true, payload });
      assert.equal(await pending, payload);
    } finally {
      Date.now = originalNow;
      bridge.disconnect();
    }
  });

  it('removes timed-out node and asset jobs from the dispatch queue', async () => {
    const bridge = new PluginBridge(20, 20);
    const session = bridge.connect().sessionId;
    const node = bridge.fetchNode('expired-node');
    const assets = bridge.fetchAssets({ nodeIds: ['expired-image'], refs: ['hash'] });
    const requests = bridge.pendingJobs.map((job) => job.requestId);
    await Promise.all([
      assert.rejects(node, /目标：节点 expired-node；阶段：排队中；插件尚未轮询/),
      assert.rejects(assets, /目标：节点 expired-image；资源 hash；阶段：排队中；插件尚未轮询/),
    ]);
    assert.deepEqual(bridge.pendingJobs, []);
    assert.equal(await bridge.waitForJob(session, 0), null);
    for (const requestId of requests) {
      assert.equal(bridge.reportProgress(requestId, 'received'), false);
      assert.equal(bridge.completePayload(requestId, { ok: true, payload }), false);
      assert.equal(bridge.completeAssets(requestId, { ok: true }), false);
    }
    bridge.disconnect();
  });

  it('does not dispatch jobs past their deadline even before timeout callbacks run', async () => {
    const bridge = new PluginBridge(60_000, 60_000, 120_000);
    const session = bridge.connect().sessionId;
    const node = bridge.fetchNode('overdue-node');
    const assets = bridge.fetchAssets({ refs: ['overdue-ref'] });
    const rejected = Promise.all([assert.rejects(node, /超时/), assert.rejects(assets, /超时/)]);
    const originalNow = Date.now;
    const now = originalNow();
    Date.now = () => now + 60_001;
    try {
      assert.equal(await bridge.waitForJob(session, 0), null);
      assert.deepEqual(bridge.pendingJobs, []);
      await rejected;
    } finally {
      Date.now = originalNow;
      bridge.disconnect();
    }
  });

  it('tracks real acknowledgements monotonically and still accepts old-plugin results', async () => {
    const bridge = new PluginBridge();
    const session = bridge.connect().sessionId;
    const pending = bridge.fetchNode('1:1');
    const requestId = bridge.pendingJobs[0].requestId;
    assert.equal(bridge.pendingJobs[0].stage, 'queued');
    assert.equal(bridge.reportProgress(requestId, 'received'), false);
    await bridge.waitForJob(session, 0);
    assert.equal(bridge.pendingJobs[0].stage, 'dispatched');
    assert.equal(bridge.reportProgress(requestId, 'received'), true);
    assert.equal(bridge.pendingJobs[0].stage, 'received');
    assert.equal(bridge.reportProgress(requestId, 'returning'), true);
    assert.equal(bridge.reportProgress(requestId, 'received'), false);
    assert.equal(bridge.reportProgress(requestId, 'returning'), true);
    assert.equal(bridge.pendingJobs[0].stage, 'returning');
    bridge.completePayload(requestId, { ok: true, payload });
    await pending;
    assert.deepEqual(bridge.pendingJobs, []);

    const legacy = bridge.fetchNode('legacy');
    const job = await bridge.waitForJob(session, 0);
    assert.ok(job);
    bridge.completePayload(job.requestId, { ok: true, payload });
    assert.equal(await legacy, payload);
    bridge.disconnect();
  });

  it('rejects overdue progress, uploads and results before their timer callbacks run', async () => {
    const bridge = new PluginBridge(60_000, 60_000, 120_000);
    const session = bridge.connect().sessionId;
    const first = bridge.fetchNode('late-progress');
    const firstJob = await bridge.waitForJob(session, 0);
    const second = bridge.fetchNode('late-result');
    const secondJob = await bridge.waitForJob(session, 0);
    const assets = bridge.fetchAssets({ refs: ['late-image'] });
    const assetJob = await bridge.waitForJob(session, 0);
    assert.ok(firstJob && secondJob && assetJob);
    const rejected = Promise.all([
      assert.rejects(first, /超时/),
      assert.rejects(second, /超时/),
      assert.rejects(assets, /超时/),
    ]);
    const originalNow = Date.now;
    const now = originalNow();
    Date.now = () => now + 60_001;
    try {
      assert.equal(bridge.reportProgress(firstJob.requestId, 'received'), false);
      assert.equal(bridge.completePayload(secondJob.requestId, { ok: true, payload }), false);
      assert.equal(bridge.addAssetResult(assetJob.requestId, { field: 'image', path: 'late.png' }), false);
      assert.equal(bridge.completeAssets(assetJob.requestId, { ok: true }), false);
      assert.deepEqual(bridge.pendingJobs, []);
      await rejected;
    } finally {
      Date.now = originalNow;
      bridge.disconnect();
    }
  });

  for (const stage of ['queued', 'dispatched', 'received', 'returning'] as const) {
    it(`includes the target and ${stage} phase in timeout errors`, async () => {
      const bridge = new PluginBridge(20, 20);
      const session = bridge.connect().sessionId;
      await bridge.waitForJob(session, 0);
      const pending = bridge.fetchNode('target-node');
      if (stage !== 'queued') {
        const job = await bridge.waitForJob(session, 0);
        assert.ok(job);
        if (stage !== 'dispatched') bridge.reportProgress(job.requestId, stage);
      }
      const labels = {
        queued: /排队中；最后轮询距今 \d+ms/,
        dispatched: /已下发，插件尚未确认接收/,
        received: /插件已接收，正在处理/,
        returning: /结果回传中/,
      };
      await assert.rejects(pending, (error: Error) => {
        assert.match(error.message, /目标：节点 target-node/);
        assert.match(error.message, labels[stage]);
        return true;
      });
      bridge.disconnect();
    });
  }

  it('preserves partial asset persistence on timeout and recognizes upload progress', async () => {
    const bridge = new PluginBridge(20, 20);
    const session = bridge.connect().sessionId;
    const saved: unknown[] = [];
    const pending = bridge.fetchAssets({ refs: ['image'] }, (items) => saved.push(...items));
    const job = await bridge.waitForJob(session, 0);
    assert.ok(job);
    const item = { key: 'image', field: 'image' as const, path: 'image.png' };
    assert.equal(bridge.addAssetResult(job.requestId, item), true);
    assert.equal(bridge.pendingJobs[0].stage, 'returning');
    await assert.rejects(pending, /目标：资源 image；阶段：结果回传中/);
    assert.deepEqual(saved, [item]);
    assert.equal(bridge.addAssetResult(job.requestId, item), false);
    bridge.disconnect();
  });

  it('returns skipped asset reasons and persists only exported items', async () => {
    const bridge = new PluginBridge();
    const session = bridge.connect().sessionId;
    const saved: unknown[] = [];
    const pending = bridge.fetchAssets({ refs: ['image', 'broken'] }, (items) => saved.push(...items));
    const job = await bridge.waitForJob(session, 0);
    assert.ok(job);
    const item = { key: 'image', field: 'image' as const, path: 'image.png' };
    bridge.addAssetResult(job.requestId, item);
    const skipped = [{ key: 'broken', reason: '宿主读取图片失败' }];
    assert.equal(bridge.completeAssets(job.requestId, { ok: true, skipped }), true);
    assert.deepEqual(await pending, { items: [item], skipped });
    assert.deepEqual(saved, [item]);
    assert.deepEqual(bridge.pendingJobs, []);
    bridge.disconnect();
  });

  it('defaults omitted skipped to an empty array for old plugins', async () => {
    const bridge = new PluginBridge();
    const session = bridge.connect().sessionId;
    const pending = bridge.fetchAssets({ refs: ['image'] });
    const job = await bridge.waitForJob(session, 0);
    assert.ok(job);
    assert.equal(bridge.completeAssets(job.requestId, { ok: true }), true);
    assert.deepEqual(await pending, { items: [], skipped: [] });
    bridge.disconnect();
  });
});
