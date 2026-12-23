const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const plugin = require('./code.js');

describe('current page export', () => {
  function makeNode(id, type, children = []) {
    return {
      id,
      name: type + ' ' + id,
      type,
      width: 100,
      height: 100,
      fills: [{ type: 'IMAGE', imageHash: 'hash-photo' }],
      children,
      exportAsync() {
        throw new Error('structure export must not rasterize nodes');
      },
    };
  }

  async function fetchNode(page, nodeId, meta = {}) {
    let complete;
    const result = new Promise((resolve) => { complete = resolve; });
    const host = {
      currentPage: page,
      root: { name: 'Design file' },
      getNodeById(id) {
        return page.children.find((child) => child.id === id);
      },
      getImageByHash() {
        throw new Error('structure export must not load image bytes');
      },
      showUI() {},
      on() {},
      ui: { postMessage: complete },
    };
    const context = vm.createContext({
      jsDesign: host,
      __html__: '',
      setTimeout,
      clearTimeout,
    });
    vm.runInContext(fs.readFileSync(path.join(__dirname, 'code.js'), 'utf8'), context);
    clearTimeout(context.previewTimer);
    host.ui.onmessage({ type: 'fetch-node', requestId: 'req-page', nodeId, meta });
    return result;
  }

  it('exports the current page and first-level nodes without visiting grandchildren', async () => {
    const frame = makeNode('1:2', 'FRAME');
    Object.defineProperty(frame, 'children', {
      get() { throw new Error('shallow export must not inspect grandchildren'); },
    });
    const page = makeNode('1:1', 'PAGE', [frame]);
    const result = await fetchNode(page, '__current_page__', { maxDepth: 1 });

    assert.equal(result.ok, true, result.error);
    assert.equal(result.requestId, 'req-page');
    assert.equal(result.payload.root.id, page.id);
    assert.equal(result.payload.root.children[0].id, frame.id);
    assert.equal(result.payload.root.children[0].children.length, 0);
    assert.equal(result.payload.root.childrenOmitted, undefined);
    assert.equal(result.payload.root.children[0].childrenOmitted, true);
    assert.equal(result.payload.meta.maxDepth, 1);
    assert.equal(result.payload.meta.assetsSkipped, true);
    assert.equal(result.payload.meta.fileName, 'Design file');
    assert.equal(result.payload.root.children[0].image.ref, 'hash-photo');
    assert.equal(result.payload.root.children[0].image.data, undefined);
    assert.equal(result.payload.root.preview, undefined);
  });

  it('still exports descendants fully for explicit node requests without maxDepth', async () => {
    const leaf = makeNode('1:3', 'RECTANGLE');
    const frame = makeNode('1:2', 'FRAME', [leaf]);
    const page = makeNode('1:1', 'PAGE', [frame]);
    const result = await fetchNode(page, frame.id);

    assert.equal(result.ok, true, result.error);
    assert.equal(result.payload.root.id, frame.id);
    assert.equal(result.payload.root.children[0].id, leaf.id);
    assert.equal(result.payload.root.childrenOmitted, undefined);
    assert.equal(result.payload.root.children[0].childrenOmitted, undefined);
    assert.equal(result.payload.meta.maxDepth, undefined);
    assert.equal(result.payload.meta.assetsSkipped, true);
  });
});

