const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// 从 ui.html 里提取唯一的 <script> 块，在 vm 里配合 stub DOM/fetch/parent 运行。
const html = fs.readFileSync(path.join(__dirname, 'ui.html'), 'utf8');
const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
if (!scriptMatch) throw new Error('ui.html 中找不到 <script> 块');
const UI_SCRIPT = scriptMatch[1];

const flush = () => new Promise((resolve) => setImmediate(resolve));
const response = (body, status = 200) => ({
  ok: status >= 200 && status < 300,
  status,
  json: () => Promise.resolve(body),
});
const pending = () => new Promise(() => {});

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function makeEl() {
  return {
    textContent: '',
    className: '',
    title: '',
    disabled: false,
    onclick: null,
    value: '',
    appendChild() {},
    removeChild() {},
    select() {},
    execCommand() {
      return true;
    },
  };
}

async function boot(opts = {}) {
  const els = new Map();
  const getEl = (id) => {
    if (!els.has(id)) els.set(id, makeEl());
    return els.get(id);
  };

  const state = {
    calls: [],
    consoleErrors: [],
    timers: new Map(),
    posts: [],
    nextTimer: 0,
    sessions: 0,
    result:
      opts.result ||
      (() =>
        Promise.resolve({
          ok: true,
          status: 200,
          json: () => Promise.resolve({ ok: true }),
        })),
  };

  function fetch(url, init) {
    const href = String(url);
    state.calls.push({ url: href, init: init || null });
    if (href.indexOf('/health') !== -1) {
      return opts.health ? opts.health(href, init) : Promise.resolve(response({ ok: true }));
    }
    if (href.indexOf('/plugin/connect') !== -1) {
      state.sessions += 1;
      return opts.connect ? opts.connect(href, init) :
        Promise.resolve(response({ ok: true, sessionId: 'session-' + state.sessions }));
    }
    if (href.indexOf('/plugin/wait') !== -1) {
      return opts.wait ? opts.wait(href, init) : pending();
    }
    if (href.indexOf('/plugin/disconnect') !== -1) {
      return Promise.resolve(response({ ok: true }));
    }
    if (href.indexOf('/plugin/progress') !== -1) {
      return opts.progress ? opts.progress(href, init) : Promise.resolve(response({ ok: true }));
    }
    if (href.indexOf('/plugin/result') !== -1) {
      return state.result(href, init);
    }
    return Promise.reject(new Error('unexpected fetch ' + href));
  }

  const context = vm.createContext({
    document: {
      getElementById: getEl,
      createElement: () => makeEl(),
      body: { className: '', appendChild() {}, removeChild() {} },
      execCommand() {
        return true;
      },
    },
    parent: { postMessage: (msg) => state.posts.push(msg.pluginMessage) },
    navigator: {},
    fetch,
    setTimeout(fn, ms) {
      const id = ++state.nextTimer;
      state.timers.set(id, { fn, ms });
      return id;
    },
    clearTimeout(id) { state.timers.delete(id); },
    console: {
      error: (...args) => state.consoleErrors.push(args),
      log() {},
      warn() {},
    },
  });
  if (opts.abortController) context.AbortController = opts.abortController;

  vm.runInContext(UI_SCRIPT, context);

  // 默认长轮询保持挂起，定时器仅由测试显式推进，避免自动连接形成无限微任务循环。
  await flush();
  getEl('toast').textContent = '';
  if (!opts.keepStartup) state.calls.length = 0;
  state.consoleErrors.length = 0;

  async function runTimer(ms) {
    const entry = [...state.timers].find(([, timer]) => timer.ms === ms);
    assert.ok(entry, '应存在 ' + ms + 'ms 定时器');
    state.timers.delete(entry[0]);
    entry[1].fn();
    await flush();
  }

  return { context, state, getEl, els, runTimer };
}

function resultPosts(state) {
  return state.calls.filter((c) => c.url.indexOf('/plugin/result') !== -1);
}

function consoleText(state) {
  return state.consoleErrors.map((args) => args.join(' ')).join('\n');
}

function callsTo(state, route) {
  return state.calls.filter((call) => call.url.includes(route));
}

