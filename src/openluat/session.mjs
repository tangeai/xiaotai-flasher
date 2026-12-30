import { board, checkBootSample, identifyFlash, loadAgentBytes, rangesFor, selectParts, verifyFlash } from './firmware.mjs';
import { loadAgent, readBootSample, readFlash, restart, writePart } from './protocol.mjs';
import { openPort } from './transport.mjs';

// The verified bytes, plan and live port never leave this session. The UI cannot
// supply addresses, change parts, or turn a failed update into a full install.
export async function connectBoard(port, { signal, log, progress, running, mac, onDisconnect, baudRate }) {
  log('正在校验合宙 USB AgentBoot。');
  const agent = await loadAgentBytes(signal);
  const io = await openPort(port, true, signal, mac, baudRate);
  let state = 'checking';
  try {
    log((io.mac ? 'Mac' : 'Windows / Linux') + ' · USB ' + io.baudRate + ' · 正在核对 ROM 和容量。');
    await loadAgent(io, agent);
    await checkBootSample(await readBootSample(io));
    log('8 MiB 容量和启动程序初检通过，正在回读 Flash 并核对完整底包。');
    const before = await readFlash(io, progress);
    const profile = await identifyFlash(before);
    signal.throwIfAborted();
    if (running && profile.installed !== running) throw new Error('运行版本与下载口回读不符，已停止。');
    const update = profile.mode === 'update';
    const plan = rangesFor(profile.mode);
    log(profile.label + ' · ' + (update ? '仅更新 APP，保留底包和其他分区。' : '首装将替换原有系统。'));
    for (const part of plan) {
      log(part.role + ' · 0x' + part.start.toString(16) + ' – 0x' + part.end.toString(16) + '（不含末地址）');
    }
    const detached = () => {
      if (state !== 'ready') return;
      state = 'closed';
      void io.close().catch(() => {});
      onDisconnect?.();
    };
    if (port.connected === false) throw new Error('USB 设备已断开。');
    state = 'ready';
    port.addEventListener('disconnect', detached, { once: true });
    return {
      ...profile,
      ranges: plan.map(({ role, start, end }) => ({ role, start, end })),
      backup: () => new Blob([before], { type: 'application/octet-stream' }),
      async disconnect() {
        if (state !== 'ready') return;
        state = 'closed';
        port.removeEventListener('disconnect', detached);
        try {
          await restart(io);
        } finally {
          await io.close().catch(() => {});
        }
      },
      async flash({ file = null, restartAfter = true } = {}) {
        if (state !== 'ready') throw new Error('请重新连接设备。');
        state = 'writing';
        port.removeEventListener('disconnect', detached);
        try {
          // Revalidate the selected file after confirmation, before any burn command.
          const selected = await selectParts(file, profile.mode);
          signal.throwIfAborted();
          if (!port.readable || !port.writable || port.connected === false) throw new Error('USB 设备已断开。');
          const total = selected.reduce((n, part) => n + part.data.length, 0);
          let sent = 0;
          for (const part of selected) {
            log('正在写入 ' + part.role + ' · ' + part.data.length + ' 字节。');
            await writePart(io, part, n => progress(0.7 * (sent + n) / total));
            sent += part.data.length;
          }
          log('设备写入状态正常。正在逐字节回读镜像和保留区。');
          const after = await readFlash(io, n => progress(0.7 + 0.3 * n));
          verifyFlash(before, after, selected, profile.mode);
          log(board + ' · 镜像和保留区回读通过。');
          if (!restartAfter) {
            log('已按设置停留在下载模式。请松开 BOOT 并按 RESET 启动设备。');
            return false;
          }
          try {
            await restart(io);
            return true;
          } catch {
            log('回读已通过，未收到重启确认。请检查设备是否已启动，勿重复烧录。');
            return false;
          }
        } finally {
          state = 'closed';
          await io.close().catch(() => {});
        }
      },
    };
  } catch (error) {
    await io.close().catch(() => {});
    throw error;
  }
}
