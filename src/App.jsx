import { getLanguage, releaseLabel, setLanguage, t } from './i18n.mjs';
import { previewOffset, timestampedPreview } from './serial-preview.mjs';
import { Fragment, memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { FirmwareFileInput } from './FirmwareFileInput.jsx';
import { SplitWorkbench } from './SplitWorkbench.jsx';
import brandMark from './assets/xiaotai-brand-mark.png';
import { boardLinkSlug, loadBoardCatalog } from './catalog.mjs';
import { flashProtocol, localPlatforms } from './catalog-platforms.mjs';
import { prepareFirmware } from './firmware.mjs';
import { lierdaBoards, prepareLierdaFirmware } from './lierda-firmware.mjs';
import { lierdaBoardForLink } from './lierda-boards.mjs';
import { getLierdaFlashPlan } from './lierda-package.mjs';
import {
  LierdaFirmwarePicker,
  LierdaFlashSummary,
  matchesLierdaDevice,
  useLierdaPreflight,
} from './lierda-ui.jsx';
import { parseLierdaBaudrate, USB_BAUD } from './lierda-serial.mjs';
import { canUseLierdaMacUsb } from './lierda-mac.mjs';
import { bkSettingFields, lierdaManualEntryHelp, lierdaSettingFields, lierdaWriteRates, settingFields } from './settings.mjs';
import { useWorkbench } from './useWorkbench.js';

const logRates = ['115200', '9600', '57600', '230400', '460800', '921600'];
const defaultSettings = Object.fromEntries(
  [...settingFields, ...bkSettingFields, ...lierdaSettingFields].map(([key, , options]) => [key, options[0][0]]),
);
const recommendedVersion = (board) =>
  board?.versions.find((version) => version.recommended)?.version ??
  board?.versions[0]?.version ??
  '';
const offlineLierdaBoards = lierdaBoards.map(board => ({
  slug: board.slug, model: board.name, chip: board.chip, versions: [],
}));
let nextSegmentId = 0;
const newSegment = () => ({ id: nextSegmentId++, file: null, offset: '' });

function Check({ children, help, ...props }) {
  return (
    <label className="check">
      <input type="checkbox" {...props} />
      <span>
        {children}
        {help && <small>{help}</small>}
      </span>
    </label>
  );
}

function FlashOptions({ settings, change, disabled, official, connected, bk, lierda, invalidLierdaBaudrate }) {
  const fields = lierda
    ? lierdaSettingFields
    : bk
      ? [...bkSettingFields, ...settingFields.filter(([key]) => key === 'after-reset')]
      : settingFields;
  return (
    <details className="settings-group" id="advanced">
      <summary>{t('高级设置')}</summary>
      <div className="options">
        {lierda && (
          <>
            <label className="field">
              {t('烧录波特率')}
              <select
                id="lierda-write-rate"
                value={settings['lierda-write-rate']}
                disabled={disabled || connected}
                onChange={(event) => change('lierda-write-rate', event.target.value)}
              >
                {lierdaWriteRates.map((rate) => (
                  <option key={rate} value={rate}>{rate}</option>
                ))}
                <option value="custom">{t('自定义')}</option>
              </select>
              <small>{t('连接 QDLoader 时使用所选速率，可用速率取决于设备和驱动。运行态 AT 口使用 115200。')}</small>
            </label>
            {settings['lierda-write-rate'] === 'custom' && (
              <label className="field">
                {t('自定义波特率')}
                <input
                  id="lierda-custom-baud"
                  type="text"
                  inputMode="numeric"
                  value={settings['lierda-custom-baud']}
                  disabled={disabled || connected}
                  aria-invalid={invalidLierdaBaudrate}
                  aria-describedby={invalidLierdaBaudrate ? 'lierda-baud-error' : undefined}
                  onChange={(event) => change('lierda-custom-baud', event.target.value)}
                />
                {invalidLierdaBaudrate && (
                  <small id="lierda-baud-error" className="error">
                    {t('请输入 100 至 3276700 之间、且为 100 整数倍的 QDLoader 波特率。')}
                  </small>
                )}
              </label>
            )}
          </>
        )}
        {fields.map(([key, label, options, help]) => (
          <label className="field" key={key}>
            {t(label)}
            <select
              id={key}
              value={settings[key]}
              onChange={(event) => change(key, event.target.value)}
              disabled={
                disabled ||
                (official && key === 'expected-chip') ||
                (connected && ['before-reset', 'write-rate', 'bk-before-reset', 'lierda-before-reset'].includes(key))
              }
            >
              {options.map(([value, title]) => (
                <option key={value} value={value}>
                  {t(title ?? value)}
                </option>
              ))}
            </select>
            <small>{t(key === 'lierda-before-reset' && settings[key] === 'manual' ? lierdaManualEntryHelp : help)}</small>
          </label>
        ))}
        {bk ? (
          <small className="span">
            {t('板端下载接口为 DL_UART0。日志波特率可在串口日志面板单独设置。')}
          </small>
        ) : !lierda && (
          <>
            <Check
              checked={settings.compress}
              disabled={disabled}
              onChange={(event) => change('compress', event.target.checked)}
              help={t('压缩串口传输的数据，写入 Flash 的内容保持原样。')}
            >
              {t('压缩传输')}
            </Check>
            <details className="span">
              <summary>{t('擦除选项')}</summary>
              <Check
                checked={settings.eraseAll}
                disabled={disabled}
                onChange={(event) => change('eraseAll', event.target.checked)}
                help={t('写入前擦除整片 Flash。默认只擦除镜像覆盖的扇区。')}
              >
                {t('全片擦除')}
              </Check>
            </details>
            <small className="span">
              {t('写入后始终校验。模式、频率和容量覆写只用于对应芯片的启动镜像位置。')}
            </small>
          </>
        )}
      </div>
    </details>
  );
}

function FirmwarePicker({
  catalog, boardPicker, supported,
  origin,
  choose,
  selection,
  change,
  busy,
  bk,
}) {
  const board = catalog.boards.find(
    (candidate) => candidate.slug === selection.slug,
  );
  function changeSegment(id, patch) {
    change({
      segments: selection.segments.map((segment) =>
        segment.id === id ? { ...segment, ...patch } : segment,
      ),
    });
  }

  const release = board?.versions.find(
    ({ version }) => version === selection.version,
  );
  return (
    <>
      <h2 id="firmware-title">{t('选择固件')}</h2>
      <div className="choices row" role="group" aria-label={t('选择固件来源')}>
        <label>
          <input
            type="radio"
            className="sr-only"
            name="source"
            value="official"
            checked={origin === 'official'}
            disabled={busy || !catalog.boards.length}
            onChange={() => choose('official')}
          />{' '}
          {t('小钛固件')}
        </label>
        <label>
          <input
            type="radio"
            className="sr-only"
            name="source"
            value="local"
            checked={origin === 'local'}
            disabled={busy || !supported}
            onChange={() => choose('local')}
          />{' '}
          {t('本地 BIN')}
        </label>
      </div>
      <small id="catalog-status" role="status">
        {t(catalog.message)}
      </small>
      <div id="official" className="options" hidden={origin !== 'official'}>
        {boardPicker}
        <label className="field">
          {t('固件版本')}
          <select
            id="version"
            value={selection.version}
            disabled={busy || !board?.versions.length}
            onChange={(event) => change({ version: event.target.value })}
          >
            {!board?.versions.length && <option value="">{t('暂无正式版本')}</option>}
            {board?.versions.map(({ version, recommended }) => (
              <option key={version} value={version}>
                {releaseLabel(version)}
                {recommended ? t('（推荐）') : ''}
              </option>
            ))}
          </select>
          <small>
            {release?.embedded_version
              ? t('固件内置版本：@0', release.embedded_version)
              : t('选择要写入的已发布版本。')}
          </small>
        </label>
        {board && (
          <p className="callout span" id="manifest">
            {supported ? <>{board.chip} {t('· 完整镜像 · 起始地址 0x0')}</> : release?.source_filename ?? release?.bin_url.split('/').pop()}
          </p>
        )}
      </div>
      <div hidden={origin !== 'local'}>
        <label className="field" hidden={!bk && selection.segmented}>
          {t('完整镜像 · 起始地址')} <code>0x0</code>
          <FirmwareFileInput
            file={selection.merged}
            id="merged-bin"
            accept=".bin"
            disabled={busy}
            onFileChange={file => change({ merged: file })}
          />
          <small>
            {bk
              ? t('选择适配开发板的 BK7258 原始 all-app.bin。')
              : t('选择适配开发板的完整 BIN。')}
          </small>
        </label>
        <details className="settings-group" id="segments" hidden={bk}>
          <summary>{t('分段烧录')}</summary>
          <Check
            checked={selection.segmented}
            disabled={busy}
            onChange={(event) => change({ segmented: event.target.checked })}
            help={t('对照固件说明填写每个 BIN 的起始地址。')}
          >
            {t('使用分段固件')}
          </Check>
          <div hidden={!selection.segmented}>
            {selection.segments.map(({ id, offset }) => (
              <div className="firmware-row" key={id}>
                <label className="field">
                  {t('固件文件')}
                  <input
                    type="file"
                    accept=".bin"
                    disabled={busy}
                    onChange={(event) =>
                      changeSegment(id, { file: event.target.files[0] })
                    }
                  />
                  <small>{t('要写入的二进制镜像。')}</small>
                </label>
                <label className="field">
                  {t('起始地址')}
                  <input
                    type="text"
                    value={offset}
                    placeholder="0x10000"
                    disabled={busy}
                    onChange={(event) =>
                      changeSegment(id, { offset: event.target.value })
                    }
                  />
                  <small>{t('该 BIN 在 Flash 的偏移。')}</small>
                </label>
                <button
                  className="btn remove"
                  type="button"
                  disabled={busy}
                  onClick={() =>
                    change({
                      segments: selection.segments.filter(
                        (entry) => entry.id !== id,
                      ),
                    })
                  }
                >
                  {t('移除')}
                </button>
              </div>
            ))}
            <button
              className="btn actions"
              type="button"
              disabled={busy}
              onClick={() =>
                change({ segments: [...selection.segments, newSegment()] })
              }
            >
              {t('添加 BIN')}
            </button>
          </div>
        </details>
      </div>
    </>
  );
}

const logLevels = {
  I: 'info', INFO: 'info', OK: 'ok', SUCCESS: 'ok',
  W: 'warn', WARN: 'warn', WARNING: 'warn',
  E: 'error', ERR: 'error', ERROR: 'error',
};

const SerialLog = memo(function SerialLog({ text, matchStart, matchLength }) {
  // Match level prefixes after an optional timestamp, including ESP-IDF's I (123) form.
  const prefix = /^(?:\[\d{2}:\d{2}:\d{2}\.\d{3}\] )?(?:\x1b\[[0-9;]*m)*(?:\[?\d{2}:\d{2}:\d{2}(?:[.,]\d+)?\]?[ \t]+)?\[?(INFO|OK|SUCCESS|WARN(?:ING)?|ERR(?:OR)?|[IWE](?= \(\d+\)))\b/gm;
  const parts = [];
  function section(start, end) {
    const from = Math.max(start, matchStart);
    const to = Math.min(end, matchStart + matchLength);
    if (matchStart < 0 || from >= to) return text.slice(start, end);
    return <Fragment key={'match' + start}>{text.slice(start, from)}<mark>{text.slice(from, to)}</mark>{text.slice(to, end)}</Fragment>;
  }
  let offset = 0;
  for (const match of text.matchAll(prefix)) {
    const end = match.index + match[0].length;
    parts.push(section(offset, end - match[1].length));
    parts.push(<span className={`log-${logLevels[match[1]]}`} key={end}>{section(end - match[1].length, end)}</span>);
    offset = end;
  }
  return <>{parts}{section(offset, text.length)}</>;
});

function CommandForm({ workbench, platform }) {
  const disabled = !workbench.canSend || workbench.busy || workbench.sending || workbench.testingAt;
  const browsing = useRef(null);
  const [format, setFormat] = useState('text');
  const [drafts, setDrafts] = useState({ text: '', hex: '' });
  const command = drafts[format];
  const [ending, setEnding] = useState('\r\n');

  function recallCommand(event) {
    const history = workbench.commandHistory;
    if (event.nativeEvent.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey ||
        !history.length || !['ArrowUp', 'ArrowDown'].includes(event.key)) return;
    let cursor = browsing.current;
    if (cursor?.history !== history) {
      if (event.key === 'ArrowDown') return;
      cursor = { history, index: history.length, drafts, format, ending };
      browsing.current = cursor;
    }
    event.preventDefault();
    cursor.index = Math.max(0, Math.min(history.length, cursor.index + (event.key === 'ArrowUp' ? -1 : 1)));
    const entry = history[cursor.index];
    if (entry) {
      setFormat(entry.format);
      setEnding(entry.ending);
      setDrafts({ ...cursor.drafts, [entry.format]: entry.command });
    } else {
      setDrafts(cursor.drafts);
      setFormat(cursor.format);
      setEnding(cursor.ending);
      browsing.current = null;
    }
  }

  return (
    <form aria-label={t('串口发送')} className="command-row" onSubmit={(event) => {
      event.preventDefault();
      workbench.sendCommand(command, format, ending);
    }}>
      <select aria-label={t('发送格式')} value={format} onChange={(event) => { browsing.current = null; setFormat(event.target.value); }}>
        <option value="text">{t('文本')}</option>
        <option value="hex">HEX</option>
      </select>
      <input
        type="text"
        aria-label={t('串口指令')}
        placeholder={format === 'hex' ? t('例如 AA 01 FF') : t('输入串口指令')}
        autoComplete="off"
        spellCheck={false}
        value={command}
        title={t('↑ / ↓ 调出本次连接成功发送的指令')}
        onKeyDown={recallCommand}
        onChange={(event) => { browsing.current = null; setDrafts({ ...drafts, [format]: event.target.value }); }}
      />
      {format === 'text' && <select aria-label={t('指令行尾')} title={t('文本行尾')} value={ending} onChange={(event) => { browsing.current = null; setEnding(event.target.value); }}>
        <option value={'\r\n'}>CR+LF</option>
        <option value={'\n'}>LF</option>
        <option value={'\r'}>CR</option>
        <option value="">{t('无行尾')}</option>
      </select>}
      <button className="btn primary" type="submit" disabled={disabled || !command}>
        {t('发送指令')}
      </button>
      {platform === 'esp32' && workbench.monitoring && (
        <button className="btn" type="button" onClick={workbench.testAt} disabled={disabled}
          title={t('发送 AT 加回车，等待设备回复')}>{t('测试 AT')}</button>
      )}
    </form>
  );
}

export function LogConsole({ workbench, rate, setRate, platform }) {
  const {
    tab,
    busy,
    monitoring,
    monitorReceived,
    monitorMessage,
    preview,
    flashLog,
    progress,
    complete,
    serialAvailable,
  } = workbench;
  const flashTab = tab === 'flash';
  const [paused, setPaused] = useState(false);
  const [finding, setFinding] = useState(false);
  const [query, setQuery] = useState('');
  const [matchAnchor, setMatchAnchor] = useState(0);
  const findField = useRef(null);
  const findButton = useRef(null);
  const [showTime, setShowTime] = useState(false);
  const bootLog = useMemo(() => showTime ? timestampedPreview(preview) : preview.text, [preview, showTime]);
  const matches = useMemo(() => {
    if (!finding || !query) return [];
    const literal = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return Array.from(bootLog.matchAll(new RegExp(literal, 'gi')), match => match.index);
  }, [finding, query, bootLog]);
  const displayedOffset = previewOffset(preview, showTime);
  const nextMatch = matches.findIndex(position => displayedOffset + position >= matchAnchor);
  const selected = nextMatch < 0 ? matches.length - 1 : nextMatch;
  const matchStart = matches[selected] ?? -1;
  const [flashCopyStatus, setFlashCopyStatus] = useState('');
  const deviceOutput = useRef(null);
  const flashOutput = useRef(null);
  const deviceTab = useRef(null);
  const processTab = useRef(null);
  useLayoutEffect(() => {
    if (!flashTab && !paused && !finding)
      deviceOutput.current.scrollTop = deviceOutput.current.scrollHeight;
  }, [bootLog, flashTab, paused, finding]);
  useLayoutEffect(() => {
    if (flashTab)
      flashOutput.current.scrollTop = flashOutput.current.scrollHeight;
  }, [flashLog, flashTab]);

  useLayoutEffect(() => {
    if (finding && !flashTab) findField.current?.focus();
  }, [finding, flashTab]);
  useLayoutEffect(() => {
    if (flashTab || matchStart < 0) return;
    const box = deviceOutput.current;
    const mark = box.querySelector('mark');
    if (!mark) return;
    const bounds = box.getBoundingClientRect();
    const target = mark.getBoundingClientRect();
    if (target.top < bounds.top || target.bottom > bounds.bottom)
      box.scrollTop += target.top - bounds.top - box.clientHeight / 2;
  }, [matchStart, query, flashTab, preview.offset, showTime]);

  function closeFind() {
    setFinding(false);
    findButton.current?.focus();
  }

  function stepMatch(step) {
    if (matches.length) {
      const next = (selected + step + matches.length) % matches.length;
      setMatchAnchor(displayedOffset + matches[next]);
    }
  }

  function changeWithKeyboard(event) {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const next =
      event.key === 'Home'
        ? 'log'
        : event.key === 'End'
          ? 'flash'
          : flashTab
            ? 'log'
            : 'flash';
    workbench.setTab(next);
    (next === 'log' ? deviceTab : processTab).current.focus();
  }

  async function copyLog(text) {
    const report = flashTab ? setFlashCopyStatus : workbench.monitorStatus;
    try {
      await navigator.clipboard.writeText(text);
      report('已复制日志。');
    } catch {
      report('复制失败。可选中日志后手动复制。');
    }
  }

  function downloadLog() {
    const url = URL.createObjectURL(
      new Blob([bootLog], { type: 'text/plain;charset=utf-8' }),
    );
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = 'xiaotai-serial.log';
    anchor.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  const taskStatus =
    { writing: t('烧录中'), success: t('校验通过'), failed: t('烧录失败') }[
      progress?.outcome
    ] || t('等待烧录');
  return (
    <section className="console" aria-label={t('日志')}>
      <div className="console-head row spread">
        <div
          className="tabs"
          role="tablist"
          aria-label={t('日志类型')}
          onKeyDown={changeWithKeyboard}
        >
          <button
            ref={deviceTab}
            id="log-tab"
            role="tab"
            aria-selected={!flashTab}
            aria-controls="device-log"
            type="button"
            tabIndex={flashTab ? -1 : 0}
            onClick={() => workbench.setTab('log')}
          >
            {t('串口日志')}
          </button>
          <button
            ref={processTab}
            id="flash-tab"
            role="tab"
            aria-selected={flashTab}
            aria-controls="flash-log"
            type="button"
            tabIndex={flashTab ? 0 : -1}
            onClick={() => workbench.setTab('flash')}
          >
            {t('烧录过程')}
          </button>
        </div>
        <span className="console-status" data-outcome={flashTab ? progress?.outcome : undefined} role="status">
          {flashTab ? taskStatus : monitoring ? (monitorReceived ? t('已收到日志') : t('等待输出')) : t('未连接')}
        </span>
      </div>
      <div
        className="console-pane"
        id="device-log"
        role="tabpanel"
        aria-labelledby="log-tab"
        hidden={flashTab}
        onKeyDown={(event) => {
          if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'f') {
            event.preventDefault();
            setFinding(true);
            findField.current?.select();
          } else if (finding && event.key === 'Escape' && !event.nativeEvent.isComposing) {
            event.preventDefault();
            closeFind();
          }
        }}
      >
        <div className="row spread log-controls">
          <div className="row">
            <button
              className="btn primary"
              type="button"
              disabled={platform === undefined || !serialAvailable || busy}
              onClick={() => workbench.toggleMonitor(rate, platform)}
            >
              {monitoring ? t('断开日志串口') : t('连接日志串口')}
            </button>
            <label className="row">
              {t('日志波特率')}
              <select
                value={rate}
                onChange={(event) => setRate(event.target.value)}
                disabled={monitoring || busy}
                aria-describedby="log-rate-help"
              >
                {logRates.map((baud) => (
                  <option key={baud}>{baud}</option>
                ))}
              </select>
            </label>
          </div>
          <div className="row log-view-controls">
            <Check checked={showTime} onChange={(event) => { setMatchAnchor(0); setShowTime(event.target.checked); }}>
              {t('时间戳')}
            </Check>
            <Check checked={!paused && !finding} disabled={finding} onChange={(event) => setPaused(!event.target.checked)}>
              {t('自动滚动')}
            </Check>
            <button type="button" className="btn find-toggle" ref={findButton} aria-label={t('查找日志')}
              title={t('查找日志 (Ctrl / ⌘ + F)')} aria-expanded={finding}
              onClick={() => finding ? closeFind() : setFinding(true)}>
              <svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                <circle cx="8" cy="8" r="5.5" /><path d="m12 12 5 5" />
              </svg>
            </button>
          </div>
          <small className="sr-only" id="log-rate-help">
            {t('UART 读取速率需与固件控制台配置一致。原生 USB 日志请按板卡说明连接。')}
          </small>
        </div>
        {finding && (
          <div className="row log-find" role="search" aria-label={t('查找串口日志')}>
            <input ref={findField} aria-label={t('查找内容')} placeholder={t('查找日志')} value={query}
              onChange={(event) => { setQuery(event.target.value); setMatchAnchor(0); }}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  stepMatch(event.shiftKey ? -1 : 1);
                }
              }} />
            <small role="status">{query && (matches.length ? (selected + 1) + ' / ' + matches.length : t('无匹配'))}</small>
            <button className="btn" type="button" aria-label={t('上一处')} title={t('上一处')} disabled={!matches.length} onClick={() => stepMatch(-1)}>↑</button>
            <button className="btn" type="button" aria-label={t('下一处')} title={t('下一处')} disabled={!matches.length} onClick={() => stepMatch(1)}>↓</button>
            <button className="btn" type="button" aria-label={t('关闭查找')} title={t('关闭查找')} onClick={closeFind}>×</button>
          </div>
        )}
        <pre
          ref={deviceOutput}
          id="monitor-output"
          aria-label={t('设备日志输出')}
          tabIndex={0}
        >
          {bootLog ? <SerialLog text={bootLog} matchStart={matchStart} matchLength={query.length} /> : (monitoring ? t('等待设备日志…') : t('连接后显示设备日志。'))}
        </pre>
        <div className="console-bottom">
          <CommandForm workbench={workbench} platform={platform} />
          <div className="row log-actions">
            <button
              className="btn"
              type="button"
              disabled={!bootLog}
              onClick={() => copyLog(bootLog)}
            >
              {t('复制日志')}
            </button>
            <button
              className="btn"
              type="button"
              disabled={!bootLog}
              onClick={downloadLog}
            >
              {t('下载日志')}
            </button>
            {typeof window.showDirectoryPicker === 'function' && (
              <button
                className="btn"
                type="button"
                disabled={!monitoring || busy}
                onClick={workbench.toggleRecording}
              >
                {workbench.recording ? t('停止记录') : t('记录到文件夹')}
              </button>
            )}
            <button
              className="btn"
              type="button"
              disabled={!bootLog}
              onClick={() => { setMatchAnchor(0); workbench.clearLog(); }}
            >
              {t('清空日志')}
            </button>
          </div>
        </div>
        {complete && (
          <p id="monitor-setup" className="callout">
            {t('完整镜像已写入。')}{platform === 'lierda' ? t('设备通过蜂窝网络上线后，请到') : t('请重新配置设备 Wi‑Fi，再到')}
            <a href="https://xiaotai.chat/devices">{t('设备管理')}</a>{platform === 'lierda' ? t('检查绑定状态。') : t('绑定。')}
          </p>
        )}
      </div>
      <div
        className="console-pane"
        id="flash-log"
        role="tabpanel"
        aria-labelledby="flash-tab"
        hidden={!flashTab}
      >
        <pre
          ref={flashOutput}
          id="flash-output"
          aria-label={t('烧录过程输出')}
          tabIndex={0}
        >
          {flashLog || t('等待开始烧录。')}
        </pre>
        <div className="row log-actions">
          <button
            className="btn"
            type="button"
            disabled={!flashLog}
            onClick={() => copyLog(flashLog)}
          >
            {t('复制烧录日志')}
          </button>
        </div>
      </div>
      <small className="console-notice" role="status" title={flashTab ? t(flashCopyStatus) : monitorMessage}>
        {flashTab ? t(flashCopyStatus) : monitorMessage}
      </small>
    </section>
  );
}