describe('export policy', () => {
  it('does not exportAsync SVG for decorative ellipses and lines', () => {
    assert.equal(plugin.shouldExportSvg({ type: 'ELLIPSE', width: 20, height: 20 }), false);
    assert.equal(plugin.shouldExportSvg({ type: 'LINE', width: 80, height: 0 }), false);
    assert.equal(plugin.shouldExportSvg({ type: 'STAR', width: 16, height: 16 }), false);
  });

  it('exports small vectors and boolean operations', () => {
    assert.equal(plugin.shouldExportSvg({ type: 'VECTOR', width: 24, height: 24 }), true);
    assert.equal(
      plugin.shouldExportSvg({ type: 'BOOLEAN_OPERATION', width: 32, height: 32 }),
      true
    );
  });

  it('skips large decorative vectors', () => {
    assert.equal(plugin.shouldExportSvg({ type: 'VECTOR', width: 800, height: 600 }), false);
  });

  it('skips huge root PNG preview', () => {
    assert.equal(plugin.shouldExportRootPreview({ width: 4000, height: 3000 }), false);
    assert.equal(plugin.shouldExportRootPreview({ width: 800, height: 600 }), true);
  });

  it('mcp and preview never call host exportAsync', () => {
    assert.equal(plugin.resolveExportMode({ mode: 'mcp' }), 'mcp');
    assert.equal(plugin.resolveExportMode({ assets: false, light: true }), 'preview');
    assert.equal(plugin.shouldCollectHostExport('mcp'), false);
    assert.equal(plugin.shouldCollectHostExport('preview'), false);
    assert.equal(plugin.shouldCollectHostExport('full'), true);
  });

  it('无显式 mode 时兜底 mcp，不自动打开整树切图', () => {
    assert.equal(plugin.resolveExportMode({}), 'mcp');
    assert.equal(plugin.resolveExportMode(), 'mcp');
  });
});

describe('按需切图', () => {
  it('图片填充节点按 hash 取字节，不切图', () => {
    const plan = plugin.planAssetRequest({
      id: '1:2',
      name: 'Photo',
      type: 'RECTANGLE',
      width: 320,
      height: 200,
      fills: [{ type: 'IMAGE', imageHash: 'hash-abc' }],
    });
    assert.equal(plan.method, 'image');
    assert.equal(plan.key, 'hash-abc');
    assert.equal(plan.field, 'image');
  });

  it('只有图标类走 SVG，其余默认 PNG', () => {
    const iconByName = {
      id: '3:1',
      name: 'icon_close',
      type: 'VECTOR',
      width: 24,
      height: 24,
      fills: [],
      children: [],
    };
    assert.equal(plugin.planAssetRequest(iconByName).method, 'svg');

    // 小尺寸纯矢量（无命名）按图标处理
    const smallVector = {
      id: '3:2',
      name: 'Vector 12',
      type: 'VECTOR',
      width: 20,
      height: 20,
      fills: [],
      children: [],
    };
    assert.equal(plugin.planAssetRequest(smallVector).method, 'svg');

    // 非图标的框、装饰图形、大节点一律 PNG
    const cases = [
      { id: '6:1', name: 'btn', type: 'FRAME', width: 120, height: 40, fills: [], children: [{ id: '6:2', type: 'TEXT', width: 40, height: 16, fills: [], children: [] }] },
      { id: '7:1', name: 'dot', type: 'RECTANGLE', width: 24, height: 24, fills: [], children: [] },
      { id: '7:2', name: 'card', type: 'FRAME', width: 320, height: 200, fills: [], children: [] },
      { id: '9:9', name: 'hero', type: 'FRAME', width: 4000, height: 3000, fills: [], children: [] },
    ];
    for (const node of cases) {
      assert.equal(plugin.planAssetRequest(node).method, 'png', `${node.name} 应该走 PNG`);
    }
  });

  it('尊重设计稿里的导出设置：SVG 给 SVG，PNG/Webp 不改成 SVG', () => {
    const svgSetting = {
      id: '8:1',
      name: 'chart',
      type: 'FRAME',
      width: 300,
      height: 200,
      fills: [],
      exportSettings: [{ format: 'SVG' }],
      children: [],
    };
    assert.equal(plugin.planAssetRequest(svgSetting).method, 'svg');

    const pngSetting = {
      id: '8:2',
      name: 'icon_x',
      type: 'FRAME',
      width: 24,
      height: 24,
      fills: [],
      exportSettings: [{ format: 'PNG' }],
      children: [{ id: '8:3', type: 'VECTOR', width: 20, height: 20, fills: [], children: [] }],
    };
    assert.equal(plugin.planAssetRequest(pngSetting).method, 'png');

    // 官方文档里 Webp 的字面量是 'Webp'，大小写不该影响判断
    const webpSetting = {
      id: '8:4',
      name: 'icon_y',
      type: 'FRAME',
      width: 24,
      height: 24,
      fills: [],
      exportSettings: [{ format: 'Webp' }],
      children: [{ id: '8:5', type: 'VECTOR', width: 20, height: 20, fills: [], children: [] }],
    };
    assert.equal(plugin.planAssetRequest(webpSetting).method, 'png');
  });

  it('超过像素预算时按 scale 降采样，预算内不加约束', () => {
    assert.equal(plugin.slicePixelConstraint({ width: 300, height: 200 }), undefined);
    const constraint = plugin.slicePixelConstraint({ width: 4000, height: 3000 });
    assert.ok(constraint);
    assert.equal(constraint.type, 'SCALE');
    assert.ok(constraint.value < 1);
    assert.ok(4000 * 3000 * constraint.value * constraint.value <= 4 * 1024 * 1024 + 1);
  });

  it('直传 query 带齐元信息并做 URL 编码', () => {
    const query = plugin.buildAssetQuery('req-1', {
      key: 'abc',
      nodeName: '图标 A',
      field: 'slice',
      kind: 'icon_slice',
      mimeType: 'image/svg+xml',
      byteLength: 512,
    });
    assert.match(query, /^requestId=req-1&/);
    assert.match(query, /nodeName=%E5%9B%BE%E6%A0%87%20A/);
    assert.match(query, /mime=image%2Fsvg%2Bxml/);
    assert.match(query, /byteLength=512/);
  });

  it('宿主无 jsDesign.fetch 时能识别，toUint8 兼容多种字节形态', () => {
    assert.equal(plugin.hasHostFetch(), false);
    assert.equal(plugin.toUint8([1, 2, 3]).length, 3);
    assert.equal(plugin.toUint8(new Uint8Array([1, 2, 3])).byteLength, 3);
    assert.equal(plugin.toUint8(null), undefined);
  });
});