describe('自动连接与恢复', () => {
  it('启动即连接并只启动一个轮询，重复连接不增加请求', async () => {
    const h = await boot({ keepStartup: true });
    assert.equal(callsTo(h.state, '/health').length, 1);
    assert.equal(callsTo(h.state, '/plugin/connect').length, 1);
    assert.equal(callsTo(h.state, '/plugin/wait').length, 1);
    assert.equal(h.getEl('statusText').textContent, '已连接');
    h.context.connect();
    h.context.pollLoop(h.context.connectionVersion);
    await flush();
    assert.equal(callsTo(h.state, '/plugin/wait').length, 1);
    assert.equal(callsTo(h.state, '/plugin/connect').length, 1);
    assert.equal(h.getEl('disconnect').disabled, false);
  });

  it('服务未起时延迟重试，服务可用后自动连接', async () => {
    let available = false;
    const h = await boot({ keepStartup: true, health: () => available ?
      Promise.resolve(response({ ok: true })) : Promise.reject(new Error('offline')) });
    assert.match(h.getEl('statusText').textContent, /自动重连.*offline/);
    assert.equal(callsTo(h.state, '/plugin/connect').length, 0);
    await h.runTimer(2000);
    assert.equal(callsTo(h.state, '/health').length, 2);
    available = true;
    await h.runTimer(2000);
    assert.equal(h.getEl('statusText').textContent, '已连接');
    assert.equal(callsTo(h.state, '/plugin/wait').length, 1);
    assert.equal([...h.state.timers.values()].filter((timer) => timer.ms === 2000).length, 0);
  });

  for (const failure of ['network', 401, 503]) {
    it('轮询失败后重建会话：' + failure, async () => {
      let waits = 0;
      const h = await boot({ keepStartup: true, wait: () => ++waits === 1 ?
        (failure === 'network' ? Promise.reject(new Error('network down')) :
          Promise.resolve(response({ ok: false }, failure))) : pending() });
      assert.match(h.getEl('statusText').textContent, /自动重连/);
      if (failure === 401) assert.match(h.getEl('statusText').textContent, /会话失效/);
      await h.runTimer(2000);
      assert.equal(h.getEl('statusText').textContent, '已连接');
      assert.equal(callsTo(h.state, '/plugin/connect').length, 2);
      assert.match(callsTo(h.state, '/plugin/wait')[1].url, /session-2/);
    });
  }

  it('正常空轮询只续接同一会话', async () => {
    let waits = 0;
    const h = await boot({ keepStartup: true, wait: () => ++waits === 1 ?
      Promise.resolve(response({ ok: true, job: null })) : pending() });
    assert.equal(callsTo(h.state, '/plugin/wait').length, 2);
    assert.equal(callsTo(h.state, '/plugin/connect').length, 1);
    assert.equal(h.context.sessionId, 'session-1');
  });

  for (const hang of ['fetch', 'json']) {
    it('旧宿主轮询 ' + hang + ' 挂起仍可超时恢复，迟到结果不派发任务', async () => {
      const old = deferred();
      let waits = 0;
      const h = await boot({ keepStartup: true, wait: () => {
        if (++waits > 1) return pending();
        return hang === 'fetch' ? old.promise :
          Promise.resolve({ ok: true, json: () => old.promise });
      } });
      assert.equal(typeof h.context.AbortController, 'undefined');
      await h.runTimer(30000);
      assert.match(h.getEl('statusText').textContent, /请求超时/);
      await h.runTimer(2000);
      old.resolve(hang === 'fetch' ? response({ job: { requestId: 'old' } }) :
        { job: { requestId: 'old' } });
      await flush();
      assert.equal(h.context.sessionId, 'session-2');
      assert.equal(h.state.posts.length, 0);
      assert.equal(callsTo(h.state, '/plugin/wait').length, 2);
    });
  }

  it('支持 AbortController 的宿主在超时时也取消底层请求', async () => {
    const h = await boot({ keepStartup: true, abortController: AbortController });
    const signal = callsTo(h.state, '/plugin/wait')[0].init.signal;
    assert.equal(signal.aborted, false);
    await h.runTimer(30000);
    assert.equal(signal.aborted, true);
    await h.runTimer(2000);
    assert.equal(h.getEl('statusText').textContent, '已连接');
  });

  for (const stage of ['health', 'connect']) {
    it(stage + ' 挂起时可超时恢复', async () => {
      let tries = 0;
      const h = await boot({ keepStartup: true, [stage]: () => ++tries === 1 ? pending() :
        Promise.resolve(response(stage === 'health' ? { ok: true } :
          { ok: true, sessionId: 'recovered' })) });
      await h.runTimer(5000);
      assert.match(h.getEl('statusText').textContent, /请求超时/);
      await h.runTimer(2000);
      assert.equal(h.getEl('statusText').textContent, '已连接');
    });
  }

  it('手动断开取消轮询与重试，仍允许手动重新连接', async () => {
    const old = deferred();
    let waits = 0;
    const h = await boot({ keepStartup: true, wait: () => ++waits === 1 ? old.promise : pending() });
    h.getEl('disconnect').onclick();
    await flush();
    assert.equal(h.state.timers.size, 0);
    assert.equal(h.getEl('statusText').textContent, '已手动断开');
    assert.deepEqual(JSON.parse(callsTo(h.state, '/plugin/disconnect')[0].init.body),
      { sessionId: 'session-1' });
    h.getEl('connect').onclick();
    await flush();
    old.reject(new Error('old network failure'));
    await flush();
    assert.equal(h.context.sessionId, 'session-2');
    assert.equal(h.getEl('statusText').textContent, '已连接');
    assert.equal([...h.state.timers.values()].filter((timer) => timer.ms === 2000).length, 0);
  });

  it('手动断开等待重试的连接后，已排队的旧定时回调也不重连', async () => {
    const h = await boot({ keepStartup: true, health: () => Promise.reject(new Error('offline')) });
    const oldRetry = [...h.state.timers.values()].find((timer) => timer.ms === 2000).fn;
    h.context.disconnect();
    oldRetry();
    await flush();
    assert.equal(callsTo(h.state, '/health').length, 1);
    assert.equal(h.state.timers.size, 0);
    assert.equal(h.getEl('connect').disabled, false);
  });

  for (const stage of ['health', 'connect']) {
    it('手动断开后忽略迟到的 ' + stage + ' 响应', async () => {
      const old = deferred();
      const h = await boot({ keepStartup: true, [stage]: () => old.promise });
      h.context.connect();
      h.context.disconnect();
      old.resolve(response({ ok: true, sessionId: 'old-session' }));
      await flush();
      assert.equal(h.getEl('statusText').textContent, '已手动断开');
      assert.equal(h.context.sessionId, null);
      assert.equal(callsTo(h.state, '/plugin/wait').length, 0);
      assert.equal(callsTo(h.state, '/plugin/connect').length, stage === 'connect' ? 1 : 0);
      assert.equal(h.state.timers.size, 0);
    });
  }
});

