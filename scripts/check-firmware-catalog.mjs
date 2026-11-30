import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { publishedCatalog } from '../src/catalog.mjs';

export function checkFirmwareCatalog(raw) {
  const { boards } = publishedCatalog(raw, 'https://localhost/board-catalog/boards.json');
  for (const row of raw.boards) {
    const board = boards.find(item => item.slug === row.slug);
    if (!board || board.versions.length !== row.releases.filter(item => item.status === 'published').length) {
      throw new Error('工作台无法加载板型或固件版本：' + row.slug);
    }
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  checkFirmwareCatalog(JSON.parse(readFileSync(process.argv[2], 'utf8')));
}