function FlashSummary({ firmware, chip }) {
  const official = firmware.kind === 'official';
  const segmented = firmware.kind === 'segments';
  const address = official ? 0 : firmware.entries[0].address;

  return (
    <dl className="flash-summary">
      <div>
        <dt>{t('目标芯片')}</dt>
        <dd>{chip ?? t('设备已断开')}</dd>
      </div>
      {official && (
        <>
          <div>
            <dt>{t('开发板')}</dt>
            <dd>{t(firmware.boardModel)}</dd>
          </div>
          <div>
            <dt>{t('固件版本')}</dt>
            <dd>
              {releaseLabel(firmware.release.version)}
              {firmware.release.embedded_version && (
                <small>{t('固件内置版本：')}{firmware.release.embedded_version}</small>
              )}
            </dd>
          </div>
        </>
      )}
      <div>
        <dt>{t('烧录方式')}</dt>
        <dd>{segmented ? t('分段烧录') : t('完整镜像')}</dd>
      </div>
      {segmented ? (
        <div>
          <dt>{t('文件及地址')}</dt>
          <dd>
            <ul className="flash-summary-files">
              {firmware.entries.map(({ name, address }) => (
                <li key={address}>
                  <span>{name}</span>
                  <code>0x{address.toString(16)}</code>
                </li>
              ))}
            </ul>
            <small>{t('各地址是相对 Flash 起始位置的字节偏移。')}</small>
          </dd>
        </div>
      ) : (
        <>
          {!official && (
            <div>
              <dt>{t('BIN 文件')}</dt>
              <dd>{firmware.entries[0].name}</dd>
            </div>
          )}
          <div>
            <dt>{t('烧录起始地址')}</dt>
            <dd>
              <code>0x{address.toString(16)}</code>
              <small>{t('从 Flash 起始位置写入，偏移 0 字节。')}</small>
            </dd>
          </div>
        </>
      )}
    </dl>
  );
}

