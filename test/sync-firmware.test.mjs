import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, readdir, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { publishFirmware, selectImages } from '../scripts/sync-firmware.mjs';

const repo = 'tangeai/xiaotai';
const data = Buffer.from('firmware');
const sha256 = createHash('sha256').update(data).digest('hex');

function release(tag, names, day, repository = repo) {
  return {
    tag_name: tag, published_at: '2026-11-' + day, assets: names.map(name => ({
      name, state: 'uploaded', size: data.length, digest: 'sha256:' + sha256,
      browser_download_url: 'https://github.com/' + repository + '/releases/download/' + tag + '/' + name,
    })),
  };
}

test('selects modern, historical and dated images using model aliases and the highest IDF build', () => {
  const full = 'xiaotai-cores3-lite-v1.2.3-full-16MB.bin';
  const cases = [
    ['v1.2.3_waveshare-p4-rev3_idf6.10_merged.bin', 'v1.2.3_waveshare-esp32p4-3.5_merged.bin'],
    ['v3.0.0_lckfb-szpi-esp32s3_merged.bin', 'v3.0.0_lckfb-esp32s3_merged.bin'],
    ['v3.0.0_waveshare-esp32-p4-wifi6-touch-lcd-3-5_merged.bin', 'v3.0.0_waveshare-esp32p4-3.5_merged.bin'],
    [full, 'v1.2.3_m5stack-esp32s3-cores3-lite_merged.bin'],
    ['v0.4.0_szpi-s3_idf6.0_merged.bin', 'v0.4.0_lckfb-esp32s3_merged.bin'],
    ['v0.4.0_wt99p461-s1-1v1_idf6.0_merged.bin', 'v0.4.0_qiming-esp32p4_merged.bin'],
    ['xiaotai-xmini-c3-v3-app-v0.1.0-full-16MB.bin', 'v0.1.0_xmini-esp32c3_merged.bin'],
    ['xiaotai-mz28-1.0.0-full-8MB.bin', 'v1.0.0_sibo-esp32c3_merged.bin'],
    ['v0.5.0_eps32s31_merged.bin', 'v0.5.0_guition-esp32s31_merged.bin'],
  ];
  const r = release('v1.2.3', [...cases.map(([name]) => name), 'unknown.bin',
    'v1.2.3_waveshare-p4-rev3_idf6.9_merged.bin', 'xiaotai-cores3-lite-v1.2.3-idf5.5-full-16MB.bin'], '20');
  r.body = '| M5 | 6.0.3 | `' + full + '` |';
  assert.deepEqual([...selectImages(repo, [r])].map(i => [i.asset.name, i.filename]), cases);
  const lierda = 'tangeai/xiaotai-lierda';
  const dated = release('0.2.0', ['2026_10_11_21_26_44_pro.binpkg', 'v0.1.0-lierda-ec718hm-pro.binpkg'], '20', lierda);
  assert.deepEqual([...selectImages(lierda, [dated])].map(i => i.filename),
    ['v0.2.0_lierda-ec718pm-pro.binpkg', 'v0.1.0_lierda-ec718hm-pro.binpkg']);
});

