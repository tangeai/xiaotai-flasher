import { useEffect, useRef, useState } from 'react';
import { LogConsole } from '../App.jsx';
import { SplitWorkbench } from '../SplitWorkbench.jsx';
import { localPlatforms } from '../catalog-platforms.mjs';
import { getLanguage, t } from '../i18n.mjs';
import { useWorkbench } from '../useWorkbench.js';
import { downloadBackup, saveBackup } from './backup.mjs';
import { board, supportsRuntime } from './firmware.mjs';
import { ConfirmFlash, FirmwarePanel, say, useFirmware } from './Firmware.jsx';
import { AirHeader } from './Header.jsx';
import { canDirectUsb, checkMacUsb, grantedMacDevice, switchMacUsb } from './mac-usb.mjs';
import { connectBoard } from './session.mjs';
import { choosePort, downloadRate, findPair, findRuntime, initialPorts, switchSerial, waitForLoader } from './transport.mjs';

// The workbench's serial monitor is shared. Restrict its picker to runtime ports
// here, so that a log action cannot open the download port.
const monitorSerial = {
  async requestPort() {
    const port = await choosePort(false);
    return {
      get readable() { return port.readable; },
      get writable() { return port.writable; },
      close: () => port.close(),
      async open(options) {
        await port.open(options);
        try {
          await port.setSignals({ dataTerminalReady: true, requestToSend: true });
        } catch (error) {
          await port.close().catch(() => {});
          throw error;
        }
      },
    };
  },
};

const links = { esp32: './', bk7258: './?board=lckfb-bk7258&from=openluat-air780ehv', lierda: './?board=lierda-ec718pm-lite' };

