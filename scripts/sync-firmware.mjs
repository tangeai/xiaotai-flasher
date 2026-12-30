import { existsSync } from 'node:fs';
import { copyFile, link, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import seed from '../boards.json' with { type: 'json' };
import { checkFirmwareCatalog } from './check-firmware-catalog.mjs';
import { backupInvalidAirCatalog, catalogForSync, listReleases, mirrorImage, validCachedImage } from './generate-boards.mjs';

const repos = ['tangeai/xiaotai-esp32', 'tangeai/xiaotai', 'tangeai/xiaotai-lierda'];
const defaultDir = fileURLToPath(new URL('../board-catalog', import.meta.url));
const aliases = {
  'lckfb-esp32s3': ['szpi-s3'],
  'm5stack-esp32s3-cores3-lite': ['m5stack-cores3-lite', 'cores3-lite', 'm5stack-cores3-lite_ili9342c'],
  'waveshare-p4-3.5': ['waveshare-esp32p4-3.5', 'waveshare-p4-rev3'],
  'waveshare-p4-4.3': ['waveshare-esp32p4-4.3', 'waveshare-esp32p4-touch-lcd-43c-v10'],
  'qiming-esp32p4': ['wt99p461-s1-1v1'],
  'xmini-esp32c3': ['xmini-c3-v3'],
  'sibo-esp32c3': ['mz28-ai-ppd-v12', 'mz28'],
  'guition-esp32s31': ['esp32s31', 'eps32s31', 'jc1060f570c'],
};
const byName = new Map();
for (const board of seed.boards) {
  for (const name of [board.slug, ...(aliases[board.slug] ?? [])]) byName.set(name, board);
}

function identify(repo, release, name) {
  const modern = /^v(\d+\.\d+\.\d+)[_-](.+?)(?:_idf(\d+(?:\.\d+)*))?(_merged\.bin|_all-app\.bin|\.binpkg)$/.exec(name);
  const full = /^xiaotai-(.+?)(?:-app)?-v?(\d+\.\d+\.\d+)(?:-idf(\d+(?:\.\d+)*))?-full-\d+MB\.bin$/.exec(name);
  let key, version, idf, suffix;
  if (modern) [, version, key, idf, suffix] = modern;
  else if (full) {
    [, key, version, idf] = full;
    suffix = '_merged.bin';
  } else {
    const dated = /^\d{4}(?:_\d{2}){5}_(lite|pro)\.binpkg$/.exec(name);
    const tag = /^(?:lite-)?v?(\d+\.\d+\.\d+)$/.exec(release.tag_name);
    if (!dated || !tag || (dated[1] === 'pro' && release.tag_name !== '0.2.0')) return;
    key = 'lierda-ec718pm-' + dated[1];
    version = tag[1];
    suffix = '.binpkg';
  }
  const board = byName.get(key);
  if (!board || suffix !== { esp32: '_merged.bin', bk7258: '_all-app.bin', lierda: '.binpkg' }[board.platform]) return;
  if ((repo === repos[0] && board.platform !== 'esp32') || ((repo === repos[2]) !== (board.platform === 'lierda'))) return;
  for (const row of (release.body ?? '').split('\n')) {
    if (!row.startsWith('|') || !row.includes('`' + name + '`')) continue;
    const sdk = /\|\s*(\d+\.\d+\.\d+)\s*\|/.exec(row)?.[1];
    if (sdk && (!idf || sdk === idf || sdk.startsWith(idf + '.'))) {
      idf = sdk;
      break;
    }
  }
  const stem = board.slug.startsWith('waveshare-p4-') ? board.slug.replace('-p4-', '-esp32p4-') : board.slug;
  return { board, version, idf: idf ?? '0', filename: 'v' + version + '_' + stem + suffix };
}

export function selectImages(repo, releases) {
  const selected = new Map();
  const counts = new Map();
  const stable = releases.filter(r => !r.draft && !r.prerelease)
    .sort((a, b) => Date.parse(b.published_at) - Date.parse(a.published_at));
  for (const release of stable) {
    for (const asset of release.assets) {
      if (!/\.bin(?:pkg)?$/i.test(asset.name)) continue;
      const image = identify(repo, release, asset.name);
      if (!image) {
        console.warn('跳过未匹配的固件 ' + repo + '/' + release.tag_name + '/' + asset.name);
        continue;
      }
      const prev = selected.get(image.filename);
      if (prev) {
        if (prev.tag !== release.tag_name) continue;
        const order = image.idf.localeCompare(prev.idf, 'en', { numeric: true });
        if (!order) throw new Error('同一板型、版本和 IDF 存在多个附件：' + asset.name);
        if (order < 0) continue;
      } else {
        const count = counts.get(image.board.slug) ?? 0;
        if (count >= 2) continue;
        counts.set(image.board.slug, count + 1);
      }
      selected.set(image.filename, { ...image, asset, tag: release.tag_name });
    }
  }
  return selected.values();
}

async function installCopy(source, target, temporary, image) {
  await copyFile(source, temporary);
  if (!await validCachedImage(temporary, image)) throw new Error('复制校验失败：' + source);
  try {
    await link(temporary, target);
  } catch (error) {
    if (error.code !== 'EEXIST' || !await validCachedImage(target, image)) throw error;
  }
}

async function mirror(image, old, firmware, stage) {
  const target = join(firmware, image.filename);
  if (existsSync(target)) {
    if (!await validCachedImage(target, image)) throw new Error('已有同名文件的内容不同：' + target);
    return;
  }
  const temporary = join(stage, image.filename);
  const candidates = [];
  if (/^\.\/firmware\/[\w.+-]+$/.test(old?.bin_url)) candidates.push(basename(old.bin_url));
  if (image.board.slug === 'm5stack-esp32s3-cores3-lite') candidates.push('v' + image.version + '_m5stack-cores3-lite_merged.bin');
  for (const name of candidates) {
    const path = join(firmware, name);
    if (await validCachedImage(path, image)) return installCopy(path, target, temporary, image);
  }
  await mirrorImage(image, target, temporary);
}

async function* archiveFiles(dir, names) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) yield* archiveFiles(path, names);
    else if (entry.isFile() && basename(dir) === 'firmware' && names.has(entry.name)) yield path;
  }
}

