import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { DesignStore } from './store.js';
import { handleToolCall, toolDefinitions, type ToolContext } from './tools.js';
import { startLocalBridge, DEFAULT_HTTP_PORT } from './server.js';
import { createLocalToolContext } from './local.js';
import {
  bridgeBase,
  createRemoteToolContext,
  fetchHealth,
  syncLatest,
} from './remote.js';

const port = Number(process.env.JSDESIGN_MCP_PORT || DEFAULT_HTTP_PORT);
let local: ToolContext | undefined;
let remoteStore: DesignStore | undefined;
let checking: ReturnType<typeof joinOrHost> | undefined;

async function joinOrHost() {
  if (remoteStore) {
    try {
      return await fetchHealth(port);
    } catch {
      // 原监听进程退出时，由仍在运行的 MCP 竞争接管端口。
    }
  }
  const store = new DesignStore();
  try {
    const { bridge } = await startLocalBridge(port, { store });
    local = createLocalToolContext(store, bridge);
    remoteStore = undefined;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw err;
    try {
      const health = await fetchHealth(port);
      remoteStore ??= store;
      return health;
    } catch {
      throw new Error(`本机端口 ${port} 已被占用，未检测到可复用的即时设计服务。`);
    }
  }
}

function checkListener() {
  if (local) return Promise.resolve();
  checking ??= joinOrHost().finally(() => { checking = undefined; });
  return checking;
}

async function startMcp(): Promise<void> {
  const server = new Server(
    { name: 'jsdesign-mcp', version: '0.3.0' },
    { capabilities: { tools: {} } }
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: toolDefinitions,
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const name = request.params.name;
    const args = (request.params.arguments || {}) as Record<string, unknown>;

    try {
      const shared = await checkListener();
      if (name === 'get_plugin_status') {
        const health = shared ?? await fetchHealth(port);
        const text = JSON.stringify({
          pluginConnected: health.pluginConnected,
          connectionCount: health.connectionCount,
          hasCachedData: health.hasData,
          cachedRoot: health.rootName,
          lastPollAt: health.lastPollAt,
          pendingJobs: health.pendingJobs,
          bridge: bridgeBase(port),
        }, null, 2);
        return { content: [{ type: 'text' as const, text }] };
      }
      if (local) return handleToolCall(name, args, local);
      const store = remoteStore!;
      if (name !== 'get_node_by_url' && name !== 'get_current_page') {
        await syncLatest(port, store);
      }
      return handleToolCall(name, args, createRemoteToolContext(port, store));
    } catch (err) {
      const text = err instanceof Error ? err.message : String(err);
      return { isError: true, content: [{ type: 'text' as const, text }] };
    }
  });

  const transport = new StdioServerTransport();
  await server.connect(transport);
  if (!local) {
    const timer = setInterval(() => {
      checkListener().then(() => {
        if (local) clearInterval(timer);
      }).catch((err) => console.error('[jsdesign-mcp]', err.message));
    }, 5000);
    timer.unref();
  }
}

// 长轮询会让事件循环保持活跃，stdio 断开时不能留下占用端口的进程。
process.stdin.once('end', () => process.exit(0));
await checkListener();
await startMcp();