describe('任务进度回报', () => {
  for (const kind of ['node', 'assets']) {
    it(kind + ' 任务派发与结果回传分别异步报告 received / returning', async () => {
      const job = { kind, requestId: 'req-' + kind, nodeId: '1:1', nodeIds: ['1:1'], refs: ['ref'], meta: { x: 1 } };
      let waits = 0;
      const h = await boot({ keepStartup: true, wait: () => ++waits === 1 ?
        Promise.resolve(response({ job })) : pending(), progress: pending });
      assert.equal(h.state.posts.length, 1);
      const message = h.state.posts[0];
      assert.equal(message.type, kind === 'assets' ? 'export-assets' : 'fetch-node');
      assert.equal(message.requestId, job.requestId);
      if (kind === 'assets') {
        assert.deepEqual(Array.from(message.nodeIds), job.nodeIds);
        assert.deepEqual(Array.from(message.refs), job.refs);
      } else {
        assert.equal(message.nodeId, job.nodeId);
        assert.equal(message.meta.x, 1);
      }
      h.context.onmessage({ data: { pluginMessage: {
        type: kind === 'assets' ? 'export-assets-result' : 'fetch-node-result',
        requestId: job.requestId, ok: true,
      } } });
      await flush();
      assert.deepEqual(callsTo(h.state, '/plugin/progress').map((call) => JSON.parse(call.init.body)), [
        { requestId: job.requestId, stage: 'received' },
        { requestId: job.requestId, stage: 'returning' },
      ]);
      for (const call of callsTo(h.state, '/plugin/progress')) {
        assert.equal(call.init.method, 'POST');
        assert.equal(call.init.headers['content-type'], 'application/json');
      }
      assert.equal(resultPosts(h.state).length, 1);
      assert.equal(callsTo(h.state, '/plugin/wait').length, 2);
      assert.equal(h.state.consoleErrors.length, 0);
    });
  }

  for (const failure of ['throw', 'reject', 'http']) {
    it('进度请求 ' + failure + ' 不影响任务、结果和错误诊断', async () => {
      let waits = 0;
      const h = await boot({ wait: () => ++waits === 1 ?
        Promise.resolve(response({ job: { requestId: 'progress-failure', kind: 'node', nodeId: '1:1' } })) : pending(),
      progress: () => {
        if (failure === 'throw') throw new Error('progress sync failure');
        if (failure === 'reject') return Promise.reject(new Error('progress network failure'));
        return Promise.resolve(response({ ok: false }, 500));
      }, result: () => Promise.resolve(response({ ok: false }, 503)) });
      assert.equal(h.state.posts.length, 1);
      await h.context.reportResult({ type: 'fetch-node-result', requestId: 'progress-failure' });
      await flush();
      assert.equal(resultPosts(h.state).length, 1);
      assert.match(h.getEl('toast').textContent, /503.*progress-failure/);
      assert.match(consoleText(h.state), /503/);
      assert.equal(h.getEl('statusText').textContent, '已连接');
    });
  }
});