async function fixture(t, boards = []) {
  const dir = await mkdtemp(join(tmpdir(), 'firmware-sync-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = join(dir, 'board-catalog');
  await mkdir(root);
  const live = join(root, 'boards.json');
  await writeFile(live, JSON.stringify({ boards }));
  return { root, dir, live, read: async () => JSON.parse(await readFile(live, 'utf8')) };
}

test('publishes two stable releases, reuses snapshots and keeps older firmware files', async t => {
  const { root, live, read } = await fixture(t, [{ slug: 'szpi-s3', chip: 'ESP32-S3', releases: [] }]);
  const make = (tag, day) => release(tag, [tag + '_qiming-esp32p4_merged.bin'], day);
  const releases = [make('v1.0.0', '10'), make('v1.1.0', '12'), { ...make('v8.0.0', '19'), draft: true },
    { ...make('v9.0.0', '20'), prerelease: true }];
  let downloads = 0;
  t.mock.method(globalThis, 'fetch', async () => { downloads++; return new Response(data); });
  const sync = () => publishFirmware(root, async source => source === repo ? releases : []);
  const first = await sync();
  assert.equal(await sync(), first);
  assert.equal(downloads, 2);
  assert.deepEqual((await read()).platforms.map(p => p.platform), ['esp32']);
  releases.push(make('v1.2.0', '15'));
  const next = await sync();
  assert.notEqual(next, first);
  const board = (await read()).boards.find(b => b.slug === 'qiming-esp32p4');
  assert.deepEqual(board.releases.map(r => r.version), ['v1.2.0 · xiaotai', 'v1.1.0 · xiaotai']);
  assert.equal(board.releases[0].recommended, true);
  assert.deepEqual(await readFile(join(root, 'firmware/v1.0.0_qiming-esp32p4_merged.bin')), data);
  const current = await readFile(live);
  await writeFile(join(root, board.releases[0].bin_url), 'broken');
  await assert.rejects(sync(), /同名/);
  assert.deepEqual(await readFile(live), current);
});

test('failed verification preserves the catalog and a retry publishes validated bytes', async t => {
  const { root, live } = await fixture(t);
  const before = await readFile(live);
  const name = 'v1.0.0_qiming-esp32p4_merged.bin';
  const releases = async source => source === repo ? [release('v1.0.0', [name], '10')] : [];
  let bytes = Buffer.alloc(data.length);
  t.mock.method(globalThis, 'fetch', async () => new Response(bytes));
  await assert.rejects(publishFirmware(root, releases), /SHA/);
  assert.deepEqual(await readFile(live), before);
  assert.deepEqual(await readdir(join(root, 'firmware')), []);
  bytes = data;
  await publishFirmware(root, releases);
  assert.deepEqual(await readFile(join(root, 'firmware', name)), data);
});

test('recovers archived C3 images and rejects missing previously published files', async t => {
  const name = 'xiaotai-mz28-1.0.0-full-8MB.bin';
  const { root, dir, read, live } = await fixture(t, [{ slug: 'mz28', chip: 'ESP32-C3', releases: [
    { status: 'published', sha256, version: 'v1.0.0 · xiaotai', bin_url: './firmware/' + name,
      source_url: 'https://github.com/' + repo + '/releases/download/v1.0.0/' + name },
  ] }]);
  const archive = join(dir, 'releases/backup/firmware');
  await mkdir(archive, { recursive: true });
  const original = join(archive, name);
  await writeFile(original, data);
  const sync = () => publishFirmware(root, async () => []);
  const snap = await sync();
  const [entry] = (await read()).boards[0].releases;
  assert.match(entry.source_url, /releases\/download\/v1\.0\.0\/xiaotai-mz28/);
  await unlink(join(root, entry.bin_url));
  assert.equal(await sync(), snap);
  await unlink(original);
  await unlink(join(root, entry.bin_url));
  const before = await readFile(live);
  await assert.rejects(sync(), /本地归档/);
  assert.deepEqual(await readFile(live), before);
});

test('ESP32 only syncs from xiaotai and never restores retired sources', async t => {
  const retired = 'tangeai/xiaotai-esp32';
  const name = 'v0.5.3_qiming-esp32p4_merged.bin';
  const old = { status: 'published', sha256, version: 'v0.5.3 · xiaotai-esp32', bin_url: './firmware/' + name };
  const { root, read } = await fixture(t, [{ slug: 'qiming-esp32p4', chip: 'ESP32-P4', releases: [
    old, { ...old, version: 'v0.5.3 · xiaotai', source_url: 'https://github.com/' + retired + '/releases/download/v0.5.3/' + name },
  ] }]);
  const legacy = release('v0.5.3', [name], '10', retired);
  assert.deepEqual([...selectImages(retired, [legacy])], []);
  const requests = [];
  t.mock.method(globalThis, 'fetch', async url => {
    assert.ok(url.startsWith('https://github.com/' + repo + '/releases/download/'));
    return new Response(data);
  });
  await publishFirmware(root, async source => {
    requests.push(source);
    return source === repo ? [release('v3.0.0', ['v3.0.0_lckfb-szpi-esp32s3_merged.bin'], '12')] : [];
  });
  assert.deepEqual(requests, [repo, 'tangeai/xiaotai-lierda']);
  const { boards } = await read();
  assert.deepEqual(boards[0].releases, []);
  assert.equal(boards[1].releases[0].version, 'v3.0.0 · xiaotai');
});

test('partial releases update only boards with new packages and keep previous versions for other boards', async t => {
  const r100 = release('v1.0.0', [
    'v1.0.0_lckfb-bk7258_all-app.bin',
    'v1.0.0_mgkfb-bk7258_all-app.bin',
    'v1.0.0_waveshare-esp32p4-touch-lcd-43c-v10_merged.bin',
    'v1.0.0_lckfb-esp32s3_merged.bin',
  ], '10');
  const r120 = release('v1.2.0', [
    'v1.2.0_lckfb-bk7258_all-app.bin',
    'v1.2.0_mgkfb-bk7258_all-app.bin',
    'v1.2.0_waveshare-esp32p4-touch-lcd-43c-v10_merged.bin',
    'v1.2.0_lckfb-esp32s3_merged.bin',
  ], '12');
  const r215 = release('v2.1.5', [
    'v2.1.5_lckfb-bk7258_all-app.bin',
    'v2.1.5_mgkfb-bk7258_all-app.bin',
  ], '15');
  const r216 = release('v2.1.6', [
    'v2.1.6_lckfb-bk7258_all-app.bin',
    'v2.1.6_mgkfb-bk7258_all-app.bin',
  ], '16');

  // Per-board selection keeps latest 2 for every board even across partial releases.
  const picked = [...selectImages(repo, [r100, r120, r215, r216])].map(i => i.filename);
  assert.deepEqual(picked, [
    'v2.1.6_lckfb-bk7258_all-app.bin',
    'v2.1.6_mgkfb-bk7258_all-app.bin',
    'v2.1.5_lckfb-bk7258_all-app.bin',
    'v2.1.5_mgkfb-bk7258_all-app.bin',
    'v1.2.0_waveshare-esp32p4-4.3_merged.bin',
    'v1.2.0_lckfb-esp32s3_merged.bin',
    'v1.0.0_waveshare-esp32p4-4.3_merged.bin',
    'v1.0.0_lckfb-esp32s3_merged.bin',
  ]);

  // Even when only the partial release is returned upstream, existing boards keep their prior versions.
  const { root, read } = await fixture(t);
  t.mock.method(globalThis, 'fetch', async () => new Response(data));
  let archiveReleases = [r100, r120];
  const sync = () => publishFirmware(root, async source => source === repo ? archiveReleases : []);
  await sync();

  archiveReleases = [r216];
  await sync();
  const catalog = await read();
  const versions = slug => catalog.boards.find(b => b.slug === slug).releases.map(r => r.version);
  assert.deepEqual(versions('lckfb-bk7258'), ['v2.1.6 · xiaotai']);
  assert.deepEqual(versions('mgkfb-bk7258'), ['v2.1.6 · xiaotai']);
  assert.deepEqual(versions('waveshare-p4-4.3'), ['v1.2.0 · xiaotai', 'v1.0.0 · xiaotai']);
  assert.deepEqual(versions('lckfb-esp32s3'), ['v1.2.0 · xiaotai', 'v1.0.0 · xiaotai']);
  assert.equal(catalog.boards.find(b => b.slug === 'waveshare-p4-4.3').releases[0].recommended, true);
  assert.deepEqual(
    catalog.boards.find(b => b.slug === 'lckfb-esp32s3').releases.map(r => Boolean(r.recommended)),
    [true, false],
  );
});

test('sync keeps manually published Air780EHV releases and never counts them as a successful feed', async t => {
  const air = {
    slug: 'openluat-air780ehv', model: 'Air780EHV_A11 V1.4', platform: 'openluat', chip: 'EC718HM', flash_bytes: 8388608,
    releases: [{ version: '0.1.0', status: 'published', prerelease: true, sha256, bin_url: './firmware/v0.1.0_openluat-air780ehv.binpkg' }],
  };
  const { root, read } = await fixture(t, [air]);
  await assert.rejects(publishFirmware(root, async () => []), /没有匹配的固件/);
  const latest = release('v1.2.3', ['v1.2.3_qiming-esp32p4_merged.bin', 'v1.2.3_openluat-air780ehv.binpkg'], '11');
  t.mock.method(globalThis, 'fetch', async () => new Response(data));
  await publishFirmware(root, async source => source === repo ? [latest] : []);
  const { boards } = await read();
  assert.deepEqual(boards[0], air);
  assert.equal(boards[1].slug, 'qiming-esp32p4');
  assert.equal(boards[1].releases[0].recommended, true);
});

test('invalid manual Air entries cannot block either automatic feed', async t => {
  const air = { slug: 'openluat-air780ehv', platform: 'openluat', model: 'Air780EHV', chip: 'EC718HM', flash_bytes: 8388608, releases: [] };
  const platforms = ['esp32', 'bk7258', 'lierda', 'openluat'].map(platform => ({ platform, platform_name: platform }));
  const feeds = async source => [release('v1.2.3', source === repo
    ? ['v1.2.3_qiming-esp32p4_merged.bin', 'v1.2.3_lckfb-bk7258_all-app.bin']
    : ['v1.2.3_lierda-ec718hm-pro.binpkg'], '11', source)];
  t.mock.method(globalThis, 'fetch', async () => new Response(data));
  for (const bad of [
    { boards: [{ ...air, releases: [{ version: '0.1.0', status: 'published', bin_url: './firmware/air.binpkg', sha256: 'bad' }] }] },
    { boards: [{ ...air, releases: [null] }] }, { boards: [{ ...air, releases: null }] },
    { boards: [air, air] }, { boards: [air], platforms: platforms.slice(0, 3) },
    { boards: [air], platforms: [...platforms, platforms.at(-1)] }, { boards: [{ ...air, chip: 'EC718PM' }] },
    { boards: [{ ...air, platform_name: '   ' }], platforms: undefined },
  ]) {
    const { root, live, read } = await fixture(t);
    const original = JSON.stringify({ platforms, ...bad });
    await writeFile(live, original);
    await publishFirmware(root, feeds);
    const current = await read();
    assert.deepEqual(current.boards.map(row => row.platform), ['esp32', 'bk7258', 'lierda']);
    assert.ok(current.boards.every(row => row.releases[0].recommended));
    const saved = (await readdir(root)).find(name => name.endsWith('.bak'));
    assert.equal(await readFile(join(root, saved), 'utf8'), original);
  }
});
