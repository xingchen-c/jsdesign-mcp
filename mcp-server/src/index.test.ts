import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

async function startClient(port: number, home: string) {
  const child = spawn(process.execPath, [fileURLToPath(new URL('./index.js', import.meta.url))], {
    env: { ...process.env, JSDESIGN_MCP_PORT: String(port), HOME: home, USERPROFILE: home },
  });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let log = '';
  child.stderr.on('data', (data) => { log += data; });
  let id = 0;
  async function request(method: string, params: object) {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) + '\n');
    const line = await lines.next();
    assert.ok(!line.done, log);
    const response = JSON.parse(line.value);
    assert.equal(response.id, id);
    assert.equal(response.error, undefined, JSON.stringify(response.error));
    return response.result;
  }
  await request('initialize', {
    protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' },
  });
  child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
  return {
    child,
    async call(name: string, args = {}) {
      const result = await request('tools/call', { name, arguments: args });
      assert.ok(!result.isError, result.content[0].text);
      return JSON.parse(result.content[0].text);
    },
    async close() {
      const exited = once(child, 'exit');
      child.stdin.end();
      assert.equal((await exited)[0], 0, log);
    },
  };
}

describe('MCP entry', () => {
  it('两个 stdio 客户端共享插件和缓存，监听方退出后接管，最后退出释放端口', { timeout: 15000 }, async (t) => {
    const home = mkdtempSync(join(tmpdir(), 'jsdesign-stdio-'));
    const probe = createServer();
    probe.listen(0, '127.0.0.1');
    await once(probe, 'listening');
    const addr = probe.address();
    assert.ok(addr && typeof addr !== 'string');
    const base = `http://127.0.0.1:${addr.port}`;
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    const owner = await startClient(addr.port, home);
    t.after(() => {
      owner.child.kill();
      rmSync(home, { recursive: true, force: true });
    });
    const peer = await startClient(addr.port, home);
    t.after(() => peer.child.kill());
    const { sessionId } = await (await fetch(`${base}/plugin/connect`, { method: 'POST' })).json();
    assert.equal((await peer.call('get_plugin_status')).pluginConnected, true);
    const reading = owner.call('get_current_page');
    const { job } = await (await fetch(`${base}/plugin/wait?sessionId=${sessionId}`)).json();
    assert.equal(job.nodeId, '__current_page__');
    const status = await peer.call('get_plugin_status');
    assert.equal(status.pendingJobs[0].stage, 'dispatched');
    assert.ok(status.lastPollAt > 0);
    const root = { id: '1:2', name: '测试页面', type: 'PAGE', children: [] };
    await fetch(`${base}/plugin/result`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ requestId: job.requestId, ok: true, payload: {
        root, meta: { exportedAt: new Date().toISOString() }, tokens: {},
      } }),
    });
    assert.equal((await reading).root.name, root.name);
    assert.equal((await peer.call('list_nodes'))[0].id, root.id);
    const exporting = peer.call('export_assets', { ids: [root.id] });
    const { job: assetJob } = await (await fetch(`${base}/plugin/wait?sessionId=${sessionId}`)).json();
    assert.equal(assetJob.kind, 'assets');
    const skipped = [{ key: root.id, reason: '宿主节点查找失败 [HOST_NODE_LOOKUP_FAILED]' }];
    await fetch(`${base}/plugin/result`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ requestId: assetJob.requestId, ok: true, assets: [], skipped }),
    });
    assert.deepEqual((await exporting).skipped, skipped);
    await owner.close();
    const after = await peer.call('get_plugin_status');
    assert.equal(after.pluginConnected, false);
    assert.equal(after.cachedRoot, root.name);
    await peer.close();
    await assert.rejects(fetch(`${base}/health`));
  });
});
