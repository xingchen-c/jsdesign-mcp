import type { AssetExportResult, AssetManifestItem } from './types.js';
import { isDesignPayload } from './types.js';
import type { DesignStore } from './store.js';
import type { ToolContext } from './tools.js';
import { DEFAULT_HTTP_PORT } from './http.js';

export function bridgeBase(port = DEFAULT_HTTP_PORT): string {
  return `http://127.0.0.1:${port}`;
}

export async function fetchHealth(port = DEFAULT_HTTP_PORT) {
  const res = await fetch(`${bridgeBase(port)}/health`, { signal: AbortSignal.timeout(1500) });
  if (!res.ok) throw new Error(`health HTTP ${res.status}`);
  const health = (await res.json()) as {
    ok: boolean;
    role?: string;
    pluginConnected: boolean;
    connectionCount: number;
    hasData: boolean;
    rootName: string | null;
    lastPollAt?: number | null;
    pendingJobs?: unknown[];
  };
  if (!health.ok || health.role !== 'bridge' || typeof health.pluginConnected !== 'boolean') {
    throw new Error('不是即时设计桥接服务');
  }
  return health;
}

export async function syncLatest(port: number, store: DesignStore): Promise<void> {
  try {
    const res = await fetch(`${bridgeBase(port)}/internal/latest?version=${store.version}`);
    if (res.status === 204) return;
    const body = (await res.json()) as {
      version: string;
      payload?: unknown;
      assets?: AssetManifestItem[];
    };
    if (res.ok && isDesignPayload(body.payload)) {
      store.loadSnapshot(body.payload, body.version);
    } else if (res.status === 404 && body.version) {
      store.loadSnapshot(null, body.version, body.assets);
    }
  } catch {
    // Bridge 离线时沿用最近一次快照。
  }
}

export function createRemoteToolContext(
  port: number,
  localStore: DesignStore
): ToolContext {
  const bridge: ToolContext['bridge'] = {
    pluginConnected: false,
    connectionCount: 0,
    async fetchNode(nodeId, meta) {
      const res = await fetch(`${bridgeBase(port)}/internal/fetch-node`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ nodeId, meta }),
      });
      const body = (await res.json()) as {
        ok?: boolean;
        version: string;
        payload?: unknown;
        error?: string;
      };
      if (!res.ok || !body.ok || !isDesignPayload(body.payload)) {
        throw new Error(body.error || `bridge error HTTP ${res.status}`);
      }
      localStore.loadSnapshot(body.payload, body.version);
      return body.payload;
    },
    /** 按需切图由监听端落盘，下一次缓存查询再同步快照。 */
    async fetchAssets(req: { nodeIds?: string[]; refs?: string[] }) {
      const res = await fetch(`${bridgeBase(port)}/internal/export-assets`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          nodeIds: req.nodeIds || [],
          refs: req.refs || [],
        }),
      });
      const body = (await res.json()) as Partial<AssetExportResult> & {
        ok?: boolean;
        error?: string;
      };
      if (!res.ok || !body.ok) {
        throw new Error(body.error || `bridge error HTTP ${res.status}`);
      }
      return { items: body.items ?? [], skipped: body.skipped ?? [] };
    },
  };

  return { store: localStore, bridge };
}
