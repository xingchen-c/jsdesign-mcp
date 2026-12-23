import { randomUUID } from 'node:crypto';
import type { AssetExportResult, AssetManifestItem, DesignPayload } from './types.js';
import { isDesignPayload } from './types.js';

export type FetchNodeMeta = {
  fileKey?: string;
  pageId?: string;
  url?: string;
  /** Maximum descendant depth; root is depth 0. Omit for full recursion. */
  maxDepth?: number;
};

/**
 * 下发给插件的任务。
 * - payload：拉节点结构与样式（不带任何字节）
 * - assets：按需切图，字节由插件经 jsDesign.fetch 直传 /plugin/asset-bin 落盘
 */
export type FetchJob = {
  requestId: string;
  kind: 'payload' | 'assets';
  nodeId?: string;
  nodeIds?: string[];
  refs?: string[];
  meta: Record<string, unknown>;
};

type PendingPayload = {
  resolve: (payload: DesignPayload) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

type PendingAssets = {
  items: AssetManifestItem[];
  resolve: (result: AssetExportResult) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

type WaitingPoller = {
  sessionId: string;
  resolve: (job: FetchJob | null) => void;
  timer: ReturnType<typeof setTimeout>;
};

export type JobStage = 'queued' | 'dispatched' | 'received' | 'returning';

type PendingJob = {
  requestId: string;
  target: string;
  stage: JobStage;
  expiresAt: number;
};

const PAYLOAD_TIMEOUT_MS = 60_000;
const ASSET_TIMEOUT_MS = 120_000;
const SESSION_TIMEOUT_MS = 60_000;
const PLUGIN_NOT_CONNECTED = '即时设计插件未连接。请在桌面端打开本插件，插件会自动连接，并保持插件窗口打开。';
const STAGES: JobStage[] = ['queued', 'dispatched', 'received', 'returning'];
const STAGE_LABELS: Record<JobStage, string> = {
  queued: '排队中',
  dispatched: '已下发，插件尚未确认接收',
  received: '插件已接收，正在处理',
  returning: '结果回传中',
};

/**
 * HTTP long-poll bridge between MCP and Instant Design plugin UI.
 * (Plugin UI often blocks WebSocket; fetch/long-poll works.)
 */
export class PluginBridge {
  private sessions = new Map<string, { connectedAt: number; lastPollAt: number | null }>();
  private pendingPayload = new Map<string, PendingPayload>();
  private pendingAssets = new Map<string, PendingAssets>();
  private jobs = new Map<string, PendingJob>();
  private queue: FetchJob[] = [];
  private waiters: WaitingPoller[] = [];
  private latestPollAt: number | null = null;
  private readonly timeoutMs: number;
  private readonly assetTimeoutMs: number;
  private readonly sessionTimeoutMs: number;

  constructor(
    timeoutMs = PAYLOAD_TIMEOUT_MS,
    assetTimeoutMs = ASSET_TIMEOUT_MS,
    sessionTimeoutMs = SESSION_TIMEOUT_MS
  ) {
    this.timeoutMs = timeoutMs;
    this.assetTimeoutMs = assetTimeoutMs;
    this.sessionTimeoutMs = sessionTimeoutMs;
  }

  get pluginConnected(): boolean {
    this.expireSessions();
    return this.sessions.size > 0;
  }

  get connectionCount(): number {
    this.expireSessions();
    return this.sessions.size;
  }

  get lastPollAt(): number | null {
    return this.latestPollAt;
  }

  get pendingJobs(): Array<Pick<PendingJob, 'requestId' | 'target' | 'stage'>> {
    for (const requestId of this.jobs.keys()) this.getJob(requestId);
    return [...this.jobs.values()].map(({ requestId, target, stage }) => ({
      requestId, target, stage,
    }));
  }

  connect(): { sessionId: string } {
    this.expireSessions();
    const sessionId = randomUUID();
    this.sessions.set(sessionId, { connectedAt: Date.now(), lastPollAt: null });
    return { sessionId };
  }

  disconnect(sessionId?: string): void {
    if (sessionId) this.sessions.delete(sessionId);
    else this.sessions.clear();
    for (const waiter of [...this.waiters]) {
      if (!sessionId || waiter.sessionId === sessionId) waiter.resolve(null);
    }
  }

  touch(sessionId: string): boolean {
    this.expireSessions();
    return this.sessions.has(sessionId);
  }

  private expireSessions(): void {
    const now = Date.now();
    for (const [sessionId, session] of this.sessions) {
      if (now - (session.lastPollAt ?? session.connectedAt) >= this.sessionTimeoutMs) {
        this.disconnect(sessionId);
      }
    }
  }

  /** Plugin long-poll: wait until a fetch job is available. */
  waitForJob(sessionId: string, waitMs = 25000, signal?: AbortSignal): Promise<FetchJob | null> {
    this.expireSessions();
    const session = this.sessions.get(sessionId);
    if (!session) {
      return Promise.reject(new Error('session invalid; please reconnect'));
    }
    if (signal?.aborted) return Promise.resolve(null);
    this.latestPollAt = session.lastPollAt = Date.now();

    while (this.queue.length) {
      const job = this.queue.shift()!;
      const pending = this.getJob(job.requestId);
      if (!pending) continue;
      pending.stage = 'dispatched';
      return Promise.resolve(job);
    }

    return new Promise((resolve) => {
      const cancel = () => waiter.resolve(null);
      const waiter: WaitingPoller = {
        sessionId,
        resolve: (job) => {
          clearTimeout(waiter.timer);
          this.waiters = this.waiters.filter((w) => w !== waiter);
          signal?.removeEventListener('abort', cancel);
          resolve(job);
        },
        timer: setTimeout(cancel, waitMs),
      };
      this.waiters.push(waiter);
      signal?.addEventListener('abort', cancel, { once: true });
    });
  }

  private enqueue(job: FetchJob): void {
    this.expireSessions();
    const pending = this.getJob(job.requestId);
    if (!pending) return;
    const waiter = this.waiters.shift();
    if (waiter) {
      pending.stage = 'dispatched';
      waiter.resolve(job);
      return;
    }
    this.queue.push(job);
  }

  private requirePlugin(): void {
    if (!this.pluginConnected) {
      throw new Error(PLUGIN_NOT_CONNECTED);
    }
  }

  reportProgress(requestId: string, stage: 'received' | 'returning'): boolean {
    const pending = this.getJob(requestId);
    if (!pending || pending.stage === 'queued') return false;
    if (STAGES.indexOf(stage) < STAGES.indexOf(pending.stage)) return false;
    pending.stage = stage;
    return true;
  }

  private getJob(requestId: string): PendingJob | undefined {
    const job = this.jobs.get(requestId);
    if (job && job.expiresAt <= Date.now()) {
      this.timeoutJob(requestId);
      return undefined;
    }
    return job;
  }

  private timeoutJob(requestId: string): void {
    const job = this.jobs.get(requestId);
    const payload = this.pendingPayload.get(requestId);
    const assets = this.pendingAssets.get(requestId);
    const pending = payload ?? assets;
    if (!job || !pending) return;
    this.removeJob(requestId);
    clearTimeout(pending.timer);
    this.pendingPayload.delete(requestId);
    this.pendingAssets.delete(requestId);
    const poll = this.latestPollAt === null
      ? '插件尚未轮询'
      : `最后轮询距今 ${Date.now() - this.latestPollAt}ms`;
    const detail = job.stage === 'queued' ? `；${poll}` : '';
    const timeout = payload ? this.timeoutMs : this.assetTimeoutMs;
    pending.reject(new Error(
      `${payload ? '拉取节点' : '按需切图'}超时（${timeout}ms）。目标：${job.target}；阶段：${STAGE_LABELS[job.stage]}${detail}。请保持插件窗口打开。`
    ));
  }

  private removeJob(requestId: string): void {
    this.jobs.delete(requestId);
    this.queue = this.queue.filter((job) => job.requestId !== requestId);
  }

  /** MCP asks plugin to export a node. */
  fetchNode(
    nodeId: string,
    meta?: FetchNodeMeta
  ): Promise<DesignPayload> {
    if (!this.pluginConnected) {
      return Promise.reject(
        new Error(PLUGIN_NOT_CONNECTED)
      );
    }

    const requestId = randomUUID();
    const metaObj = (meta || {}) as Record<string, unknown>;

    return new Promise<DesignPayload>((resolve, reject) => {
      const timer = setTimeout(() => this.timeoutJob(requestId), this.timeoutMs);

      this.pendingPayload.set(requestId, { resolve, reject, timer });
      this.jobs.set(requestId, {
        requestId, target: `节点 ${nodeId}`, stage: 'queued', expiresAt: Date.now() + this.timeoutMs,
      });
      this.enqueue({ requestId, kind: 'payload', nodeId, meta: metaObj });
    });
  }

  /**
   * MCP asks plugin to export assets on demand.
   * nodeIds 走节点切图/图片填充，refs 直接按图片 hash 取字节。
   */
  fetchAssets(
    req: { nodeIds?: string[]; refs?: string[] },
    onSettled?: (items: AssetManifestItem[]) => void
  ): Promise<AssetExportResult> {
    try {
      this.requirePlugin();
    } catch (err) {
      return Promise.reject(err);
    }

    const nodeIds = req.nodeIds || [];
    const refs = req.refs || [];
    if (nodeIds.length === 0 && refs.length === 0) {
      return Promise.reject(new Error('需要 nodeIds 或 refs 至少一项。'));
    }

    const requestId = randomUUID();

    const items: AssetManifestItem[] = [];
    return new Promise<AssetExportResult>((resolve, reject) => {
      const timer = setTimeout(() => this.timeoutJob(requestId), this.assetTimeoutMs);

      this.pendingAssets.set(requestId, { resolve, reject, timer, items });
      this.jobs.set(requestId, {
        requestId,
        target: [nodeIds.length ? `节点 ${nodeIds.join('、')}` : '', refs.length ? `资源 ${refs.join('、')}` : ''].filter(Boolean).join('；'),
        stage: 'queued',
        expiresAt: Date.now() + this.assetTimeoutMs,
      });
      this.enqueue({ requestId, kind: 'assets', nodeIds, refs, meta: {} });
    }).finally(() => {
      // 超时或插件报错时也要保存已经直传成功的部分。
      if (items.length) onSettled?.(items);
    });
  }

  /**
   * 登记本次任务的资产：直传项在 /plugin/asset-bin 登记，兜底 base64 项在 /plugin/result 登记。
   * 同一 key/路径重复登记直接忽略（插件会把直传项原样回传一次）。
   */
  addAssetResult(requestId: string, item: AssetManifestItem): boolean {
    this.reportProgress(requestId, 'returning');
    const list = this.pendingAssets.get(requestId)?.items;
    if (!list) return false;
    const exists = list.some(
      (existing) =>
        existing.path === item.path || Boolean(item.key && existing.key === item.key)
    );
    if (!exists) list.push(item);
    return true;
  }

  completePayload(
    requestId: string,
    result: { ok: true; payload: DesignPayload } | { ok: false; error: string }
  ): boolean {
    if (!this.getJob(requestId)) return false;
    const pending = this.pendingPayload.get(requestId);
    if (!pending) return false;
    clearTimeout(pending.timer);
    this.pendingPayload.delete(requestId);
    this.removeJob(requestId);

    if (!result.ok) {
      pending.reject(new Error(result.error || '插件返回失败'));
      return true;
    }
    if (!isDesignPayload(result.payload)) {
      pending.reject(new Error('插件返回的数据不是合法 DesignPayload'));
      return true;
    }
    pending.resolve(result.payload);
    return true;
  }

  completeAssets(
    requestId: string,
    result: { ok: true; skipped?: AssetExportResult['skipped'] } | { ok: false; error: string }
  ): boolean {
    if (!this.getJob(requestId)) return false;
    const pending = this.pendingAssets.get(requestId);
    if (!pending) return false;
    clearTimeout(pending.timer);
    this.pendingAssets.delete(requestId);
    this.removeJob(requestId);

    if (!result.ok) {
      pending.reject(new Error(result.error || '插件返回失败'));
      return true;
    }
    pending.resolve({ items: pending.items, skipped: result.skipped ?? [] });
    return true;
  }
}
