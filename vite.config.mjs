import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { validLierdaPublicAssets } from './scripts/lierda-agentboot-file.mjs';

import { createReadStream } from 'node:fs';
import { join } from 'node:path';
import { catalogDir, syncMiddleware } from './scripts/firmware-sync-server.mjs';

function installSync(server) {
  server.middlewares.use(syncMiddleware());
  server.middlewares.use('/board-catalog', (req, res, next) => {
    const path = req.url.split('?')[0];
    if (!/^\/(?:boards\.json|firmware\/[a-zA-Z0-9][a-zA-Z0-9._+-]*\.bin(?:pkg)?)$/.test(path)) return next();
    const stream = createReadStream(join(catalogDir, path));
    stream.on('error', () => res.writeHead(404).end());
    res.setHeader('Content-Type', path.endsWith('.json') ? 'application/json' : 'application/octet-stream');
    stream.pipe(res);
    res.on('close', () => stream.destroy());
  });
}

export default defineConfig({
  base: './',
  server: {
    fs: { deny: ['.env', '.env.*', '*.{crt,pem}', '**/.git/**', '**/.openai/**'] },
  },
  plugins: [
    react(),
    { name: 'firmware-sync', configureServer: installSync, configurePreviewServer: installSync },
    {
      name: 'verify-lierda-public-assets',
      apply: 'build',
      configResolved({ publicDir }) {
        if (publicDir && !validLierdaPublicAssets(publicDir)) {
          throw new Error('public/lierda 仅允许放置通过大小和 SHA-256 校验的 USB AgentBoot。请把本地资料移到 .openai/。');
        }
      },
    },
  ],
});
