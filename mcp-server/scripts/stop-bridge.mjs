import { execFileSync } from 'node:child_process';

const port = process.env.JSDESIGN_MCP_PORT || '3847';

function listenPids() {
  try {
    return execFileSync('lsof', [`-tiTCP:${port}`, '-sTCP:LISTEN'], {
      encoding: 'utf8',
    })
      .trim()
      .split('\n')
      .filter(Boolean);
  } catch {
    return [];
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// 端口也可能属于正在提供 stdio 服务的 MCP，只停止独立调试进程。
const first = listenPids().filter((pid) => {
  const command = execFileSync('ps', ['-p', pid, '-o', 'args='], { encoding: 'utf8' });
  return /[\\/]bridge-main\.(?:js|ts)(?:\s|$)/.test(command);
});
if (first.length === 0) {
  console.error(`[jsdesign-mcp] no standalone bridge found on ${port}`);
  process.exit(0);
}

for (const pid of first) {
  process.kill(Number(pid), 'SIGTERM');
  console.error(`[jsdesign-mcp] sent SIGTERM to pid ${pid} on port ${port}`);
}

const remaining = () => listenPids().filter((pid) => first.includes(pid));
const deadline = Date.now() + 1500;
while (Date.now() < deadline && remaining().length > 0) {
  await sleep(50);
}

for (const pid of remaining()) {
  process.kill(Number(pid), 'SIGKILL');
  console.error(`[jsdesign-mcp] sent SIGKILL to pid ${pid} on port ${port}`);
}

if (remaining().length > 0) {
  console.error(`[jsdesign-mcp] port ${port} still in use`);
  process.exit(1);
}
