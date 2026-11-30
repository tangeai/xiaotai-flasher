import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';

const script = fileURLToPath(new URL('./sync-firmware.mjs', import.meta.url));
export const catalogDir = resolve(process.env.CATALOG_DIR || fileURLToPath(new URL('../board-catalog', import.meta.url)));

export function syncMiddleware() {
  let job;
  let finishedAt = 0;
  return (req, res, next) => {
    if (req.url?.split('?')[0] !== '/api/firmware-sync') return next();
    function reply(code, body) {
      res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Firmware-Sync-Service': 'xiaotai-flasher' });
      res.end(JSON.stringify(body));
    }
    if (req.method === 'GET') return reply(200, job ?? { state: 'idle' });
    if (req.method !== 'POST') return reply(405, {});
    // A cross-origin HTML form cannot supply this header.
    if (req.headers['x-firmware-sync'] !== '1') return reply(403, {});
    if (!job || (job.state !== 'running' && (job.state === 'failed' || Date.now() - finishedAt >= 60000))) {
      job = { id: randomUUID(), state: 'running' };
      console.log(`[${new Date().toISOString()}] 开始同步 ${job.id}`);
      const args = [script, '--catalog-dir', catalogDir];
      const child = process.env.DEPLOY_LOCK
        ? spawn('flock', ['-n', process.env.DEPLOY_LOCK, process.execPath, ...args], { stdio: 'inherit' })
        : spawn(process.execPath, args, { stdio: 'inherit' });
      child.on('error', console.error);
      child.once('close', (code, signal) => {
        job.state = code === 0 ? 'done' : 'failed';
        finishedAt = Date.now();
        const result = code === 0 ? '同步完成' : `同步失败（${signal ?? '退出码 ' + code}）`;
        console.log(`[${new Date(finishedAt).toISOString()}] ${result} ${job.id}`);
      });
    }
    reply(job.state === 'running' ? 202 : 200, job);
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const handler = syncMiddleware();
  createServer((req, res) => handler(req, res, () => {
    res.writeHead(404).end();
  })).on('error', error => {
    console.error(error.code === 'EADDRINUSE' ? '同步服务启动失败：127.0.0.1:9100 已被占用。' : error);
    process.exitCode = 1;
  }).listen(9100, '127.0.0.1');
}