describe('fileName 取值优先级', () => {
  it('宿主可读名压过链接里的 fileKey', () => {
    assert.equal(
      plugin.resolveFileName({ fileKey: 'pEgzR6' }, { rootName: '临沂大屏', fileKey: 'pEgzR6' }),
      '临沂大屏'
    );
  });

  it('宿主机读不到名字时退回 fileKey，再退回链接里的 fileKey', () => {
    assert.equal(plugin.resolveFileName({ fileKey: 'pEgzR6' }, { fileKey: 'hostKey' }), 'hostKey');
    assert.equal(plugin.resolveFileName({ fileKey: 'pEgzR6' }, {}), 'pEgzR6');
  });

  it('没有元信息时不产出 fileName', () => {
    assert.equal(plugin.resolveFileName(undefined, {}), undefined);
    assert.equal(plugin.resolveFileName({}, {}), undefined);
  });

  it('无宿主环境下不抛错（Node 里 jsDesign 未定义）', () => {
    assert.equal(plugin.resolveFileName({ fileKey: 'pEgzR6' }), 'pEgzR6');
    assert.equal(plugin.resolveFileName(), undefined);
  });
});

describe('current page 浅读回归', () => {
  const source = fs.readFileSync(path.join(__dirname, 'code.js'), 'utf8');

  function node(id, type, extra = {}) {
    return Object.assign(
      {
        id,
        name: `${type} ${id}`,
        type,
        x: 1,
        y: 2,
        width: 100,
        height: 50,
        visible: true,
        locked: false,
        fills: [],
        children: [],
        exportAsync() {
          throw new Error('结构导出不应栅格化节点');
        },
      },
      extra
    );
  }

  // 在 vm 宿主里加载 plugin，只回传请求结果，避免初始化预览定时器干扰。
  function bootPlugin(opts = {}) {
    let page = opts.currentPage;
    const timers = opts.timers || { setTimeout, clearTimeout };
    const pending = [];
    const host = {
      root: { name: 'Design file' },
      currentPage: page,
      getNodeById(id) {
        if (opts.getNodeById) return opts.getNodeById(id);
        if (!page || !page.children) return null;
        return page.children.find((child) => child.id === id) || null;
      },
      getImageByHash() {
        throw new Error('结构导出不应加载图片字节');
      },
      showUI() {},
      on() {},
      ui: {
        postMessage(msg) {
          if (!msg || !['fetch-node-result', 'export-assets-result'].includes(msg.type)) return;
          const resolve = pending.shift();
          if (resolve) resolve(msg);
        },
      },
    };
    if (opts.configure) opts.configure(host);
    const context = vm.createContext({
      jsDesign: host,
      __html__: '',
      setTimeout: timers.setTimeout,
      clearTimeout: timers.clearTimeout,
    });
    vm.runInContext(source, context);
    if (context.previewTimer) timers.clearTimeout(context.previewTimer);

    function send(msg) {
      return new Promise((resolve) => {
        pending.push(resolve);
        host.ui.onmessage(
          Object.assign({ type: 'fetch-node', requestId: 'req' }, msg)
        );
      });
    }
    return { host, send, context, timers };
  }

  function trackYields() {
    const calls = [];
    return {
      calls,
      setTimeout(fn, ms) {
        calls.push(ms);
        if (ms === 0) queueMicrotask(fn);
        return calls.length;
      },
      clearTimeout() {},
    };
  }

  it('未选中节点时当前页和指定节点均可读取，且不读取或修改 selection', async () => {
    const frame = node('11:2', 'FRAME');
    const page = node('11:0', 'PAGE', { children: [frame] });
    let selectionReads = 0;
    Object.defineProperty(page, 'selection', {
      get() {
        selectionReads++;
        return [];
      },
      set() { throw new Error('读取请求不得修改 selection'); },
    });
    const lookups = [];
    const { send } = bootPlugin({
      currentPage: page,
      getNodeById(id) {
        lookups.push(id);
        return id === frame.id ? frame : null;
      },
    });

    const current = await send({ nodeId: '__current_page__' });
    assert.equal(current.ok, true, current.error);
    assert.equal(current.payload.root.id, page.id);
    assert.equal(current.payload.root.children[0].id, frame.id);
    assert.deepEqual(lookups, []);

    const explicit = await send({ nodeId: frame.id });
    assert.equal(explicit.ok, true, explicit.error);
    assert.equal(explicit.payload.root.id, frame.id);
    assert.deepEqual(lookups, [frame.id]);
    assert.equal(selectionReads, 0);
  });

  it('冒号和连字符查找首次抛错后，另一种格式成功仍返回节点', async () => {
    for (const [requested, alternate] of [['12:2', '12-2'], ['12-2', '12:2']]) {
      const frame = node('12:2', 'FRAME');
      const calls = [];
      const { send } = bootPlugin({
        currentPage: node('12:0', 'PAGE'),
        getNodeById(id) {
          calls.push(id);
          if (id === requested) throw new Error('此格式宿主不接受');
          return id === alternate ? frame : null;
        },
      });

      const result = await send({ nodeId: requested });
      assert.equal(result.ok, true, result.error);
      assert.equal(result.payload.root.id, frame.id);
      assert.deepEqual(calls, [requested, alternate]);
    }
  });

  it('两种格式均查无节点时提示不存在，不伪装成宿主异常', async () => {
    const calls = [];
    const { send } = bootPlugin({
      currentPage: node('13:0', 'PAGE'),
      getNodeById(id) { calls.push(id); return null; },
    });

    const result = await send({ nodeId: '13:2' });
    assert.equal(result.ok, false);
    assert.match(result.error, /找不到节点 13:2/);
    assert.doesNotMatch(result.error, /HOST_NODE_LOOKUP_FAILED/);
    assert.deepEqual(calls, ['13:2', '13-2']);
  });

  it('未找到节点且任一格式抛错时保留宿主错误、目标 id 和原始原因', async () => {
    for (const throws of [['14:2'], ['14-2'], ['14:2', '14-2']]) {
      const calls = [];
      const { send } = bootPlugin({
        currentPage: node('14:0', 'PAGE'),
        getNodeById(id) {
          calls.push(id);
          if (throws.includes(id)) throw new Error('host denied ' + id);
          return null;
        },
      });

      const result = await send({ nodeId: '14:2' });
      assert.equal(result.ok, false);
      assert.equal(result.requestId, 'req');
      assert.match(result.error, /宿主节点查找失败.*HOST_NODE_LOOKUP_FAILED/);
      assert.match(result.error, /目标 id: 14:2/);
      assert.doesNotMatch(result.error, /找不到节点/);
      for (const id of throws) assert.ok(result.error.includes('host denied ' + id));
      assert.deepEqual(calls, ['14:2', '14-2']);
    }
  });

  it('批量切图首次查找与导出时的宿主查找异常仅影响当前项', async () => {
    const good = node('15:good', 'RECTANGLE', {
      exportAsync() { return Promise.resolve(new Uint8Array([137, 80, 78, 71])); },
    });
    const late = node('15:late', 'RECTANGLE');
    let lateCalls = 0;
    const { send } = bootPlugin({
      currentPage: node('15:0', 'PAGE'),
      timers: trackYields(),
      configure(host) {
        host.base64Encode = (bytes) => Buffer.from(bytes).toString('base64');
      },
      getNodeById(id) {
        if (id === '15:bad' || id === '15-bad') throw new Error('initial lookup denied');
        if (id === late.id && lateCalls++ === 0) return late;
        if (id === late.id || id === '15-late') throw new Error('export lookup denied');
        return id === good.id ? good : null;
      },
    });

    const result = await send({
      type: 'export-assets',
      nodeIds: ['15:bad', '15:missing', late.id, good.id],
    });
    assert.equal(result.ok, true, result.error);
    assert.equal(result.assets.length, 1);
    assert.equal(result.assets[0].nodeId, good.id);
    assert.equal(result.skipped.length, 3);
    for (const [key, cause] of [['15:bad', 'initial lookup denied'], [late.id, 'export lookup denied']]) {
      const skipped = result.skipped.find((item) => item.key === key);
      assert.ok(skipped, key);
      assert.match(skipped.reason, /HOST_NODE_LOOKUP_FAILED/);
      assert.ok(skipped.reason.includes('目标 id: ' + key));
      assert.ok(skipped.reason.includes(cause));
    }
    const missing = result.skipped.find((item) => item.key === '15:missing');
    assert.match(missing.reason, /当前文件中找不到该节点/);
    assert.doesNotMatch(missing.reason, /HOST_NODE_LOOKUP_FAILED/);
  });

  it('maxDepth 0 仅标记容器，不读取 children getter，真正叶子不标记', async () => {
    const frame = node('depth:0', 'FRAME');
    Object.defineProperty(frame, 'children', {
      get() { throw new Error('深度边界不应读取 children'); },
    });
    const leaf = node('depth:leaf', 'RECTANGLE');
    delete leaf.children;
    const empty = node('depth:empty', 'FRAME');
    const page = node('depth:page', 'PAGE', { children: [frame, leaf, empty] });
    const { send } = bootPlugin({ currentPage: page });

    for (const root of [frame, leaf, empty]) {
      const result = await send({ nodeId: root.id, meta: { maxDepth: 0 } });
      assert.equal(result.ok, true, result.error);
      assert.equal(result.payload.meta.maxDepth, 0);
      assert.equal(result.payload.meta.truncated, false);
      assert.equal(result.payload.root.children.length, 0);
      assert.equal(result.payload.root.childrenOmitted, root === leaf ? undefined : true);
    }
  });

  it('maxDepth 1 仅标记未展开的子容器，保留已展开根与真正叶子', async () => {
    const frame = node('depth:frame', 'FRAME');
    Object.defineProperty(frame, 'children', {
      get() { throw new Error('深度边界不应读取 grandchildren'); },
    });
    const leaf = node('depth:leaf', 'RECTANGLE');
    delete leaf.children;
    const root = node('depth:root', 'FRAME', { children: [frame, leaf] });
    const page = node('depth:page', 'PAGE', { children: [root] });
    const { send } = bootPlugin({ currentPage: page });

    const result = await send({ nodeId: root.id, meta: { maxDepth: 1 } });

    assert.equal(result.ok, true, result.error);
    assert.equal(result.payload.meta.truncated, false);
    assert.equal(result.payload.root.childrenOmitted, undefined);
    assert.equal(result.payload.root.children.length, 2);
    assert.equal(result.payload.root.children[0].childrenOmitted, true);
    assert.equal(result.payload.root.children[0].children.length, 0);
    assert.equal(result.payload.root.children[1].childrenOmitted, undefined);
    assert.equal(result.payload.root.children[1].children.length, 0);
  });

  it('当前页一级真正叶子不标记 childrenOmitted', async () => {
    const leaf = node('page:leaf', 'TEXT', { characters: '叶子' });
    delete leaf.children;
    const page = node('page:root', 'PAGE', { children: [leaf] });
    const { send } = bootPlugin({ currentPage: page });

    const result = await send({ nodeId: '__current_page__' });

    assert.equal(result.ok, true, result.error);
    assert.equal(result.payload.root.childrenOmitted, undefined);
    assert.equal(result.payload.root.children[0].childrenOmitted, undefined);
    assert.equal(result.payload.root.children[0].children.length, 0);
  });

  it('MCP 每 30 个节点调度一次，小树无需调度', async () => {
    for (const size of [1, 29, 30, 31, 59, 60, 61]) {
      const root = node('schedule:root', 'FRAME', {
        children: Array.from({ length: size - 1 }, (_, i) => node(`schedule:${i}`, 'RECTANGLE')),
      });
      const page = node('schedule:page', 'PAGE', { children: [root] });
      const timers = trackYields();
      const { send } = bootPlugin({ currentPage: page, timers });
      const scheduledAfterLoad = timers.calls.length;

      const result = await send({ nodeId: root.id });

      assert.equal(result.ok, true, result.error);
      assert.equal(result.payload.root.children.length, size - 1);
      assert.equal(timers.calls.length - scheduledAfterLoad, Math.floor(size / 30), `节点数 ${size}`);
      assert.ok(timers.calls.slice(scheduledAfterLoad).every((ms) => ms === 0));
    }
  });

  it('MCP 调度计数跨子树和深度共享，每次请求重新计数', async () => {
    const root = node('shared:root', 'FRAME', {
      children: Array.from({ length: 30 }, (_, i) => node(`shared:${i}`, 'FRAME', {
        children: [node(`shared:${i}:leaf`, 'RECTANGLE')],
      })),
    });
    const page = node('shared:page', 'PAGE', { children: [root] });
    const timers = trackYields();
    const { send } = bootPlugin({ currentPage: page, timers });

    for (let request = 0; request < 2; request++) {
      const before = timers.calls.length;
      const result = await send({ nodeId: root.id });
      assert.equal(result.ok, true, result.error);
      assert.equal(timers.calls.length - before, 2);
      assert.equal(result.payload.root.children.length, 30);
      for (const child of result.payload.root.children) {
        assert.equal(child.children.length, 1);
        assert.equal(child.childrenOmitted, undefined);
        assert.equal(child.children[0].childrenOmitted, undefined);
      }
    }
  });

  it('MCP 大树保留 2000 节点上限和截断标记，调度次数按整树计算', async () => {
    for (const size of [2000, 2101]) {
      const root = node('large:root', 'FRAME', {
        children: Array.from({ length: size - 1 }, (_, i) => node(`large:${i}`, 'RECTANGLE')),
      });
      root.children.splice(10, 0, node('large:hidden', 'FRAME', { visible: false }));
      const page = node('large:page', 'PAGE', { children: [root] });
      const timers = trackYields();
      const { send } = bootPlugin({ currentPage: page, timers });
      const before = timers.calls.length;

      const result = await send({ nodeId: root.id });

      assert.equal(result.ok, true, result.error);
      assert.equal(result.payload.root.children.length + 1, 2000);
      assert.equal(result.payload.meta.truncated, size > 2000);
      assert.equal(timers.calls.length - before, 66);
      assert.equal(result.payload.root.children.some((child) => child.id === 'large:hidden'), false);
    }
  });

  it('preview/full 保留原调度与节点上限语义，完整读取不标记 childrenOmitted', async () => {
    const root = node('modes:root', 'FRAME', {
      width: 0,
      height: 0,
      children: Array.from({ length: 405 }, (_, i) => node(`modes:${i}`, 'RECTANGLE')),
    });
    const page = node('modes:page', 'PAGE', { children: [root] });
    const timers = trackYields();
    const { context } = bootPlugin({ currentPage: page, timers });

    for (const [mode, count, yields, truncated] of [
      ['preview', 400, 13, true],
      ['full', 406, 33, false],
    ]) {
      const before = timers.calls.length;
      const payload = await context.buildPayloadFromNode(root, {}, { mode });
      assert.equal(payload.root.children.length + 1, count);
      assert.equal(payload.meta.truncated, truncated);
      assert.equal(payload.meta.assetsSkipped, mode === 'preview' ? true : undefined);
      assert.equal(timers.calls.length - before, yields);
      assert.equal(payload.root.childrenOmitted, undefined);
      assert.ok(payload.root.children.every((child) => child.childrenOmitted === undefined));
    }
  });

  it('多个一级子节点 children getter 抛错仍成功（FRAME/TEXT/INSTANCE）', async () => {
    const frame = node('2:1', 'FRAME');
    Object.defineProperty(frame, 'children', {
      get() {
        throw new Error('浅读不应访问 grandchildren');
      },
    });
    const text = node('2:2', 'TEXT', { characters: '你好' });
    Object.defineProperty(text, 'children', {
      get() {
        throw new Error('浅读不应访问 grandchildren');
      },
    });
    const instance = node('2:3', 'INSTANCE');
    Object.defineProperty(instance, 'children', {
      get() {
        throw new Error('浅读不应访问 grandchildren');
      },
    });
    const page = node('2:0', 'PAGE', { children: [frame, text, instance] });
    const { send } = bootPlugin({ currentPage: page });

    const result = await send({ nodeId: '__current_page__' });

    assert.equal(result.ok, true, result.error);
    assert.equal(result.payload.root.children.length, 3);
    assert.deepEqual(
      Array.from(result.payload.root.children, (child) => child.id),
      ['2:1', '2:2', '2:3']
    );
    assert.deepEqual(
      Array.from(result.payload.root.children, (child) => child.type),
      ['FRAME', 'TEXT', 'INSTANCE']
    );
    for (const child of Array.from(result.payload.root.children)) {
      assert.equal(child.children.length, 0);
      assert.deepEqual(Array.from(child.children), []);
      assert.equal(child.childrenOmitted, true);
    }
    assert.equal(result.payload.root.children[0].box.w, 100);
    assert.equal(result.payload.root.children[1].text.characters, '你好');
  });

  it('__current_page__ 没有 meta 依旧浅读（强制深度 1）', async () => {
    const page = node('3:0', 'PAGE', { children: [node('3:1', 'FRAME')] });
    const { send } = bootPlugin({ currentPage: page });

    const result = await send({ nodeId: '__current_page__' });

    assert.equal(result.ok, true, result.error);
    assert.equal(result.payload.meta.maxDepth, 1);
    assert.equal(result.payload.meta.assetsSkipped, true);
    assert.equal(result.payload.root.children[0].children.length, 0);
  });

  it('宿主定时器不执行时当前页仍完成（绕过 yieldHost）', async () => {
    const calls = [];
    const timers = {
      setTimeout(fn, ms) {
        calls.push({ fn, ms });
        return calls.length;
      },
      clearTimeout() {},
    };
    const page = node('4:0', 'PAGE', { children: [node('4:1', 'FRAME')] });
    const { send } = bootPlugin({ currentPage: page, timers });
    const scheduledAfterLoad = calls.length;

    const result = await send({ nodeId: '__current_page__' });

    assert.equal(result.ok, true, result.error);
    assert.equal(result.payload.root.children[0].id, '4:1');
    // 当前页浅读不得再调度任何定时器（初始化预览定时器除外）
    assert.equal(calls.length, scheduledAfterLoad);
  });

  it('当前页 getter 同步抛错返回错误，且后续普通请求可恢复', async () => {
    const explicit = node('5:2', 'FRAME');
    const page = node('5:0', 'PAGE', { children: [explicit] });
    const { host, send } = bootPlugin({
      currentPage: page,
      getNodeById: (id) => (id === explicit.id ? explicit : null),
      configure(h) {
        Object.defineProperty(h, 'currentPage', {
          configurable: true,
          get() {
            throw new Error('currentPage 读取失败');
          },
        });
      },
    });

    const failed = await send({ nodeId: '__current_page__' });
    assert.equal(failed.ok, false);
    assert.equal(failed.requestId, 'req');
    assert.match(failed.error, /currentPage 读取失败/);

    // 还原当前页后可正常恢复：mcpExporting 已复位，handler 仍可用
    Object.defineProperty(host, 'currentPage', {
      configurable: true,
      value: page,
    });
    const ok = await send({ nodeId: explicit.id });
    assert.equal(ok.ok, true, ok.error);
    assert.equal(ok.payload.root.id, explicit.id);
  });

  it('原显式节点深读仍递归导出后代', async () => {
    const leaf = node('6:3', 'RECTANGLE');
    const frame = node('6:2', 'FRAME', { children: [leaf] });
    const page = node('6:0', 'PAGE', { children: [frame] });
    const { send } = bootPlugin({
      currentPage: page,
      getNodeById: (id) => (id === frame.id ? frame : null),
    });

    const result = await send({ nodeId: frame.id });

    assert.equal(result.ok, true, result.error);
    assert.equal(result.payload.root.id, frame.id);
    assert.equal(result.payload.root.children[0].id, leaf.id);
    assert.equal(result.payload.meta.maxDepth, undefined);
  });

  it('page.children getter 抛错时返回 ok:false 并带原始错误，不伪装空页', async () => {
    const page = node('7:0', 'PAGE');
    Object.defineProperty(page, 'children', {
      get() {
        throw new Error('children 读取炸了');
      },
    });
    const { send } = bootPlugin({ currentPage: page });

    const result = await send({ nodeId: '__current_page__' });

    assert.equal(result.ok, false);
    assert.equal(result.requestId, 'req');
    assert.match(result.error, /children 读取炸了/);
  });

  it('page.children 返回非法值时返回 ok:false', async () => {
    const page = node('8:0', 'PAGE', { children: null });
    const { send } = bootPlugin({ currentPage: page });

    const result = await send({ nodeId: '__current_page__' });

    assert.equal(result.ok, false);
    assert.equal(result.requestId, 'req');
    assert.match(result.error, /children/);
  });

  it('page.children 真为 [] 时返回成功空页', async () => {
    const page = node('9:0', 'PAGE', { children: [] });
    const { send } = bootPlugin({ currentPage: page });

    const result = await send({ nodeId: '__current_page__' });

    assert.equal(result.ok, true, result.error);
    assert.equal(result.payload.root.id, '9:0');
    assert.equal(result.payload.root.children.length, 0);
    assert.equal(result.payload.meta.maxDepth, 1);
    assert.equal(result.payload.meta.assetsSkipped, true);
  });

  it('page.id 不可读时返回错误', async () => {
    const page = node('10:0', 'PAGE', { children: [] });
    Object.defineProperty(page, 'id', {
      get() {
        throw new Error('id 读取失败');
      },
    });
    const { send } = bootPlugin({ currentPage: page });

    const result = await send({ nodeId: '__current_page__' });

    assert.equal(result.ok, false);
    assert.equal(result.requestId, 'req');
    assert.match(result.error, /id 读取失败/);
  });
});
