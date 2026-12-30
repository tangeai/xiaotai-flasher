import { useEffect, useRef, useState } from 'react';
import { FirmwareFileInput } from '../FirmwareFileInput.jsx';
import { getLanguage, t } from '../i18n.mjs';
import { lierdaWriteRates } from '../settings.mjs';
import { board, loadReleases, prepareInput, slug } from './firmware.mjs';

export const say = (zh, en) => getLanguage() === 'en' ? en : zh;
const hex = value => '0x' + value.toString(16).padStart(8, '0');

export function useFirmware(device) {
  const [local, setLocal] = useState(false);
  const [file, setFile] = useState(null);
  const [releases, setReleases] = useState();
  const [version, setVersion] = useState('');
  const [checked, setChecked] = useState(null);
  const [attempt, setAttempt] = useState(0);
  const [refresh, setRefresh] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    loadReleases(controller.signal).then(
      list => { if (!controller.signal.aborted) setReleases(list); },
      () => { if (!controller.signal.aborted) setReleases(null); },
    );
    return () => controller.abort();
  }, [refresh]);

  const reload = () => {
    setReleases(undefined);
    setRefresh(n => n + 1);
  };
  const release = releases?.find(r => r.version === version)
    ?? releases?.find(r => r.recommended) ?? releases?.[0];
  const source = local ? file : release;
  useEffect(() => {
    setChecked(null);
    if (!device || !source) return;
    const controller = new AbortController();
    const key = { source, device, attempt, releases };
    prepareInput({ file: local ? file : null, release, releases, mode: device.mode }, controller.signal).then(
      prepared => { if (!controller.signal.aborted) setChecked({ ...key, prepared }); },
      error => { if (!controller.signal.aborted) setChecked({ ...key, error: error.message }); },
    );
    return () => controller.abort();
  }, [source, device, attempt, local, file, release, releases]);

  const current = checked && checked.source === source && checked.device === device &&
    checked.attempt === attempt && checked.releases === releases ? checked : null;
  let warning;
  if (local && !file) warning = say('请选择本地固件。', 'Select a local firmware file.');
  else if (!local && !release) warning = releases === undefined ? t('正在读取…')
    : say('暂无可选的在线固件，可导入本地 BINPKG 或 APP IMG。', 'No online firmware. Select a local BINPKG or APP IMG.');
  else if (device) warning = current ? current.error : t('正在校验固件…');
  const retry = !local && current?.error ? () => setAttempt(n => n + 1) : undefined;
  return { file, setFile, local, setLocal, warning, releases, release, setVersion, reload, retry, prepared: current?.prepared };
}

export function FirmwarePanel({ firmware, settings, setSettings, busy, connected, baudRate }) {
  const { file, setFile, local, setLocal, release, releases, setVersion, reload } = firmware;
  const change = key => event => setSettings({ ...settings, [key]: event.target.value });
  return (
    <>
      <h2 id="firmware-title">{t('选择固件')}</h2>
      <div className="choices row" role="group" aria-label={t('选择固件来源')}>
        {[t('小钛固件'), say('本地固件', 'Local firmware')].map((label, index) => (
          <label key={index}>
            <input type="radio" name="air-source" className="sr-only" value={index ? 'local' : 'official'}
              checked={local === Boolean(index)} disabled={busy} onChange={() => setLocal(Boolean(index))} />
            {label}
          </label>
        ))}
      </div>
      <div className="options">
        {!local && (
          <>
            <label className="field span">
              {t('开发板型号')}
              <select id="air-board" disabled={busy}>
                <option value={slug}>{board} · EC718HM {say('视频板', 'video board')}</option>
              </select>
            </label>
            <label className="field span">
              {t('固件版本')}
              <select id="air-version" disabled={busy || !release} value={release?.version ?? ''}
                onChange={e => setVersion(e.target.value)}>
                {!release && <option value="">{releases === undefined ? t('正在读取…')
                  : releases === null ? t('固件目录暂不可用') : t('暂无正式版本')}</option>}
                {releases?.map(({ version, recommended, prerelease }) => (
                  <option key={version} value={version}>
                    {version}{prerelease ? t('（测试版）') : ''}{recommended ? t('（推荐）') : ''}
                  </option>
                ))}
              </select>
            </label>
            {release && <p className="callout span" id="manifest" title={release.source_filename}>{release.filename}</p>}
            {!release && releases !== undefined && (
              <button className="btn" type="button" disabled={busy} onClick={reload}>
                {say('刷新固件目录', 'Refresh firmware catalog')}
              </button>
            )}
          </>
        )}
        <label className="field span" hidden={!local}>
          {say('本地固件', 'Local firmware')}
          <FirmwareFileInput id="air-file" accept=".binpkg,.soc,.img" disabled={busy}
            file={file} onFileChange={setFile} />
          <small>{say('支持本板已核验的 BINPKG、SOC 和 APP IMG。SOC 需要在线同版完整包，离线时请导入解压后的 airbase.binpkg。', 'Use a verified BINPKG, SOC or APP IMG. SOC requires its matching online package. Offline, choose the extracted airbase.binpkg.')}</small>
        </label>
      </div>
      <details className="settings-group" id="advanced">
        <summary>{t('高级设置')}</summary>
        <div className="options">
          <label className="field">
            {t('烧录波特率')}
            <select id="air-write-rate" value={settings.rate} disabled={busy || connected} onChange={change('rate')}>
              {lierdaWriteRates.map(rate => <option key={rate} value={rate}>{rate}</option>)}
              <option value="custom">{t('自定义')}</option>
            </select>
            <small>{say('仅用于 USB 下载口。运行口使用 115200，支持的速率取决于设备和驱动。', 'Only for the download port. Runtime ports use 115200. Supported rates depend on the driver.')}</small>
          </label>
          {settings.rate === 'custom' && (
            <label className="field">
              {t('自定义波特率')}
              <input id="air-custom-baud" type="text" inputMode="numeric" value={settings.custom}
                disabled={busy || connected} aria-invalid={!baudRate} aria-describedby={baudRate ? undefined : 'air-baud-error'}
                onChange={change('custom')} />
              {!baudRate && <small className="error" id="air-baud-error">{say('请输入 100 至 3276700 之间的 100 整数倍。', 'Use a multiple of 100 between 100 and 3276700.')}</small>}
            </label>
          )}
          <label className="field">
            {t('连接前复位')}
            <select id="air-before-reset" value={settings.before} onChange={change('before')} disabled={busy || connected}>
              <option value="auto">{say('通过运行口自动进入下载模式', 'Switch automatically via runtime ports')}</option>
              <option value="manual">{t('手动进入下载模式')}</option>
            </select>
            <small>{say('已装小钛时自动核对用户口并切换。首次弹窗选 MI_06，再选 MI_02。首装选手动模式。', 'Use granted ports automatically. If prompted, select MI_06, then MI_02. Use manual mode for first install.')}</small>
          </label>
          <label className="field">
            {t('烧录后复位')}
            <select id="air-after-reset" value={settings.after} disabled={busy} onChange={change('after')}>
              <option value="reset">{t('重启并运行固件')}</option>
              <option value="stay">{t('停留在下载模式')}</option>
            </select>
            <small>{t('校验通过后执行所选操作。选择停留时，按板上的 RESET 启动固件。')}</small>
          </label>
        </div>
      </details>
    </>
  );
}

