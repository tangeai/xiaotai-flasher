import { digest, flashSize } from './firmware.mjs';

// An export click cannot tell us whether a download was saved. Keep a separate,
// verified copy per attempt, including the very first attempt on a factory board.
export async function saveBackup(blob, storage = navigator.storage) {
  if (blob.size !== flashSize || !storage?.getDirectory) {
    throw new Error('无法保存完整备份。请使用非隐私窗口并检查浏览器存储空间，尚未写入。');
  }
  const checksum = async file => Array.from(await digest(await file.arrayBuffer()),
    byte => byte.toString(16).padStart(2, '0')).join('');
  const hash = await checksum(blob);
  const root = await storage.getDirectory();
  const directory = await root.getDirectoryHandle('openluat-air780ehv', { create: true });
  const filename = 'air780ehv-before-' + Date.now() + '-' + crypto.randomUUID() + '.bin';
  const file = await directory.getFileHandle(filename, { create: true });
  const writer = await file.createWritable();
  try {
    await writer.write(blob);
    await writer.close();
  } catch (error) {
    await writer.abort().catch(() => {});
    throw error;
  }
  const saved = await file.getFile();
  if (saved.size !== flashSize || await checksum(saved) !== hash) {
    throw new Error('备份回读不一致，尚未写入。');
  }
  return { filename, hash };
}

export function downloadBackup(blob, filename = 'air780ehv-before-' + Date.now() + '.bin') {
  const link = document.createElement('a');
  link.href = URL.createObjectURL(blob);
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 60_000);
}
