import {
  startLocalBridge,
  DEFAULT_HTTP_PORT,
  DEFAULT_BRIDGE_IDLE_MS,
} from './server.js';

const port = Number(process.env.JSDESIGN_MCP_PORT || DEFAULT_HTTP_PORT);
const idleRaw = process.env.JSDESIGN_MCP_BRIDGE_IDLE_MS;
const idleMs =
  idleRaw === undefined ? DEFAULT_BRIDGE_IDLE_MS : Number(idleRaw);

try {
  await startLocalBridge(port, { idleMs });
  console.error(
    `[jsdesign-mcp] bridge ready (HTTP long-poll, no MCP stdio)${
      idleMs > 0 ? `; idle exit ${idleMs}ms` : ''
    }`
  );
} catch (err) {
  const message = err instanceof Error ? err.message : String(err);
  if (message.includes('EADDRINUSE')) {
    console.error(
      `[jsdesign-mcp] 端口 ${port} 已占用。MCP 已内置桥接服务，无需重复启动。`
    );
    process.exit(1);
  }
  console.error('[jsdesign-mcp] failed to start bridge:', message);
  process.exit(1);
}
