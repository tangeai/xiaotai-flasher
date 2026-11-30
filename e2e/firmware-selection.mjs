import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { after, before, test } from 'node:test';
import { chromium } from 'playwright';
import { createServer } from 'vite';

const catalog = JSON.parse(await readFile(new URL('../boards.json', import.meta.url), 'utf8'));
let server;
let browser;
let base;

before(async () => {
  server = await createServer({ server: { host: '127.0.0.1', port: 0 }, logLevel: 'error' });
  await server.listen();
  base = server.resolvedUrls.local[0];
  browser = await chromium.launch();
});

after(async () => {
  await browser?.close();
  await server?.close();
});

async function openPage(t, slug, data, catalogDelay) {
  const page = await browser.newPage({ locale: 'zh-CN' });
  t.after(() => page.close());
  await page.route('**/board-catalog/boards.json*', async route => {
    await catalogDelay;
    await route.fulfill({ json: data });
  });
  await page.goto(base + '?board=' + slug, { waitUntil: 'domcontentloaded' });
  return page;
}

function chooseSource(page, name, value) {
  return page.locator('label').filter({ has: page.locator(`input[name="${name}"][value="${value}"]`) }).click();
}

test('Lierda retains the chosen BINPKG when the catalog assigns its platform', async t => {
  const data = structuredClone(catalog);
  data.platforms.find(group => group.platform === 'lierda').platform = 'audio';
  for (const board of data.boards) {
    if (board.platform === 'lierda') board.platform = 'audio';
  }

  let resume;
  const delay = new Promise(resolve => { resume = resolve; });
  const page = await openPage(t, 'lierda-lite', data, delay);
  const file = page.locator('#lierda-binpkg');
  try {
    await chooseSource(page, 'lierda-source', 'local');
    await file.setInputFiles({ name: 'chosen.binpkg', mimeType: 'application/octet-stream', buffer: Buffer.from('chosen package') });
  } finally {
    resume();
  }
  await page.waitForFunction(() => document.querySelector('.device-bar select').value === 'audio');
  assert.match(await page.locator('#start-hint').innerText(), /已选择固件包/);
  assert.deepEqual(await file.evaluate(async input => {
    const selected = input.files[0];
    return selected && [selected.name, await selected.text()];
  }), ['chosen.binpkg', 'chosen package']);
  assert.ok(await page.locator('#start').isDisabled());
});

for (const platform of ['esp32', 'bk7258']) {
  test(platform + ' clears the visible BIN when changing the online board', async t => {
    const [first, second] = catalog.boards.filter(board => board.platform === platform);
    const page = await openPage(t, first.slug, catalog);
    await page.locator('#board option[value="' + second.slug + '"]').waitFor({ state: 'attached' });
    const file = page.locator('#merged-bin');
    const bin = { name: 'before.bin', mimeType: 'application/octet-stream', buffer: Buffer.from('example') };
    await chooseSource(page, 'source', 'local');
    await file.setInputFiles(bin);
    await chooseSource(page, 'source', 'official');
    await page.locator('#board').selectOption(second.slug);
    assert.equal(await page.locator('#board option:checked').textContent(), second.model);
    await chooseSource(page, 'source', 'local');
    assert.match(await page.locator('#start-hint').innerText(), /请选择完整 BIN 镜像/);
    assert.equal(await file.evaluate(input => input.files.length), 0);
    await file.setInputFiles(bin);
    assert.match(await page.locator('#start-hint').innerText(), /连接开发板后即可开始烧录/);
  });
}

test('Help sync reports progress and refreshes versions after publication', async t => {
  const data = structuredClone(catalog);
  const board = data.boards[0];
  const page = await openPage(t, board.slug, data);
  await page.locator('#board').waitFor();
  let starts = 0;
  await page.route('**/api/firmware-sync', async route => {
    const starting = route.request().method() === 'POST';
    if (starting) starts++;
    else board.releases[0].version = 'v9.9.9';
    await route.fulfill({ json: { id: 'job', state: starting ? 'running' : 'done' } });
  });
  const help = page.getByRole('button', { name: '常见问题' });
  await help.click();
  await page.getByRole('button', { name: '不是最新固件？' }).click();
  await page.getByText(/可能需要几分钟/).waitFor();
  await page.getByRole('button', { name: '关闭', exact: true }).click();
  await help.click();
  await page.getByText('同步完成，固件列表已更新。').waitFor();
  await page.getByRole('button', { name: '关闭', exact: true }).click();
  assert.equal(starts, 1);
  await page.locator('option[value="v9.9.9"]').waitFor({ state: 'attached' });
});
