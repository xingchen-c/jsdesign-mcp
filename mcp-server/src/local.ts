import type { PluginBridge } from './bridge.js';
import type { DesignStore } from './store.js';
import type { ToolContext } from './tools.js';

/** 本机和复用本机端口的 MCP 共用同一条写入路径。 */
export function createLocalToolContext(store: DesignStore, bridge: PluginBridge): ToolContext {
  return {
    store,
    bridge: {
      get pluginConnected() { return bridge.pluginConnected; },
      get connectionCount() { return bridge.connectionCount; },
      async fetchNode(nodeId, meta) {
        const payload = await bridge.fetchNode(nodeId, meta);
        if (!payload.meta.fileName && meta?.fileKey) payload.meta.fileName = meta.fileKey;
        store.set(payload);
        return payload;
      },
      fetchAssets(req) {
        return bridge.fetchAssets(req, (items) => store.attachAssets(items));
      },
    },
  };
}