function releaseRepo(old, board) {
  if (board.platform === 'lierda') return repos[2];
  const fromUrl = /^https:\/\/github\.com\/(tangeai\/[^/]+)\//.exec(old.source_url ?? '')?.[1];
  if (repos.includes(fromUrl)) return fromUrl;
  const repoName = old.version?.split(' · ')[1]?.replace(/（测试版）$/, '');
  if (repoName && repos.includes('tangeai/' + repoName)) return 'tangeai/' + repoName;
  return board.platform === 'bk7258' ? repos[1] : repos[0];
}

async function restoreArchive(old, board, repo, directory, stage, live) {
  const name = basename(old.bin_url);
  const identity = identify(repo, {}, name);
  if (old.status !== 'published' || identity?.board.slug !== board.slug) return;
  const firmware = join(directory, 'firmware');
  const target = join(firmware, identity.filename);
  const names = new Set([name]);
  if (old.source_url) {
    const original = basename(new URL(old.source_url, 'https://localhost').pathname);
    if (identify(repo, {}, original)?.filename === identity.filename) names.add(original);
  }
  async function* candidates() {
    yield target;
    for (const local of names) yield join(firmware, local);
    const archives = join(dirname(directory), 'releases');
    if (existsSync(archives)) yield* archiveFiles(archives, names);
  }
  for await (const path of candidates()) {
    if (!existsSync(path)) continue;
    const image = { bytes: (await stat(path)).size, sha256: old.sha256 };
    if (!await validCachedImage(path, image)) {
      if (path === target) throw new Error('已有同名文件的内容不同：' + target);
      continue;
    }
    if (path !== target) await installCopy(path, target, join(stage, identity.filename), image);
    const [tag, repository] = old.version.split(' · ');
    const source = ['xiaotai-esp32', 'xiaotai-esp32（测试版）'].includes(repository)
      ? 'https://github.com/' + repos[0] + '/releases/download/' + encodeURIComponent(tag) + '/' + encodeURIComponent(name)
      : old.bin_url;
    return { ...old, bin_url: './firmware/' + identity.filename, source_url: old.source_url ?? source };
  }
  const message = '找不到通过校验的本地归档：' + name;
  if (live) throw new Error(message);
  console.warn(message);
}

const readJson = async path => JSON.parse((await readFile(path, 'utf8')).replace(/^\uFEFF/, ''));