describe('结果回传 reportResult', () => {
  it('正常 POST 到 /plugin/result，带上 requestId 与 JSON 体，成功静默', async () => {
    const h = await boot();
    const msg = {
      type: 'fetch-node-result',
      requestId: 'req-1',
      ok: true,
      payload: { a: 1 },
    };

    await h.context.reportResult(msg);

    const posts = resultPosts(h.state);
    assert.equal(posts.length, 1);
    assert.equal(posts[0].init.method, 'POST');
    assert.equal(posts[0].init.headers['content-type'], 'application/json');
    assert.deepEqual(JSON.parse(posts[0].init.body), msg);
    assert.equal(posts[0].init.body.includes('req-1'), true);

    assert.equal(h.getEl('toast').textContent, '');
    assert.equal(h.state.consoleErrors.length, 0);
  });

  it('HTTP 非 2xx 给出可见诊断并带 requestId', async () => {
    const h = await boot({
      result: () =>
        Promise.resolve({
          ok: false,
          status: 503,
          json: () => Promise.resolve({ ok: false, error: 'busy' }),
        }),
    });

    await h.context.reportResult({ type: 'fetch-node-result', requestId: 'req-http' });

    const toast = h.getEl('toast').textContent;
    assert.match(toast, /req-http/);
    assert.match(toast, /503/);
    assert.match(consoleText(h.state), /req-http/);
    assert.match(consoleText(h.state), /503/);
  });

  it('网络拒绝给出可见诊断并带 requestId', async () => {
    const h = await boot({
      result: () => Promise.reject(new Error('network down')),
    });

    await h.context.reportResult({ type: 'fetch-node-result', requestId: 'req-net' });

    const toast = h.getEl('toast').textContent;
    assert.match(toast, /req-net/);
    assert.match(toast, /network down/);
    assert.match(consoleText(h.state), /req-net/);
  });

  it('响应体不是合法 JSON 时给出可见诊断', async () => {
    const h = await boot({
      result: () =>
        Promise.resolve({
          ok: true,
          status: 200,
          json: () => Promise.reject(new Error('bad json')),
        }),
    });

    await h.context.reportResult({ type: 'export-assets-result', requestId: 'req-json' });

    const toast = h.getEl('toast').textContent;
    assert.match(toast, /req-json/);
    assert.match(toast, /合法 JSON/);
    assert.match(consoleText(h.state), /req-json/);
  });

  it('端点返回 ok:false（已过期/未匹配）不假装成功', async () => {
    const h = await boot({
      result: () =>
        Promise.resolve({
          ok: true,
          status: 200,
          json: () => Promise.resolve({ ok: false }),
        }),
    });

    await h.context.reportResult({ type: 'fetch-node-result', requestId: 'req-miss' });

    const toast = h.getEl('toast').textContent;
    assert.match(toast, /req-miss/);
    assert.match(toast, /过期|未匹配/);
    assert.match(consoleText(h.state), /req-miss/);
  });

  it('JSON.stringify 同步异常可观察，且不向 onmessage 抛出', async () => {
    const h = await boot();
    const circular = { type: 'fetch-node-result', requestId: 'req-circ' };
    circular.self = circular;

    assert.doesNotThrow(() => {
      h.context.onmessage({ data: { pluginMessage: circular } });
    });

    const toast = h.getEl('toast').textContent;
    assert.match(toast, /req-circ/);
    assert.match(toast, /序列化失败/);
    assert.match(consoleText(h.state), /req-circ/);
    // 序列化失败不得发起结果回传请求
    assert.equal(resultPosts(h.state).length, 0);
  });

  it('经 onmessage 派发结果且不产生未处理 rejection', async () => {
    const h = await boot({
      result: () =>
        Promise.resolve({
          ok: true,
          status: 200,
          json: () => Promise.resolve({ ok: false }),
        }),
    });

    const seen = [];
    const onUnhandled = (err) => seen.push(err);
    process.on('unhandledRejection', onUnhandled);
    try {
      assert.doesNotThrow(() => {
        h.context.onmessage({
          data: { pluginMessage: { type: 'fetch-node-result', requestId: 'req-om' } },
        });
      });
      await flush();
      await flush();
      assert.equal(seen.length, 0);
      assert.match(h.getEl('toast').textContent, /req-om/);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('selection-preview 仍走预览渲染，不回传结果', async () => {
    const h = await boot();

    assert.doesNotThrow(() => {
      h.context.onmessage({
        data: {
          pluginMessage: { type: 'selection-preview', ok: true, payload: { n: 1 }, nodeId: '1:1' },
        },
      });
    });

    assert.equal(resultPosts(h.state).length, 0);
    assert.equal(h.getEl('jsonView').textContent.length > 0, true);
  });
});