function HelpDialog({ dialogRef, onClose, onSync, syncMessage, syncing }) {
  return (
    <dialog
      id="troubleshooting"
      ref={dialogRef}
      aria-labelledby="help-title"
      onClose={onClose}
    >
      <div className="row spread">
        <h2 id="help-title">{t('常见问题')}</h2>
        <form method="dialog">
          <button className="btn" type="submit">
            {t('关闭')}
          </button>
        </form>
      </div>
      <p className="actions">
        {t('用桌面 Chrome 或 Edge 在 HTTPS 页面打开工作台，并使用支持数据传输的 USB 线。')}
      </p>
      <p>
        <button className="sync-link" type="button" onClick={onSync} disabled={syncing}>
          {t('不是最新固件？')}
        </button>
      </p>
      <p role="status" aria-live="polite">{syncMessage && t(syncMessage)}</p>
      <details className="settings-group">
        <summary>{t('找不到串口')}</summary>
        <p>{t('列表中已有开发板串口时，直接选择即可。若串口被占用，请关闭其他串口工具。')}</p>
        <dl className="driver-help">
          <dt>Windows</dt>
          <dd>
            {t('在设备管理器中查看 COM 口。若提示缺少驱动，CH340 / CH341 可用')}
            <a href="https://www.wch-ic.com/downloads/ch341ser_exe.html" target="_blank" rel="noreferrer">{t('沁恒驱动')}</a>{t('。')}
          </dd>
          <dt>macOS</dt>
          <dd>
            {t('若系统询问是否允许配件连接，请点「允许」。若仍找不到 CH340 / CH341 串口，可尝试')}
            <a href="https://www.wch-ic.com/downloads/CH341SER_MAC_ZIP.html" target="_blank" rel="noreferrer">{t('沁恒驱动')}</a>{t('。')}
          </dd>
        </dl>
      </details>
      <details className="settings-group">
        <summary>{t('无法进入下载模式')}</summary>
        <p>
          {t('ESP32 按板卡指南操作 BOOT / RESET 键，再使用高级设置里的「手动进入下载模式」。写入不稳定时可把烧录波特率降到 115200。')}
        </p>
        <p className="actions">
          {t('BK7258：选择连接开发板的 USB 串口。例如，立创实战派 BK7258 在 Windows 上可能显示为 USB Serial (COM19)，COM 号因电脑而异。若有多个串口，可拔插开发板，查看哪个串口随之消失和出现。看到「等待下载握手」时，在 15 秒内按一下板上的 RESET 键。若已显示「下载串口已就绪」，可直接开始烧录。')}
        </p>
      </details>
      <details className="settings-group">
        <summary>{t('看不到设备日志')}</summary>
        <p>
          {t('确认固件的日志输出接口和波特率。若重启后设备的串口变化，请重新选择日志串口。 BK7258 的 UART0 日志默认使用 115200 波特率。')}
        </p>
      </details>
      <details className="settings-group">
        <summary>{t('乐鑫参数文档')}</summary>
        <p>
          <a href="https://docs.espressif.com/projects/esptool/en/latest/esp32/esptool/basic-commands.html">
            {t('烧录参数')}
          </a>{' '}
          ·{' '}
          <a href="https://docs.espressif.com/projects/esptool/en/latest/esp32/esptool/flash-modes.html">
            {t('Flash 配置')}
          </a>{' '}
          ·{' '}
          <a href="https://docs.espressif.com/projects/esptool/en/latest/esp32/esptool/advanced-options.html">
            {t('复位配置')}
          </a>{' '}
          ·{' '}
          <a href="https://docs.espressif.com/projects/esp-idf/en/stable/esp32/api-reference/kconfig-reference.html#config-esp-console-uart-baudrate">
            {t('UART 日志设置')}
          </a>
        </p>
      </details>
    </dialog>
  );
}