export async function publishFirmware(directory, releasesFor = listReleases) {
  const live = join(directory, 'boards.json');
  const published = existsSync(live);
  const original = published ? await readJson(live) : seed;
  const source = catalogForSync(original);
  const boards = new Map();
  const history = new Map();
  const previousReleases = new Map();
  for (const old of source.boards) {
    const board = byName.get(old.slug);
    if (!board) { console.warn('跳过未匹配的本地板型 ' + old.slug); continue; }
    if (boards.has(board.slug) || board.chip !== old.chip) throw new Error('板型重复或芯片不一致：' + old.slug);
    // OpenLuat is published manually. None of the three Release feeds owns it.
    if (board.slug === 'openluat-air780ehv') {
      boards.set(board.slug, old);
      continue;
    }
    boards.set(board.slug, { ...old, platform: old.platform ?? board.platform, slug: board.slug, model: board.model, releases: [] });
    history.set(board.slug, new Map(old.releases.map(r => [r.sha256, r])));
    previousReleases.set(board.slug, old.releases);
  }
  const firmware = join(directory, 'firmware');
  await mkdir(firmware, { recursive: true });
  const stage = await mkdtemp(join(directory, '.sync-'));
  try {
    const jobs = new Map();
    const syncedByBoardRepo = new Map();
    for (const repo of repos) {
      console.log('正在检查 Release：' + repo);
      for (const image of selectImages(repo, await releasesFor(repo, false))) {
        if (jobs.has(image.filename)) continue;
        const { asset, board } = image;
        const url = 'https://github.com/' + repo + '/releases/download/' + encodeURIComponent(image.tag) + '/' + encodeURIComponent(asset.name);
        if (asset.state !== 'uploaded' || !/^sha256:[\da-f]{64}$/i.test(asset.digest) ||
            asset.browser_download_url !== url || !Number.isSafeInteger(asset.size) || asset.size <= 0 || asset.size > 128 * 1024 * 1024) {
          throw new Error('无效的 Release 附件：' + asset.name);
        }
        const sha256 = asset.digest.slice(7).toLowerCase();
        const old = history.get(board.slug)?.get(sha256);
        if (!boards.has(board.slug)) boards.set(board.slug, { ...board, releases: [] });
        const entry = { ...old, version: 'v' + image.version + ' · ' + repo.split('/')[1], status: old?.status ?? 'published',
          bin_url: './firmware/' + image.filename, source_url: url, sha256 };
        delete entry.recommended;
        if (board.platform === 'lierda') Object.assign(entry, { version: image.version, source_filename: asset.name, byte_length: asset.size });
        const key = board.slug + '\0' + repo;
        if (!syncedByBoardRepo.has(key)) syncedByBoardRepo.set(key, []);
        syncedByBoardRepo.get(key).push(entry);
        jobs.set(image.filename, { image: { ...image, url, bytes: asset.size, sha256 }, old });
      }
    }
    console.log(`正在核对 ${jobs.size} 个固件的大小和 SHA-256…`);
    const queue = jobs.values();
    async function worker() {
      for (const { image, old } of queue) await mirror(image, old, firmware, stage);
    }
    const results = await Promise.allSettled(Array.from({ length: 4 }, worker));
    for (const result of results) if (result.status === 'rejected') throw result.reason;
    for (const row of boards.values()) {
      if (row.slug === 'openluat-air780ehv') continue;
      const prior = previousReleases.get(row.slug) ?? [];
      for (const repo of repos) {
        const fresh = syncedByBoardRepo.get(row.slug + '\0' + repo);
        if (fresh?.length) {
          row.releases.push(...fresh);
          continue;
        }
        for (const old of prior) {
          if (releaseRepo(old, row) !== repo) continue;
          if (row.releases.some(r => r.version === old.version || r.bin_url === old.bin_url)) continue;
          const restored = await restoreArchive(old, row, repo, directory, stage, published);
          if (restored) row.releases.push(restored);
        }
      }
      let recommended = false;
      for (const release of row.releases) {
        delete release.recommended;
        if (!recommended && release.status === 'published') {
          release.recommended = true;
          recommended = true;
        }
      }
    }
    const catalog = { ...source, boards: [...boards.values()] };
    if (!catalog.boards.some(b => b.slug !== 'openluat-air780ehv' && b.releases.length)) throw new Error('没有匹配的固件。');
    if (!Object.hasOwn(source, 'platforms')) {
      const names = new Map(seed.platforms.map(p => [p.platform, p.platform_name]));
      const legacy = new Map();
      for (const row of boards.values()) {
        if (!row.platform_name) continue;
        if (legacy.has(row.platform) && legacy.get(row.platform) !== row.platform_name) throw new Error('旧目录的平台名称不一致：' + row.platform);
        legacy.set(row.platform, row.platform_name);
        names.set(row.platform, row.platform_name);
      }
      catalog.platforms = [...names].filter(([key]) => catalog.boards.some(b => b.platform === key))
        .map(([platform, platform_name]) => ({ platform, platform_name }));
    }
    checkFirmwareCatalog(catalog);
    const latest = (await readdir(directory)).filter(name => /^boards-\d{4}-\d\d-\d\dT[\d.-]+Z\.json$/.test(name)).sort().at(-1);
    let previous;
    if (latest) {
      try { previous = await readJson(join(directory, latest)); }
      catch (error) { if (!(error instanceof SyntaxError)) throw error; }
    }
    const ready = join(stage, 'boards.json');
    await writeFile(ready, JSON.stringify(catalog, null, 2) + '\n');
    let snapshot = latest;
    if (!isDeepStrictEqual(previous, catalog)) {
      snapshot = 'boards-' + new Date().toISOString().replaceAll(':', '-') + '.json';
      await link(ready, join(directory, snapshot));
    }
    if (!published || !isDeepStrictEqual(original, catalog)) {
      const replacement = join(stage, 'live.json');
      await copyFile(ready, replacement);
      if (published && original !== source) await backupInvalidAirCatalog(live);
      await rename(replacement, live);
    }
    console.log('已校验并发布 ' + live + '，包含 ' + catalog.boards.reduce((n, b) => n + b.releases.length, 0) + ' 个固件。');
    return join(directory, snapshot);
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    const { values } = parseArgs({ options: { 'catalog-dir': { type: 'string' } } });
    await publishFirmware(resolve(values['catalog-dir'] ?? defaultDir));
  } catch (error) {
    console.error('同步失败：' + error.message);
    process.exitCode = 1;
  }
}
