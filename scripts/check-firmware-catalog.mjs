import { readFileSync } from 'node:fs';
import { publishedCatalog } from '../src/catalog.mjs';

const raw = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const { boards } = publishedCatalog(raw, 'https://localhost/board-catalog/boards.json');
for (const row of raw.boards) {
  const board = boards.find(item => item.slug === row.slug);
  if (!board || board.versions.length !== row.releases.filter(item => item.status === 'published').length) {
    throw new Error('工作台无法加载板型或固件版本：' + row.slug);
  }
}
