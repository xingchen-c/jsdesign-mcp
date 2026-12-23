# JsDesign MCP

从[即时设计](https://js.design)读取当前页面，或按链接、节点 id 获取布局、色值、字号等结构化数据。需要图片或图标时再按需切图。可在 Magpie、Cursor 等支持 stdio 的 MCP 客户端中使用。

当前版本：`0.3.0`（MCP 进程名 `jsdesign-mcp`）。

## 工作方式

**只需要配置 MCP，并在即时设计桌面端打开插件。不用另外启动服务，也不用选中元素。** 两者启动顺序不限，插件会自动连接。

- 先看整个页面：`get_current_page` 读取当前页面及一级子节点。
- 深入某个画板：`get_node_by_url` 可传 `82:2142`、`82-2142` 或 `https://js.design/f/tFH0Pj?p=jku4Hd4Ps7&mode=design&linkelement=82-2142`，也支持 `node-id` / `nodeId`。
- 需要图片时用 `export_assets` 点名导出。选中图层仅影响插件面板里的 JSON 预览。

第一个 MCP 进程内置 HTTP 长轮询服务，只监听 `127.0.0.1:3847`。其他客户端复用它，共享插件和最近一次读取的缓存。监听进程退出后，其他 MCP 在下次调用或定期检查时接管，插件自动重连。切换时正在执行的任务需重新发起。最后一个 MCP 退出后不留后台服务。

## 仓库结构

| 路径 | 职责 |
|------|------|
| `plugin/` | 即时设计本地插件：连接 bridge、按 id 导出节点、选中预览 |
| `mcp-server/` | stdio MCP 服务，内置本机 HTTP 长轮询 |
| `docs/` | 早期设计稿与实现计划（部分描述已过时，以本 README 与源码为准） |

`mcp-server/src` 主要模块：

| 文件 | 职责 |
|------|------|
| `index.ts` | MCP stdio 入口、监听与接管 |
| `local.ts` / `remote.ts` | 本进程执行并写入缓存，或复用已监听的进程 |
| `bridge-main.ts` | 可选的独立调试入口 |
| `server.ts` / `http.ts` | Express：`/health`、插件长轮询、内部 fetch / export-assets、`/plugin/asset-bin` 原始字节落盘 |
| `bridge.ts` | 会话、任务队列（`payload` / `assets` 两类）、超时 |
| `tools.ts` | 9 个 MCP 工具 |
| `url.ts` | 解析 js.design 链接 / 裸节点 id |
| `store.ts` | 内存 + `~/.jsdesign-mcp/` 落盘、按需切图回填、启动时清过期切图 |
| `assets.ts` | 字节/base64 落盘成文件、资产清单 |
| `query.ts` | 缓存上的 overview / find / list / tokens |
| `types.ts` | `DesignPayload` / `DesignNode` |

## 1. 安装

```bash
cd ~/mywork/jsdesign-mcp
npm --prefix mcp-server install --registry https://registry.npmjs.org/
```

`install` 会编译到 `dist/`。从旧版升级时，在原终端用 Ctrl+C 停掉单独运行的服务，执行 `npm run build`，重启客户端中的 MCP 并重新打开插件。

探活：`curl -s http://127.0.0.1:3847/health` 应返回 `"ok":true,"role":"bridge"`。已连接插件时还会有 `"pluginConnected":true`。

端口：`JSDESIGN_MCP_PORT=3847`，修改时需同步插件里的地址。`JSDESIGN_MCP_BRIDGE_IDLE_MS` 仅用于独立调试进程（默认 `300000`，`0` 为不退出）。

切图缓存：bridge 每次启动会清掉 `~/.jsdesign-mcp/assets/` 里超过 7 天未改动的文件，并把索引与节点上指向它们的 `path` 一并摘掉（保留 `ref`，仍可按 ref 重新取图）。`JSDESIGN_MCP_ASSET_MAX_AGE_MS` 可改保留时长，`0` 为不清理。

## 2. 配置 MCP 客户端

在 Magpie 等客户端选择 stdio，命令填 `node`，参数填 `mcp-server/dist/index.js` 的绝对路径。以 Cursor 的 `~/.cursor/mcp.json` 为例：

```json
{
  "mcpServers": {
    "jsdesign": {
      "command": "node",
      "args": ["/Users/lingyun/mywork/jsdesign-mcp/mcp-server/dist/index.js"]
    }
  }
}
```

路径按本机仓库位置改。改了 `mcp-server/src` 之后才需要 `npm run build`，然后在 Cursor MCP 面板重启 `jsdesign`。

## 3. 导入即时设计插件（桌面端）

1. 安装 [桌面客户端](https://js.design/download)
2. **插件 → 开发者 → 导入插件**
3. 选择 `plugin/manifest.json`（或整个 `plugin/` 目录）
4. 运行插件，等待自动连接（状态点变绿）；手动断开后可点 **连接** 恢复
5. 保持插件窗口打开；断开或关掉窗口后 MCP 无法拉节点

插件面板还可展开，预览当前选中图层的规范化 JSON（不含 base64），便于核对导出结果。

## 4. MCP 工具

| Tool | 说明 |
|------|------|
| `get_node_by_url` | **主工具**：解析链接 / `linkelement` / 裸 id，向已连接插件拉节点。只拉结构与样式，**不带图片字节** |
| `get_current_page` | 读取当前页面和一级子节点，用于查看画板分布。要继续展开某个画板，用它的 id 调 `get_node_by_url` |
| `export_assets` | **按需切图**：`ids`（节点 id）或 `refs`（图片 hash）导出成本机文件并返回路径 |
| `get_plugin_status` | 连接数、最后轮询时间 `lastPollAt`（毫秒时间戳）、进行中的任务 `pendingJobs` 和缓存状态 |
| `list_assets` | 列出已落盘的图片 / 切图（本机绝对路径） |
| `get_selection_overview` | 最近一次拉取的概览（meta、tokens、树摘要，深度 3） |
| `get_node` | 在缓存里按 id 或 name（部分匹配）查节点，不访问插件 |
| `list_nodes` | 扁平列出缓存节点的 id / name / type |
| `get_design_tokens` | 最近一次拉取的颜色 / 字号 / 字体 / 圆角 / 间距 |

### 分层读取

```text
get_current_page {"detail":"outline"}                      → 找到目标画板
get_node_by_url {"url":"82:2142","maxDepth":2}            → 展开画板的前两层
get_node_by_url {"url":"82:2150","detail":"full"}         → 读取目标区域的完整数据
```

`maxDepth` 只用于 `get_node_by_url`。根节点深度为 `0`，`1` 读到直接子节点，省略则递归读取，最多 2000 个节点。`childrenOmitted: true` 表示到达深度边界，不能从 `children: []` 推断容器为空。超过节点上限时另有 `overview.meta.truncated: true`。

两个工具都支持 `detail`，只影响返回内容，不改变读取深度：

- `outline`：节点 id、名称、类型、位置尺寸与层级。
- `compact`（默认）：保留文本、样式和资源引用，省去重复的树摘要、设计变量列表、SVG 源码和资源清单。
- `full`：保留原来的完整返回结构。依赖 `overview.root`、`overview.tokens` 或 `assets.items` 的调用方请显式指定此模式。

每次成功读取都会替换上一次的缓存，不会合并不同子树。`get_node`、`get_design_tokens` 等只查询本次读取范围内的数据。Bridge 统一写入缓存，批量导出时图片逐张落盘，任务结束后一次更新清单和节点路径。MCP 按版本同步，缓存未变时不再传输整棵树。

## 5. 按需切图与资源

`get_node_by_url` **不再导出任何字节**（早先整树自动切图会把宿主主线程占死、画布卡住）。资产改由 `export_assets` 按需触发，只导出你点名的节点：

```
AI: get_node_by_url        → 结构 / 样式，图片只有 image.ref（hash）
AI: export_assets {ids,refs} → 插件只导这几项 → 字节直传落盘 → 返回本机路径
```

导出策略（按节点自动选）：

1. **IMAGE 填充** → `getImageByHash().getBytesAsync()`，只读已有图片字节，不触发画布栅格化
2. **图标类 → SVG**（`exportAsync({format:'SVG'})`，失败回退几何拼装）。判据：设计稿里显式设了 SVG 导出设置，或 8–256px 无文字且名称像图标 / 子树含矢量，或 ≤256px 的 VECTOR / 布尔运算
3. **其余一律 PNG**（`exportAsync({format:'PNG', constraint})`）。超过 **4M 像素**预算的按 `SCALE` 降采样，避免一次导出撑住画布。节点显式设了 PNG / JPG / Webp 导出设置时同样走 PNG，不改 SVG
4. 单次最多 **20** 项，超出的会提示再调一次

落盘走文件系统而不是 base64：插件用 `jsDesign.fetch` 把 `Uint8Array` 直接 POST 给 bridge 的 `/plugin/asset-bin`，bridge 从 socket 直接写文件，全程不做 base64 编解码、不进 JSON、不受 payload 体积影响。宿主没有 `jsDesign.fetch` 或直传失败时，才回退到 base64 结果通道（`/plugin/result`），两条路径落盘结果一致。

落盘后：

| 位置 | 内容 |
|------|------|
| `~/.jsdesign-mcp/assets/` | 实际文件（`.svg` / `.png` 等） |
| `~/.jsdesign-mcp/assets.json` | 资产清单（含去重 key） |
| `~/.jsdesign-mcp/latest.json` | 最近一次 `DesignPayload`（节点上带 `path`，SVG 另带 `svg` 源码） |

节点上会出现 `image` / `slice` 的 `path`；用 `list_assets` 看清单，再复制到项目的 `public` / `assets` 后引用。

重复请求同一个图片 hash 时命中磁盘直接复用（`cached: true`），零往返。切图按节点 id **不**做缓存复用——同 id 不代表像素相同。

## 6. 节点数据（摘要）

每个 `DesignNode` 尽量对齐即时设计 Plugin API，常见字段：

- 几何：`box`（相对父级 x/y/w/h）、`rotation`、`opacity`、`constraints`
- 布局：`layout.mode/gap/padding/align/justify`、`layoutAlign`、`layoutGrow`、`clipsContent`
- 外观：`fills`（SOLID / IMAGE / 渐变）、`strokes`、`dashPattern`、`cornerRadius`、`effects`（阴影 / 模糊）
- 文本：`text.characters`、字号 / 字体 / 字重 / 行高 / 字距 / 对齐 / 颜色（实例内会回退 `getRangeFills` / 主组件）
- 组件：`component.componentId/Name`、`variantProperties`
- 资源：`image` / `slice` 的 `ref`（图片 hash、节点 id）随结构拉取返回；调 `export_assets` 后同一字段带上 `path`（本机文件），SVG 切图另带 `svg` 源码

坐标单位为 px，颜色为 `#rrggbb`。

## 开发

```bash
cd mcp-server
npm install --registry https://registry.npmjs.org/
npm start
```

脚本：

| 命令 | 作用 |
|------|------|
| `npm install` | 装依赖；`prepare` 会 `tsc` 到 `dist/` |
| `npm start` | 开发调试：`tsx watch` 跑 `src/bridge-main.ts`，改文件自动重启 |
| `npm run bridge` | 仅独立调试时运行 `dist/bridge-main.js`，日常无需启动 |
| `npm run build` | 手动 `tsc`（改源码后给 Cursor / `bridge` 用） |
| `npm run mcp` | 跑 MCP stdio 打包产物（通常由 Cursor 拉起） |
| `npm test` | 编译后跑 Node 内置 test runner |

需要 Node 20+。单测覆盖 store / query / url / http / tools / assets，以及插件侧的导出策略与按需切图（`plugin/code.test.js`）。按需切图这条链路有一个端到端测试：起真实 HTTP bridge → 模拟插件 long-poll 领任务 → 直传字节 / 兜底 base64 → 校验文件落盘与节点回填。

## 故障排查

| 现象 | 处理 |
|------|------|
| 插件等待 MCP 服务 | 确认客户端已启用 `jsdesign`。插件会每隔 2 秒重试；手动断开后需点「连接」 |
| `pluginConnected: true` 但任务仍在 `queued` | 连接不代表已领取任务。检查 `lastPollAt` 是否更新；连续 60 秒不轮询的会话会失效 |
| `dispatched` | 已下发但未收到插件界面确认；检查插件窗口和版本。旧版插件不会回报进度 |
| `received` | 插件界面已收到任务，尚未回报结果；检查宿主响应或用 `maxDepth` 缩小读取范围 |
| `returning` | 已开始回传，检查插件面板的回传错误提示 |
| `HOST_NODE_LOOKUP_FAILED` | 即时设计宿主查找节点时抛错，查看提示里的目标 id 和原始原因 |
| `export_assets` 提示未连接 / 超时（120s） | 插件保持打开并已连接；单次要的项少一点（上限 20 项） |
| `export_assets` 返回 `skipped: 导出为空` | 该节点没有可导出的图片或切图（例如纯文本、纯色块），或大节点降采样后导出失败 |
| `export_assets` 走不了直传 | 宿主版本没有 `jsDesign.fetch` 时会自动回退 base64 通道，结果一致但慢一些；看插件返回项的 `data`/`path` 可判断走了哪条 |
| 无法解析链接 | 必须带 `linkelement`（或 `node-id` / `nodeId`），或直接传 `82:2142` |
| 找不到节点 | 链接必须来自**当前打开的文件** |
| `meta.truncated: true` | 子树超过 2000 节点，换更小的 Frame 再拉 |
| 改插件不生效 | 关掉插件再开，或重新导入 |
| 改 MCP 不生效 | `npm run build` 后重启 Cursor 里的 `jsdesign` |

## License

MIT