export function ConfirmFlash({ device, prepared, after, onCancel, onConfirm }) {
  const ref = useRef(null);
  const [checked, setChecked] = useState(false);
  const install = device.mode === 'install';
  useEffect(() => {
    ref.current.showModal();
  }, []);

  return (
    <dialog ref={ref} aria-labelledby="confirm-title" onCancel={onCancel}>
      <h2 id="confirm-title">{t('确认烧录')}</h2>
      <dl className="flash-summary">
        <div><dt>{t('目标芯片')}</dt><dd>EC718HM</dd></div>
        <div><dt>{t('目标开发板')}</dt><dd>{board}</dd></div>
        <div><dt>{say('设备固件', 'Installed')}</dt><dd>{device.label}</dd></div>
        <div><dt>{t('固件版本')}</dt><dd>{prepared.version}</dd></div>
        <div><dt>{t('固件包')}</dt><dd>{prepared.name}</dd></div>
        <div><dt>{t('写入前备份')}</dt><dd>{t('全部内部 Flash（@0 MiB）', 8)}</dd></div>
        {device.ranges.map(({ role, start, end }) => (
          <div key={role}><dt>{role}</dt><dd><code>{hex(start)} – {hex(end - 1)}</code></dd></div>
        ))}
        <div><dt>{t('烧录后复位')}</dt><dd>{after === 'reset' ? t('重启并运行固件') : t('停留在下载模式')}</dd></div>
      </dl>
      <p className={install ? 'error' : ''}>{install
        ? say('首次安装会替换原系统和应用，可能重建引导信息（0x00000000 – 0x00002fff）并丢失原有数据。请先准备恢复固件。', 'First install replaces the system and app, may rebuild boot metadata (0x00000000 – 0x00002fff) and may erase data. Prepare recovery firmware first.')
        : say('仅更新 APP，保留底包和其他分区。', 'APP only. All other partitions are preserved.')}</p>
      <p className="muted">{say('写入前将备份完整 Flash 到此浏览器并校验。写入和回读时请勿断开 USB。', 'The full flash backup will be saved and verified in this browser before programming. Do not disconnect USB.')}</p>
      <label className="check actions">
        <input type="checkbox" checked={checked} onChange={e => setChecked(e.target.checked)} />
        {say('已核对实物为 Air780EHV_A11 整机开发板 V1.4，确认上述范围。', 'I verified the Air780EHV_A11 V1.4 board and the write range.')}
      </label>
      <div className="row dialog-actions actions">
        <button className="btn" type="button" onClick={onCancel}>{t('返回')}</button>
        <button className="btn primary" type="button" disabled={!checked} onClick={onConfirm}>
          {install ? t('清除数据并重装') : t('确认写入')}
        </button>
      </div>
    </dialog>
  );
}
