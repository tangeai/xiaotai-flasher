import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';

const script = fileURLToPath(new URL('./sync_firmware.py', import.meta.url));
export const catalogDir = resolve(process.env.CATALOG_DIR || fileURLToPath(new URL('../board-catalog', import.meta.url)));

export function syncMiddleware() {
  let job;
  let finishedAt = 0;
  return (req, res, next) => {
    if (req.url?.split('?')[0] !== '/api/firmware-sync') return next();
    function reply(code, body) {
      res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(body));
    }
    if (req.method === 'GET') return reply(200, job ?? { state: 'idle' });
    if (req.method !== 'POST') return reply(405, {});
    // A cross-origin HTML form cannot supply this header.
    if (req.headers['x-firmware-sync'] !== '1') return reply(403, {});
    if (!job || (job.state !== 'running' && (job.state === 'failed' || Date.now() - finishedAt >= 60000))) {
      job = { id: randomUUID(), state: 'running' };
      const args = [script, '--catalog-dir', catalogDir];
      const child = process.env.DEPLOY_LOCK
        ? spawn('flock', ['-n', process.env.DEPLOY_LOCK, 'python3', ...args], { stdio: 'inherit' })
        : spawn('python3', args, { stdio: 'inherit' });
      child.on('error', console.error);
      child.once('close', code => {
        job.state = code === 0 ? 'done' : 'failed';
        finishedAt = Date.now();
      });
    }
    reply(job.state === 'running' ? 202 : 200, job);
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const handler = syncMiddleware();
  createServer((req, res) => handler(req, res, () => {
    res.writeHead(404).end();
  })).listen(18743, '127.0.0.1');
}
