#!/usr/bin/env bash
# Called by deploy-prod.sh with the deployment lock held.
set -Eeuo pipefail
root="${1:?缺少部署根目录}"
repo="$root/xiaotai-flasher"
service=xiaotai-firmware-sync.service
stage="$(mktemp -d)"
trap 'rm -rf -- "$stage"' EXIT
if ! id xiaotai-sync >/dev/null 2>&1; then
  useradd --system --no-create-home xiaotai-sync
fi
install -d -m 0755 -o xiaotai-sync "$root/board-catalog" "$root/board-catalog/firmware"
install -d -m 0755 "$root/logs"
node --input-type=module - "$repo/deploy/$service" "$stage/$service" "$root" <<'NODE'
import { readFileSync, writeFileSync } from 'node:fs';
const [source, target, root] = process.argv.slice(2);
const quote = value => JSON.stringify(value.replaceAll('%', '%%'));
if (/[\r\n\0]/.test(root)) throw new Error('部署路径不能包含换行或空字符');
const unit = readFileSync(source, 'utf8').split('\n').map(line => {
  const pos = line.indexOf('=');
  const key = line.slice(0, pos);
  const value = line.slice(pos + 1).replace('/opt/xiaotai-flasher', () => root);
  // systemd reads WorkingDirectory as one literal path, including interior spaces.
  if (key === 'WorkingDirectory' || key === 'StandardOutput') return key + '=' + value.replaceAll('%', '%%');
  if (key === 'Environment' || key === 'ReadWritePaths') return key + '=' + quote(value);
  if (key === 'ExecStart') return 'ExecStart=' + quote(process.execPath) + ' scripts/firmware-sync-server.mjs';
  return line;
}).join('\n');
writeFileSync(target, unit);
NODE
systemd-analyze verify "$stage/$service"
if ! cmp -s "$stage/$service" "/etc/systemd/system/$service"; then
  install -m 0644 "$stage/$service" "/etc/systemd/system/$service"
fi
systemctl daemon-reload
systemctl enable "$service"
systemctl restart "$service"
# Confirm that the process serves the API, including on a retry of the same commit.
node --input-type=module - "$root/logs/firmware-sync.log" <<'NODE'
import { setTimeout } from 'node:timers/promises';
for (let i = 0; i < 15; i++) {
  try {
    const res = await fetch('http://127.0.0.1:9100/api/firmware-sync', { signal: AbortSignal.timeout(1000) });
    if (res.ok && res.headers.get('x-firmware-sync-service') === 'xiaotai-flasher' && ['idle', 'running', 'done', 'failed'].includes((await res.json()).state)) process.exit(0);
  } catch {}
  await setTimeout(300);
}
throw new Error(`同步服务未就绪，请检查 127.0.0.1:9100 的占用情况、${process.argv[2]} 和 systemctl status xiaotai-firmware-sync`);
NODE