export function App() {
  const [language, updateLanguage] = useState(getLanguage);
  useLayoutEffect(() => {
    document.documentElement.lang = language;
    document.title = t('小钛') + ' · ' + t('固件烧录与串口日志工作台');
  }, [language]);

  const workbench = useWorkbench();
  const [catalog, setCatalog] = useState({
    boards: [],
    loading: true,
    message: '正在读取固件目录…',
  });
  const [requestedLierdaBoard] = useState(() =>
    lierdaBoardForLink(new URL(location.href).searchParams.get('board')),
  );
  const [originChoice, setOrigin] = useState(requestedLierdaBoard ? null : 'local');
  const [chosenGroup, setGroup] = useState(requestedLierdaBoard ? 'lierda' : 'esp32');
  const [lierdaChoice, setLierdaChoice] = useState({ versions: {}, origin: 'official', file: null });
  const [selection, setSelection] = useState(() => ({
    slug: requestedLierdaBoard?.slug ?? '',
    version: '',
    merged: null,
    segmented: false,
    segments: [newSegment()],
  }));
  const hasCatalog = Boolean(catalog.platforms?.size);
  const groups = hasCatalog ? catalog.platforms : localPlatforms;
  const group = groups.has(chosenGroup) ? chosenGroup : groups.keys().next().value;
  const onlineBoards = catalog.boards.filter(board => board.platform === group);
  const platformBoards = hasCatalog ? onlineBoards
    : group === 'lierda' ? offlineLierdaBoards : [];
  const board = platformBoards.find(candidate => candidate.slug === selection.slug) ?? platformBoards[0];
  const protocol = board ? flashProtocol(board) : hasCatalog ? null : group;
  const lierda = protocol === 'lierda';
  const lierdaBoard = lierdaBoardForLink(board?.slug);
  const lierdaReleases = catalog.loading ? undefined : catalog.unavailable ? null : board?.versions;
  const lierdaRelease = lierdaReleases?.find(({ version }) => version === lierdaChoice.versions[lierdaBoard?.model])
    ?? lierdaReleases?.find(({ recommended }) => recommended)
    ?? lierdaReleases?.[0];
  const [settings, setSettings] = useState({
    ...defaultSettings,
    'lierda-write-rate': String(USB_BAUD),
    'lierda-custom-baud': '',
    compress: true,
    eraseAll: false,
    autoLog: true,
  });
  const lierdaBaudrate = parseLierdaBaudrate(settings['lierda-write-rate'] === 'custom'
    ? settings['lierda-custom-baud'] : settings['lierda-write-rate']);
  const invalidLierdaBaudrate = lierda && lierdaBaudrate === null;
  const [rate, setRate] = useState(logRates[0]);
  const [pending, setPending] = useState(null);
  const [syncing, setSyncing] = useState(false);
  const [syncMessage, setSyncMessage] = useState('');

  async function syncFirmware() {
    if (syncing) return;
    setSyncing(true);
    setSyncMessage('正在后台同步和校验固件，可能需要几分钟。你可以关闭帮助窗口。');
    const configURL = new URL('boards-source.json', document.baseURI);
    const endpoint = new URL('api/firmware-sync', document.baseURI);
    async function request(options) {
      const response = await fetch(endpoint, { cache: 'no-store', signal: AbortSignal.timeout(15000), ...options });
      if (!response.ok) throw new Error('Sync HTTP ' + response.status);
      return response.json();
    }
    try {
      const configResponse = await fetch(configURL, { cache: 'no-store', signal: AbortSignal.timeout(15000) });
      const config = await configResponse.json();
      if (new URL(config.boards_url, configURL).href !== new URL('board-catalog/boards.json', document.baseURI).href) {
        setSyncMessage('当前使用自定义固件目录，请联系目录维护者更新。');
        return;
      }
      let job = await request({ method: 'POST', headers: { 'X-Firmware-Sync': '1' } });
      const id = job.id;
      while (job.state === 'running' && job.id === id) {
        await new Promise(resolve => setTimeout(resolve, 2000));
        job = await request();
      }
      if (!id || job.id !== id || job.state !== 'done') throw new Error('Firmware sync failed');
      const updated = await loadBoardCatalog(configURL);
      setCatalog({ ...updated, message: '' });
      setSyncMessage('同步完成，固件列表已更新。');
    } catch (error) {
      console.error('Firmware sync:', error);
      setSyncMessage('未能确认同步结果，请稍后重试。');
    } finally {
      setSyncing(false);
    }
  }

  const [helpOpen, setHelpOpen] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const [fullscreenError, setFullscreenError] = useState('');
  const userSelected = useRef(false);
  const confirmDialog = useRef(null);
  const helpDialog = useRef(null);
  const {
    busy,
    device,
    deviceMessage,
    deviceError,
    canReconnect,
    needsLierdaDownloadPort,
    lierdaConnecting,
    flashBackup,
    progress,
    complete,
    serialAvailable,
  } = workbench;
  const detectedLierdaBoard = lierdaBoards.find((board) => matchesLierdaDevice(board, device));
  const localPackage = lierdaChoice.origin === 'local';
  const targetBoard = localPackage ? detectedLierdaBoard : lierdaBoard;
  const lierdaSelection = { ...lierdaChoice, model: targetBoard?.model };
  const recoverySha = device?.lierdaRecoveryPackageSha;
  const lierdaPreflight = useLierdaPreflight(lierdaSelection,
    lierda && Boolean(targetBoard) && targetBoard === detectedLierdaBoard,
    lierdaRelease, recoverySha, device?.lierdaMac);
  const pendingLierdaMismatch = pending?.kind === 'lierda' &&
    (pending.targetDevice !== device || !matchesLierdaDevice(pending, device) ||
      (pending.writePlan.requiresBoardConfirmation && !pending.boardConfirmed) ||
      (recoverySha && pending.input.sha256 !== recoverySha));

  useEffect(() => {
    const abort = new AbortController();
    const requested = requestedLierdaBoard?.slug ?? new URL(location.href).searchParams.get('board');
    const configURL = new URL('boards-source.json', document.baseURI);
    loadBoardCatalog(configURL, abort.signal)
      .then(({ boards, platforms }) => {
        if (abort.signal.aborted) return;
        const requestedBoard = boards.find((board) => board.slug === requested) ??
          boards.find((board) => boardLinkSlug(board.slug) === boardLinkSlug(requested));
        const board = requestedBoard ?? boards.find(entry => entry.platform === platforms.keys().next().value);
        setCatalog({
          boards, platforms,
          message:
            requested && !requestedBoard
              ? '这块开发板暂无已发布的在线固件，可导入本地 BIN。'
              : board
                ? ''
                : '暂无已发布的小钛固件，可导入本地 BIN。',
        });
        if (!board && platforms.size && !userSelected.current) {
          setGroup(platforms.keys().next().value);
          setOrigin('official');
        }
        if (board && !userSelected.current) {
          setGroup(board.platform);
          setSelection((old) => ({
            ...old,
            slug: board.slug,
            version: recommendedVersion(board),
          }));
          if (!requested || requestedBoard) setOrigin('official');
        }
      })
      .catch((error) => {
        if (abort.signal.aborted) return;
        console.error('Firmware catalog:', error);
        // Preserve the explicit platform choice when leaving the Air workbench offline.
        if (requested === 'lckfb-bk7258' && new URL(location.href).searchParams.get('from') === 'openluat-air780ehv') {
          setGroup('bk7258');
        }
        setCatalog({
          boards: [],
          unavailable: true,
          message: '在线固件目录暂不可用，可导入本地 BIN。',
        });
      });
    return () => abort.abort();
  }, [requestedLierdaBoard]);

  useEffect(() => {
    if (!detectedLierdaBoard) return;
    const detected = catalog.boards.find(entry => entry.slug === detectedLierdaBoard.slug);
    if (catalog.boards.length && !detected) return;
    if (detected) setGroup(detected.platform);
    setSelection(current => ({ ...current, slug: detectedLierdaBoard.slug }));
  }, [detectedLierdaBoard, catalog.boards]);

  useEffect(() => {
    const changed = () => setFullscreen(Boolean(document.fullscreenElement));
    document.addEventListener('fullscreenchange', changed);
    if (location.hash === '#troubleshooting') {
      helpDialog.current.showModal();
      setHelpOpen(true);
    }
    return () => document.removeEventListener('fullscreenchange', changed);
  }, []);

  useEffect(() => {
    if (pending && !confirmDialog.current.open) {
      confirmDialog.current.returnValue = 'cancel';
      confirmDialog.current.showModal();
    }
  }, [pending]);

  function changeSelection(patch) {
    userSelected.current = true;
    setSelection((old) => ({ ...old, ...patch }));
  }

  function changeBoard(next) {
    if (flashProtocol(next) !== protocol) {
      workbench.resetForPlatform();
      setLierdaChoice(current => ({ ...current, file: null }));
    }
    changeSelection({ slug: next.slug, version: recommendedVersion(next), merged: null,
      segmented: false, segments: [newSegment()] });
  }

  function changeSetting(key, value) {
    setSettings((old) => ({ ...old, [key]: value }));
  }

  const bk = protocol === 'bk7258';
  const origin = !protocol ? 'official' : originChoice ?? (hasCatalog ? 'official' : 'local');
  const selected = {
    ...selection,
    slug: board?.slug ?? '',
    version: board?.versions.some(
      ({ version }) => version === selection.version,
    )
      ? selection.version
      : recommendedVersion(board),
  };

  function changePlatform(value) {
    if (value === '__openluat__') {
      location.assign('?board=openluat-air780ehv');
      return;
    }
    userSelected.current = true;
    setGroup(value);
    changeSelection({ slug: '', version: '', merged: null, segmented: false, segments: [newSegment()] });
    setLierdaChoice(current => ({ ...current, file: null }));
    workbench.resetForPlatform();
    workbench.setTab('log');
  }

  let ready;
  let readinessMessage;
  if (!protocol) readinessMessage = t('此板型可浏览版本，暂不支持网页烧录。');
  else if (!serialAvailable)
    readinessMessage = t('请在桌面 Chrome 或 Edge 中打开 HTTPS 烧录页。');
  else if (lierda) {
    if (device?.lierdaCompatibilityIssue) {
      readinessMessage = t(device.lierdaCompatibilityIssue);
    } else if (device && (!detectedLierdaBoard || detectedLierdaBoard !== targetBoard)) {
      readinessMessage = detectedLierdaBoard && detectedLierdaBoard !== targetBoard
        ? t('已连接 @0，请选择对应板型。', t(detectedLierdaBoard.name))
        : t('设备芯片或 Flash 容量与所选板型不匹配。');
    } else if (lierdaPreflight.status === 'checking') {
      readinessMessage = t('正在校验固件…');
    } else if (lierdaPreflight.status === 'invalid') {
      readinessMessage = t(lierdaPreflight.error);
    } else if (!device) {
      readinessMessage = localPackage && lierdaSelection.file
        ? t('已选择固件包。连接设备后将按识别到的板型校验。')
        : t('先连接设备，再选择固件。');
    } else {
      try {
        const firmware = prepareLierdaFirmware(
          { ...lierdaSelection, selectedRelease: lierdaRelease },
          device.capacity,
        );
        const writePlan = getLierdaFlashPlan(device.lierdaProfile, lierdaPreflight.profile, {
          legacyFullReinstall: device.lierdaLegacyFullReinstall, mac: device.lierdaMac,
        });
        ready = { ...firmware, boardModel: localPackage ? targetBoard.name : board.model, targetDevice: device,
          targetProfile: lierdaPreflight.profile, writePlan, input: lierdaPreflight.input };
        readinessMessage = writePlan.requiresBoardConfirmation
          ? t('从 @0 切换到 @1 会清空用户数据，请先核对实物板型。', device.lierdaProfile.modempkg, ready.targetProfile.modempkg ?? 'F9D_D')
          : t('固件已就绪。');
      } catch (error) {
        readinessMessage = error.message;
      }
    }
  } else {
    try {
      const firmware = prepareFirmware(
        {
          ...selected,
          board,
          origin,
          segmented: !bk && selected.segmented,
          expectedChip: bk ? 'BK7258' : settings['expected-chip'],
        },
        device?.capacity,
      );
      if (!device) readinessMessage = t('连接开发板后即可开始烧录。');
      else if (firmware.chip !== 'auto' && firmware.chip !== device.chip) {
        readinessMessage = t('固件需要 @0，当前设备为 @1。', firmware.chip, device.chip);
      } else if (
        firmware.flashBytes &&
        firmware.flashBytes !== device.capacity
      ) {
        readinessMessage = t('固件需要 @0 MiB Flash，当前设备为 @1 MiB。', firmware.flashBytes / 1048576, device.capacity / 1048576);
      } else {
        ready = firmware;
        readinessMessage =
          firmware.kind === 'segments'
            ? t('固件和串口已就绪。')
            : t('完整镜像将从 0x0 写入。');
      }
    } catch (error) {
      readinessMessage = error.message;
    }
  }

  function beginWrite(event) {
    const confirm = event.currentTarget.returnValue === 'flash';
    const firmware = pending;
    setPending(null);
    if (!confirm || !firmware) return;
    if (firmware.kind === 'lierda') {
      if (pendingLierdaMismatch) return;
      workbench.write(firmware, { restart: settings['lierda-after-reset'] === 'reset' });
      return;
    }
    workbench.write(firmware, {
      restart: settings['after-reset'] === 'reset',
      autoLog: settings.autoLog,
      logRate: rate,
      flash: {
        baudrate: bk ? Number(settings['bk-write-rate']) : undefined,
        flashMode: settings['flash-mode'],
        flashFreq: settings['flash-freq'],
        flashSize: settings['flash-size'],
        eraseAll: !bk && settings.eraseAll,
        compress: settings.compress,
      },
    });
  }

  function connectDevice(reusePort = false, chooseOther = false, useMacUsb = false) {
    userSelected.current = true;
    if (!protocol || catalog.loading) return;
    if (lierda) {
      if (invalidLierdaBaudrate) return;
      workbench.connect({
        platform: protocol,
        baudrate: lierdaBaudrate,
        downloadOnly: settings['lierda-before-reset'] === 'manual',
        useMacUsb,
      }, reusePort, chooseOther);
      return;
    }
    workbench.connect(
      {
        platform: protocol,
        baudrate: Number(settings['write-rate']),
        before: settings[bk ? 'bk-before-reset' : 'before-reset'],
      },
      reusePort,
    );
  }

  async function toggleFullscreen() {
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      else
        await document.documentElement.requestFullscreen({
          navigationUI: 'hide',
        });
      setFullscreenError('');
    } catch {
      setFullscreenError('当前浏览器窗口无法切换全屏。');
    }
  }

  const boardPicker = (
    <label className={lierda ? 'field span' : 'field'}>
      {t('开发板型号')}
      <select id={lierda ? 'lierda-board' : 'board'} value={board?.slug ?? ''} disabled={busy}
        onChange={event => changeBoard(platformBoards.find(entry => entry.slug === event.target.value))}>
        {platformBoards.map(entry => (
          <option key={entry.slug} value={entry.slug}
            disabled={Boolean(device || workbench.monitoring) && flashProtocol(entry) !== protocol}>
            {entry.model}
          </option>
        ))}
      </select>
    </label>
  );
  const completed = progress?.outcome === 'success';
  const showResetHint = bk && !device && !busy && !completed;
  const manualLierda = lierda && settings['lierda-before-reset'] === 'manual';
  const selectLierdaDownload = lierda && needsLierdaDownloadPort;
  const macUsb = lierda && serialAvailable && !manualLierda && canUseLierdaMacUsb();
  return (
    <>
      <header className="app-header">
        <a className="brand" href="https://xiaotai.chat/" aria-label={t('小钛官网')}>
          <img
            className="brand-mark"
            src={brandMark}
            alt=""
            width="32"
            height="32"
          />
          <span className="brand-name">{t('小钛')}</span>
        </a>
        <div className="app-title">
          <h1>{t('固件烧录与串口日志工作台')}</h1>
          <p className="muted">
            {t('适用芯片：ESP32、S2、S3、C2、C3、C5、C6、H2、P4、BK7258、EC718PM、EC718HM')}
          </p>
        </div>
        <nav className="header-actions" aria-label={t('工作台工具')}>
          <label className="language-control">
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <circle cx="12" cy="12" r="9" /><ellipse cx="12" cy="12" rx="4" ry="9" /><path d="M3 12h18" />
            </svg>
            <select aria-label="语言 / Language" value={language} onChange={(event) => {
              setLanguage(event.target.value);
              updateLanguage(getLanguage());
            }}>
              <option lang="zh-CN" value="zh-CN">中文</option>
              <option lang="en" value="en">English</option>
            </select>
          </label>
          <button
            type="button"
            aria-label={t('常见问题')}
            title={t('常见问题')}
            aria-controls="troubleshooting"
            aria-haspopup="dialog"
            aria-expanded={helpOpen}
            onClick={() => {
              helpDialog.current.showModal();
              setHelpOpen(true);
            }}
          >
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <circle cx="12" cy="12" r="9" />
              <path d="M9.5 9a2.6 2.6 0 0 1 5 .9c0 2-2.5 2.2-2.5 4.1m0 2.6v.1" />
            </svg>
          </button>
          {document.fullscreenEnabled && (
            <button type="button" onClick={toggleFullscreen}
              aria-label={fullscreen ? t('退出全屏') : t('全屏')}
              title={fullscreen ? t('退出全屏') : t('全屏')}>
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <path d={fullscreen
                  ? 'M4 9h5V4m6 0v5h5m0 6h-5v5m-6 0v-5H4'
                  : 'M9 4H4v5m11-5h5v5m0 6v5h-5m-6 0H4v-5'} />
              </svg>
            </button>
          )}
        </nav>
      </header>
      <main className="app">
        {!serialAvailable && (
          <p className="callout" role="status">
            {t('当前环境无法访问串口，请使用桌面 Chrome 或 Edge 打开 HTTPS 烧录页。')}
          </p>
        )}
        <section className="device-bar row" aria-label={t('烧录设备连接')}>
          <h2>{t('烧录设备')}</h2>
          <label className="row">
            {t('芯片平台')}
            <select
              value={group}
              disabled={catalog.loading || busy || Boolean(device) || workbench.monitoring}
              onChange={(event) => changePlatform(event.target.value)}
            >
              {Array.from(groups, ([id, name]) => <option key={id} value={id}>{t(name)}</option>)}
              <option value="__openluat__">{language === 'en' ? 'OpenLuat' : '合宙'}（Air780EHV）</option>
            </select>
          </label>
          <p
            className={`device-status ${deviceError ? 'error' : device ? 'connected' : 'muted'}`}
            role="status"
          >
            {deviceMessage}
          </p>
          {device ? (
            <button
              className="btn"
              type="button"
              disabled={busy}
              onClick={workbench.disconnect}
            >
              {t('断开连接')}
            </button>
          ) : lierdaConnecting ? (
            <>
              {selectLierdaDownload && (
                <button className="btn primary" type="button" aria-describedby="lierda-port-hint"
                  onClick={workbench.chooseLierdaDownloadPort}>
                  {t('选择下载口')}
                </button>
              )}
              <button className="btn" type="button" onClick={workbench.cancelLierdaConnection}>
                {t('取消连接')}
              </button>
            </>
          ) : (
            <>
              <button
                className="btn primary"
                type="button"
                disabled={busy || catalog.loading || !protocol || !serialAvailable || invalidLierdaBaudrate}
                aria-describedby={showResetHint ? 'bk-reset-hint' : lierda && !busy ? 'lierda-port-hint' : undefined}
                onClick={() => connectDevice(!selectLierdaDownload && canReconnect)}
              >
                {selectLierdaDownload ? t('选择下载口') : canReconnect ? t('重新连接') : t('连接设备')}
              </button>
              {macUsb && !selectLierdaDownload && (
                <button className="btn" type="button" aria-describedby="lierda-port-hint"
                  disabled={busy || catalog.loading || invalidLierdaBaudrate}
                  onClick={() => connectDevice(false, false, true)}>
                  {t('USB 直连')}
                </button>
              )}
              {(canReconnect || (lierda && (deviceError || selectLierdaDownload))) && (
                <button
                  className="btn"
                  type="button"
                  disabled={busy || catalog.loading || !protocol || !serialAvailable || invalidLierdaBaudrate}
                  onClick={() => connectDevice(false, true)}
                >
                  {t('选择其他串口')}
                </button>
              )}
            </>
          )}
          {showResetHint && (
            <p id="bk-reset-hint" className="reset-hint">
              {t('选择开发板对应的 USB 串口（如 USB Serial (COM…)）。看到「等待下载握手」时按一下')} <kbd>RESET</kbd>{t('。已自动连接可跳过。')}
            </p>
          )}
          {lierda && !device && (!busy || selectLierdaDownload) && (
            <p id="lierda-port-hint" className="reset-hint">
              {invalidLierdaBaudrate
                ? t('请在高级设置中输入有效的自定义波特率。')
                : selectLierdaDownload
                  ? t('请在浏览器串口列表中选择 Lierda QDLoader Port。')
                  : manualLierda
                    ? t(lierdaManualEntryHelp)
                    : macUsb
                      ? t('Mac 上找不到 AT 串口时，点「USB 直连」选择运行中的利尔达设备。已进入下载模式时，点「连接设备」选择 QDLoader。')
                      : t('点击「连接设备」自动进入下载模式。若弹出串口窗口，运行中的设备请选择 Mobile AT Interface，已进入下载模式的请选择 QDLoader。')}
            </p>
          )}
        </section>
        <SplitWorkbench>
          <section id="firmware-panel" className="flash-panel" aria-labelledby="firmware-title">
            <div className="flash-settings">
              {lierda ? (
                <LierdaFirmwarePicker
                  key={`firmware-${group}`}
                  board={lierdaBoard}
                  boardPicker={boardPicker}
                  releases={lierdaReleases}
                  release={lierdaRelease}
                  selection={lierdaSelection}
                  setSelection={setLierdaChoice}
                  busy={busy}
                />
              ) : (
                <FirmwarePicker
                  key={`firmware-${group}`}
                  supported={Boolean(protocol)}
                  boardPicker={boardPicker}
                  catalog={{ ...catalog, boards: platformBoards }}
                  origin={origin}
                  choose={(value) => {
                    userSelected.current = true;
                    setOrigin(value);
                  }}
                  selection={selected}
                  change={changeSelection}
                  busy={busy}
                  bk={bk}
                />
              )}
              {protocol && <FlashOptions
                key={lierda ? 'lierda' : 'other'}
                settings={settings}
                change={changeSetting}
                disabled={busy}
                official={origin === 'official'}
                connected={Boolean(device)}
                bk={bk}
                lierda={lierda}
                invalidLierdaBaudrate={invalidLierdaBaudrate}
              />}
              {lierda && flashBackup && (
                <button className="btn actions" type="button" disabled={busy} onClick={workbench.downloadFlashBackup}>
                  {device?.lierdaMac && device.lierdaCompatibilityIssue
                    ? t('下载上次备份（设备未核对）') : t('下载烧录前备份')}
                </button>
              )}
              {completed && (
                <div className="actions">
                  {complete && (
                    <p className="callout">
                      {lierda
                        ? t('完整镜像已写入。请确认设备已通过蜂窝网络上线，并检查绑定状态。')
                        : t('完整镜像已写入。请重新配网和绑定设备。')}
                    </p>
                  )}
                  <div className="row actions">
                    <button
                      className="btn"
                      type="button"
                      disabled={busy}
                      onClick={() => workbench.showDeviceLog(rate, protocol)}
                    >
                      {t('查看设备日志')}
                    </button>
                    <a href="https://xiaotai.chat/devices">{t('前往设备管理')}</a>
                  </div>
                </div>
              )}
            </div>
            <section className="launch" aria-label={t('执行烧录')}>
              <div className="row spread">
                <p className="muted" id="start-hint" aria-live="polite">
                  {busy ? t('正在处理，请保持 USB 连接。') : readinessMessage}
                </p>
                <button
                  className="btn primary"
                  id="start"
                  type="button"
                  aria-describedby="start-hint"
                  disabled={busy || (!ready && !lierdaPreflight.retry)}
                  onClick={lierdaPreflight.retry ?? (() => setPending(ready))}
                >
                  {busy && progress?.outcome === 'writing'
                    ? t('烧录中…')
                    : lierdaPreflight.retry ? t('重试下载') : t('开始烧录')}
                </button>
              </div>
              {!lierda && (
                <div className="actions">
                  <Check
                    checked={settings.autoLog}
                    disabled={busy || settings['after-reset'] === 'stay'}
                    onChange={(event) =>
                      changeSetting('autoLog', event.target.checked)
                    }
                    help={t('重启后尝试用已授权的串口读取运行输出。')}
                  >
                    {t('烧录完成后打开串口日志')}
                  </Check>
                </div>
              )}
              {progress && (
                <div className="actions">
                  <div className="row spread">
                    <strong role="status" data-outcome={progress.outcome}>{t(progress.message)}</strong>
                    <span>{progress.percent}%</span>
                  </div>
                  <progress
                    max="100"
                    value={progress.percent}
                    aria-label={t('烧录进度')}
                  />
                </div>
              )}
            </section>
          </section>
          <LogConsole workbench={workbench} rate={rate} setRate={setRate} platform={catalog.loading ? undefined : protocol} />
        </SplitWorkbench>
      </main>
      <HelpDialog onSync={syncFirmware} syncing={syncing} syncMessage={syncMessage} dialogRef={helpDialog} onClose={() => setHelpOpen(false)} />
      <dialog
        ref={confirmDialog}
        aria-labelledby="confirm-title"
        onClose={beginWrite}
      >
        <h2 id="confirm-title">{t('确认烧录')}</h2>
        {pending?.kind === 'lierda' ? (
          <LierdaFlashSummary firmware={pending}
            onConfirmBoard={boardConfirmed => setPending({ ...pending, boardConfirmed })} />
        ) : (
          <>
            {pending && <FlashSummary firmware={pending} chip={device?.chip} />}
            <p className="muted actions">
              {!bk && settings.eraseAll
                ? t('将擦除整片 Flash。请确认现有设备数据可以清除。')
                : pending?.kind === 'segments'
                  ? t('将擦除镜像覆盖的 Flash 扇区。')
                  : t('烧录后请重新配网和绑定设备。')}
            </p>
          </>
        )}
        <form method="dialog" className="row dialog-actions actions">
          <button className="btn" value="cancel">
            {t('返回')}
          </button>
          <button
            className="btn primary"
            value="flash"
            disabled={!device || pendingLierdaMismatch}
          >
            {pending?.writePlan?.mode === 'reinstall' ? t('清除数据并重装') : t('确认写入')}
          </button>
        </form>
      </dialog>
      {fullscreenError && (
        <div className="toast" role="status">
          {t(fullscreenError)}
        </div>
      )}
    </>
  );
}