export function AirWorkbench() {
  const [language, updateLanguage] = useState(getLanguage);
  const [stage, setStage] = useState('idle');
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [logs, setLogs] = useState([]);
  const [progress, setProgress] = useState(null);
  const [pending, setPending] = useState(null);
  const [backup, setBackup] = useState(null);
  const [settings, setSettings] = useState({ rate: '921600', custom: '', before: 'auto', after: 'reset' });
  const [rate, setRate] = useState('115200');
  const monitor = useWorkbench(monitorSerial);
  const session = useRef(null);
  const runtime = useRef(null);
  const grantLoader = useRef(null);
  const active = useRef(null);
  const expectedVersion = useRef(null);
  const device = session.current;
  const firmware = useFirmware(device);
  const baudRate = downloadRate(settings.rate === 'custom' ? settings.custom : settings.rate);
  const manual = settings.before === 'manual';
  const writing = busy === 'write';
  const ready = Boolean(device && stage === 'ready');
  const locked = Boolean(busy || pending || monitor.busy || monitor.monitoring);
  const switching = stage === 'switch' || stage === 'boot';
  const completed = stage === 'done' || stage === 'verified';
  const available = monitor.serialAvailable;
  const log = message => setLogs(previous => [...previous, message]);
  const report = value => setProgress(previous => ({ ...previous, percent: Math.floor(value * 100) }));

  useEffect(() => {
    document.documentElement.lang = language;
    document.title = t('小钛') + ' · ' + t('固件烧录与串口日志工作台') + ' · Air780EHV';
  }, [language]);
  useEffect(() => {
    const onLeave = event => {
      if (session.current || active.current) {
        event.preventDefault();
        event.returnValue = true;
      }
    };
    window.addEventListener('beforeunload', onLeave);
    return () => window.removeEventListener('beforeunload', onLeave);
  }, []);

  function reset() {
    runtime.current = null;
    expectedVersion.current = null;
    setStage('idle');
    setProgress(null);
    setError('');
  }

  async function run(task, action) {
    if (active.current || monitor.busy || monitor.monitoring) return;
    const control = new AbortController();
    active.current = control;
    setBusy(task);
    setError('');
    monitor.setTab('flash');
    try {
      await action(control.signal);
    } catch (e) {
      const cancelled = task !== 'write' && (control.signal.aborted || e.name === 'NotFoundError' || e.name === 'AbortError');
      const message = cancelled ? say('已取消操作。', 'Cancelled.') : e.message;
      setError(cancelled ? '' : message);
      log(message);
    } finally {
      active.current = null;
      setBusy('');
    }
  }

  async function inspectPort(port, signal) {
    signal.throwIfAborted();
    setBusy('inspect');
    setStage('boot');
    setProgress({ message: say('正在回读设备', 'Reading flash'), percent: 0 });
    try {
      session.current = await connectBoard(port, {
        signal, baudRate, log, progress: report, running: runtime.current?.version,
        onDisconnect() {
          session.current = null;
          setPending(null);
          reset();
          const message = say('下载口已断开，请重新连接并核对设备。', 'Port disconnected. Reconnect and check the board.');
          setError(message);
          log(message);
        },
      });
      setBackup(null);
      setStage('ready');
    } catch (e) {
      if (!signal.aborted && (port.connected === false || e.cause?.name === 'NetworkError' || e.name === 'NetworkError')) {
        log(e.message);
        reset();
        throw new Error(say('下载口已断开，本次未擦写。回到首页后请重新连接，仍在下载模式请选下载口。',
          'Loader disconnected. No writes. Reconnect from the home screen or select the loader if still in download mode.'));
      }
      log(say('本轮读取未写入 Flash。如仍停在下载模式，请松开 BOOT 并按 RESET。', 'No flash write during inspection. Release BOOT and press RESET if still in download mode.'));
      throw e;
    } finally {
      setProgress(null);
    }
  }

  function inspect() {
    if (!baudRate) return;
    run('inspect', async signal => {
      const port = await choosePort(true);
      if (stage === 'idle') setLogs([]);
      await inspectPort(port, signal);
    });
  }

  async function waitForBoot(current, signal) {
    runtime.current = { version: current };
    setStage('boot');
    setBusy('waiting');
    log(say('已发送下载命令，等待 USB 下载口。', 'Download requested. Waiting for the USB loader.'));
    let port;
    let picked = false;
    try {
      port = await waitForLoader(signal, navigator.serial, choose => {
        grantLoader.current = () => {
          picked = true;
          setBusy('inspect');
          choose();
        };
        setBusy('grant');
        log(say('仍在自动查找下载口。首次使用或更换 USB 插口，可点「选择下载口」授权 17D1:0001。',
          'Still checking for the loader. On first use or after changing USB sockets, select the 17D1:0001 loader to grant access.'));
      });
    } catch (error) {
      if (!picked || signal.aborted) reset();
      throw error;
    } finally {
      grantLoader.current = null;
    }
    if (!port) {
      log(say('未发现已授权的下载口。仍在下载模式请点「选择下载口」，已回到首页请取消后重新连接。',
        'No authorized loader found. Select the loader in download mode, or cancel and reconnect from the home screen.'));
      return;
    }
    if (!picked) log(say('已自动识别下载口，正在连接。', 'Found the authorized loader. Connecting…'));
    await inspectPort(port, signal);
  }

  async function direct(signal, granted) {
    setLogs([]);
    let current;
    try {
      current = await switchMacUsb(signal, navigator, granted);
    } catch (error) {
      log(say('USB 直连未完成。也可以按住 BOOT 复位，松开 BOOT 后选择下载口。', 'Direct USB did not complete. You can hold BOOT during reset, release it and select the loader.'));
      throw error;
    }
    await waitForBoot(current, signal);
  }

  async function switchPort(info, port, signal) {
    setBusy('switch');
    await switchSerial(info, port, signal);
    log(say('切换口已确认 Air780EHV_A11。', 'Control interface verified as Air780EHV_A11.'));
    await waitForBoot(info.version, signal);
  }

  function verifyStartup(current) {
    if (current !== expectedVersion.current) throw new Error('设备启动版本与本次固件不符。');
    setStage('verified');
    log(say('启动核验通过。', 'Startup verified.'));
  }

  function advance(pick = false) {
    if (stage === 'boot' || (stage === 'idle' && manual)) return inspect();
    if (ready) return run('disconnect', async () => {
      session.current = null;
      reset();
      await device.disconnect();
      log(say('已退出下载模式。', 'Exited download mode.'));
    });
    if (stage === 'switch') return run('switch', async signal => {
      await switchPort(runtime.current, await choosePort(false), signal);
    });
    run('runtime', async signal => {
      if (stage === 'idle') setLogs([]);
      let ports = pick ? [] : await initialPorts(signal);
      if (!pick && !ports.length && stage === 'idle') {
        const usb = await grantedMacDevice();
        signal.throwIfAborted();
        if (usb) return direct(signal, usb);
      }
      signal.throwIfAborted();
      if (!ports.length) ports = [await choosePort(false)];
      else log(say('正在检查已授权的合宙串口，请让设备停留在首页。', 'Checking granted OpenLuat ports. Keep the device on its home screen.'));
      const info = stage === 'done' ? await findRuntime(ports, signal) : await findPair(ports, signal);
      signal.throwIfAborted();
      log('小钛 v' + info.version + ' · ' + say('底包与应用 ABI 核对通过，设备空闲。', 'Base and APP ABI verified. Board idle.'));
      if (stage === 'done') return verifyStartup(info.version);
      if (!supportsRuntime(info.version)) throw new Error('当前应用不在可更新版本内。');
      runtime.current = { ...info, time: performance.now() };
      setStage('switch');
      if (info.control) await switchPort(runtime.current, info.control, signal);
      else log(info.ports.length === 1
        ? say('当前网页只看到用户口，请点「切换下载模式」授权同一块板的 MI_02。', 'Only the user port is visible. Grant access to MI_02 on the same board.')
        : say('无法唯一确认切换口，请点「切换下载模式」选择同一块板的 MI_02。', 'Cannot identify a unique control port. Select MI_02 on the same board.'));
    });
  }

  function flash() {
    setPending(null);
    if (!ready || !pending || firmware.warning || pending.device !== session.current ||
        !pending.prepared || pending.prepared !== firmware.prepared || pending.after !== settings.after) return;
    run('write', async () => {
      const start = performance.now();
      const blob = device.backup();
      setProgress({ outcome: 'writing', message: say('正在保存备份', 'Saving backup'), percent: 0 });
      try {
        const saved = await saveBackup(blob);
        setBackup({ blob, ...saved });
        log(say('备份已保存并核验 · ', 'Backup saved and verified · ') + saved.filename + ' · SHA-256 ' + saved.hash);
      } catch (error) {
        setProgress(null);
        throw new Error(say('备份失败，未写入 Flash。', 'Backup failed. No write. ') + error.message);
      }
      if (device !== session.current) {
        setProgress(null);
        throw new Error('下载口已断开，未写入 Flash。');
      }
      try {
        log(t('选定固件：@0\n', pending.prepared.name).trimEnd());
        setProgress({ outcome: 'writing', message: t('烧录中…'), percent: 0 });
        const restarted = await device.flash({ file: pending.prepared.input, restartAfter: pending.after === 'reset' });
        expectedVersion.current = pending.prepared.version;
        const seconds = Math.round((performance.now() - start) / 1000);
        log(say('备份、写入及校验耗时 ', 'Backup, programming and verification took ') + seconds + ' s.');
        if (restarted) log(say('设备已确认重启。', 'Device acknowledged reset.'));
        setStage('done');
        setProgress({ outcome: 'success', message: t('校验通过'), percent: 100 });
      } catch (e) {
        setStage('stopped');
        setProgress(previous => ({ ...previous, outcome: 'failed', message: t('烧录未完成') }));
        log(say('请保留备份和日志，勿切换成首装重试。', 'Keep the backup and logs. Do not retry as a first install.'));
        throw e;
      } finally {
        session.current = null;
        runtime.current = null;
      }
    });
  }

  const unsafe = !available || locked || !baudRate;
  const connected = switching || ready;
  const status = error || ({
    runtime: say('正在核对运行状态…', 'Checking application…'),
    switch: say('正在切换下载模式…', 'Switching to download mode…'),
    waiting: say('正在等待已授权的下载口…', 'Waiting for the authorized loader…'),
    grant: say('等待下载口，仍在自动查找。首次使用可点「选择下载口」授权。', 'Still looking for the loader. Select it to grant first-time access.'),
    inspect: say('正在核对设备和分区…', 'Checking device and partitions…'),
    disconnect: say('正在断开…', 'Disconnecting…'),
    write: t('烧录中…'),
  }[busy]) || (ready && say('已连接', 'Connected') + ' · ' + board + ' · ' + say('内部 Flash 8 MiB', '8 MiB internal flash')) || ({
    verified: say('启动核验通过', 'Startup verified'),
    done: say('回读通过，等待开机核验', 'Verified. Awaiting startup check'),
    boot: say('等待下载口', 'Waiting for loader'),
    switch: say('已核对运行状态', 'Application checked'),
  }[stage] || t('尚未连接烧录串口'));
  const button = {
    idle: manual ? t('选择下载口') : error ? t('重新连接') : t('连接设备'),
    switch: say('切换下载模式', 'Enter download mode'),
    boot: t('选择下载口'),
    ready: t('断开连接'),
    done: say('核验启动', 'Check startup'),
  }[stage];
  const hint = {
    idle: manual ? say('按住 BOOT 复位，松开后选择 USB 下载口 17D1:0001。', 'Reset while holding BOOT. Release it and select the 17D1:0001 loader.')
      : say('只接一块板，回到小钛首页后点「连接设备」自动切换。首次授权按提示选 MI_06、MI_02 和下载口。', 'Connect one board. On the XiaoTai home screen, click Connect. If prompted, grant MI_06, MI_02 and then the loader.'),
    switch: say('点「切换下载模式」授权同一块板的 MI_02（可能显示为 com）。请勿选 MI_04 或重复选用户口。', 'Grant access to the same board’s MI_02 control port (may be named com). Do not choose MI_04 or the user port.'),
    boot: say('等待 USB 重新连接，点击「选择下载口」，选择新出现的下载口 17D1:0001。', 'Wait for USB, then select the 17D1:0001 loader.'),
    done: say('请回到首页，点击「核验启动」。如有弹窗，请选用户口 MI_06。如选择了停留在下载模式，请先按 RESET。', 'When home, check startup on MI_06. If staying in download mode, press RESET first.'),
    verified: say('启动版本与 ABI 已核对。请确认网络和绑定状态。', 'Startup version and ABI verified. Check network and binding.'),
    stopped: say('写入未确认完成。请保留备份和日志，勿切换成首装重试。', 'Write not verified. Keep the backup and log. Do not retry as a first install.'),
  }[stage];
  const readiness = busy ? t('正在处理，请保持 USB 连接。')
    : completed ? t('校验通过') : stage === 'stopped' ? t('烧录未完成')
    : firmware.warning || (ready ? device.mode === 'install'
      ? say('首次安装将替换原系统，请确认备份和恢复方案。', 'First install replaces the system. Verify your recovery plan.')
      : say('固件已就绪。仅更新 APP，保留其他分区。', 'Firmware ready. APP only. Other partitions are preserved.')
      : firmware.local && firmware.file ? t('已选择固件包。连接设备后将按识别到的板型校验。')
      : t('先连接设备，再选择固件。'));

  return (
    <>
      <AirHeader language={language} updateLanguage={updateLanguage} reload={firmware.reload}
        disabled={locked || firmware.releases === undefined} />
      <main className="app air780">
        {!available && (
          <p className="callout" role="status">
            {t('当前环境无法访问串口，请使用桌面 Chrome 或 Edge 打开 HTTPS 烧录页。')}
          </p>
        )}
        <section className="device-bar row" aria-label={t('烧录设备连接')}>
          <h2>{t('烧录设备')}</h2>
          <label className="row">
            {t('芯片平台')}
            <select value="__openluat__" disabled={locked || connected}
              onChange={e => location.assign(links[e.target.value])}>
              {Array.from(localPlatforms, ([id, name]) => <option key={id} value={id}>{t(name)}</option>)}
              <option value="__openluat__">{say('合宙', 'OpenLuat')}（Air780EHV）</option>
            </select>
          </label>
          <p role="status" className={'device-status ' + (error ? 'error' : ready || stage === 'verified' ? 'connected' : 'muted')}>
            {status}
          </p>
          {busy === 'grant' && <button className="btn primary" onClick={() => grantLoader.current?.()}>{t('选择下载口')}</button>}
          {busy ? !writing && busy !== 'disconnect' && (
            <button className="btn" onClick={() => active.current?.abort()}>{t('取消连接')}</button>
          ) : (
            <>
              {button && <button className={'btn' + (ready ? '' : ' primary')} disabled={unsafe}
                aria-describedby={ready ? undefined : 'air-port-hint'} onClick={() => advance()}>{button}</button>}
              {stage === 'idle' && !manual && (
                <>
                  {canDirectUsb() && <button className="btn" disabled={unsafe} onClick={() => run('runtime', direct)}>{say('USB 直连', 'Direct USB')}</button>}
                  {error && <button className="btn" disabled={unsafe} onClick={() => advance(true)}>{t('选择其他串口')}</button>}
                </>
              )}
              {stage === 'done' && canDirectUsb() && (
                <button className="btn" disabled={unsafe}
                  onClick={() => run('runtime', async signal => verifyStartup(await checkMacUsb(signal)))}>
                  {say('USB 核验启动', 'Check startup via USB')}
                </button>
              )}
              {(switching || completed || stage === 'stopped') && (
                <button className="btn" disabled={locked} onClick={reset}>
                  {switching ? t('取消连接') : t('重新连接')}
                </button>
              )}
            </>
          )}
          {!ready && !busy && (
            <p id="air-port-hint" className="reset-hint">
              {monitor.monitoring ? say('请先断开日志串口，再连接烧录设备。', 'Disconnect the serial monitor before flashing.')
                : baudRate ? hint : t('请在高级设置中输入有效的自定义波特率。')}
              {stage === 'idle' && !manual && <>
                {say(' 首装请按住 BOOT 复位，松开后点「', ' For first install, hold BOOT during reset, release it and click ')}
                <button className="sync-link" disabled={unsafe} onClick={inspect}>{t('选择下载口')}</button>
                {say('」。', '.')}
              </>}
            </p>
          )}
        </section>
        <SplitWorkbench>
          <section id="firmware-panel" className="flash-panel" aria-labelledby="firmware-title">
            <div className="flash-settings">
              <FirmwarePanel firmware={firmware} settings={settings} setSettings={setSettings}
                connected={connected} busy={locked} baudRate={baudRate} />
              {(ready || backup) && (
                <button className="btn actions" type="button" disabled={locked}
                  onClick={() => downloadBackup(backup?.blob ?? device.backup(), backup?.filename)}>
                  {t('下载烧录前备份')}
                </button>
              )}
              {completed && (
                <div className="row actions">
                  <button className="btn" type="button" disabled={busy || monitor.busy} onClick={() => {
                    monitor.setTab('log');
                    if (!monitor.monitoring) monitor.toggleMonitor(rate, 'openluat');
                  }}>{t('查看设备日志')}</button>
                  <a href="https://xiaotai.chat/devices">{t('前往设备管理')}</a>
                </div>
              )}
            </div>
            <section className="launch" aria-label={t('执行烧录')}>
              <div className="row spread">
                <p className="muted" id="start-hint" aria-live="polite">{readiness}</p>
                <button className="btn primary" id="start" type="button"
                  disabled={locked || !ready || (!firmware.prepared && !firmware.retry)}
                  aria-describedby="start-hint"
                  onClick={firmware.retry ?? (() => setPending({ device, prepared: firmware.prepared, after: settings.after }))}>
                  {writing ? t('烧录中…') : firmware.retry ? t('重试下载') : t('开始烧录')}
                </button>
              </div>
              {progress && (
                <div className="actions">
                  <div className="row spread">
                    <strong role="status" data-outcome={progress.outcome}>{t(progress.message)}</strong>
                    <span>{progress.percent}%</span>
                  </div>
                  <progress
                    max="100"
                    value={progress.percent}
                    aria-label={busy === 'inspect' ? say('设备回读进度', 'Readback progress') : t('烧录进度')}
                  />
                </div>
              )}
            </section>
          </section>
          <LogConsole workbench={{ ...monitor, busy: Boolean(busy || pending || connected || monitor.busy),
            flashLog: logs.join('\n'), progress }} rate={rate} setRate={setRate} platform="openluat" />
        </SplitWorkbench>
      </main>
      {pending && ready && <ConfirmFlash {...pending} onCancel={() => setPending(null)} onConfirm={flash} />}
    </>
  );
}
