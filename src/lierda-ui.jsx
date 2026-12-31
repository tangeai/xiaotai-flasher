import { FirmwareFileInput } from './FirmwareFileInput.jsx';
import { LocalizedError, localizedMessage, t } from './i18n.mjs';
import { useEffect, useState } from 'react';
import { resolveLierdaFirmware } from './lierda-firmware.mjs';
import { parseLierdaPackage } from './lierda-package.mjs';

export function matchesLierdaDevice({ model, chip, flashBytes }, device) {
  return device?.lierdaModel === model && device.chip === chip && device.capacity === flashBytes;
}

export function useLierdaPreflight(selection, enabled, selectedRelease, recoverySha, mac = false) {
  const { model, origin } = selection;
  const file = enabled && origin === 'local' ? selection.file : null;
  const release = enabled && origin === 'official' ? selectedRelease : null;
  const wrongRelease = Boolean(recoverySha && release && release.sha256.toLowerCase() !== recoverySha);
  const [result, setResult] = useState(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if ((!file && !release) || wrongRelease) return;
    const controller = new AbortController();
    (async () => {
      try {
        const input = await resolveLierdaFirmware({ kind: 'lierda', model, file, release, origin }, controller.signal);
        const plan = await parseLierdaPackage(input.bytes, { ...input, mac });
        if (!controller.signal.aborted) setResult({
          file, release, model, attempt, mac, status: 'ready', input: { ...input, sha256: plan.sha256 }, profile: plan.profile,
        });
      } catch (error) {
        if (controller.signal.aborted) return;
        const detail = error instanceof LocalizedError ? error : localizedMessage('无法校验固件。@0', error);
        setResult({ file, release, model, attempt, mac, status: 'invalid', error: detail });
      }
    })();
    return () => controller.abort();
  }, [file, release, model, origin, attempt, wrongRelease, mac]);

  if (!file && !release) return { status: 'idle' };
  const current = result && result.file === file && result.release === release
    && result.model === model && result.attempt === attempt && result.mac === mac;
  if (wrongRelease || (current && recoverySha && result.status === 'ready' && result.input.sha256 !== recoverySha)) {
    return { status: 'invalid', error: '请用上次中断的固件继续烧录。' };
  }
  if (!current) return { status: 'checking' };
  if (release && result.status === 'invalid') return { ...result, retry: () => setAttempt(value => value + 1) };
  return result;
}

export function LierdaFirmwarePicker({ board, boardPicker, releases, release, selection, setSelection, busy }) {
  return (
    <>
      <h2 id="firmware-title">{t('选择固件')}</h2>
      <div className="choices row" role="group" aria-label={t('选择固件来源')}>
        {[
          ['official', t('小钛固件')],
          ['local', t('本地 BINPKG')],
        ].map(([origin, label]) => (
          <label key={origin}>
            <input
              type="radio"
              className="sr-only"
              name="lierda-source"
              value={origin}
              checked={selection.origin === origin}
              disabled={busy}
              onChange={() => setSelection((current) => ({ ...current, origin }))}
            />{' '}
            {label}
          </label>
        ))}
      </div>
      <div className="options">
        {selection.origin === 'official' && (
          <>
            {boardPicker}
            <label className="field span">
              {t('固件版本')}
              <select
                id="lierda-version"
                disabled={busy || !release}
                value={release?.version ?? ''}
                onChange={(event) => {
                  const version = event.target.value;
                  setSelection((current) => ({
                    ...current,
                    versions: { ...current.versions, [board.model]: version },
                  }));
                }}
              >
                {!release && (
                  <option value="">{releases === undefined ? t('正在读取…') : releases === null ? t('固件目录暂不可用') : t('暂无正式版本')}</option>
                )}
                {releases?.map(({ version, recommended, prerelease }) => (
                  <option key={version} value={version}>
                    {version}{prerelease ? t('（测试版）') : ''}{recommended ? t('（推荐）') : ''}
                  </option>
                ))}
              </select>
            </label>
            {release && (
              <p className="callout span" id="manifest" title={release.source_filename}>
                {release.filename}
              </p>
            )}
          </>
        )}
        <label className="field span" hidden={selection.origin !== 'local'}>
          {t('本地 BINPKG')}
          <FirmwareFileInput
            file={selection.file}
            id="lierda-binpkg"
            accept=".binpkg"
            disabled={busy}
            onFileChange={file => {
              setSelection((current) => ({ ...current, origin: 'local', file }));
            }}
          />
        </label>
      </div>
    </>
  );
}

export function LierdaFlashSummary({ firmware, onConfirmBoard }) {
  const profile = firmware.targetDevice.lierdaProfile;
  const { mode, appOnly, eraseRanges } = firmware.writePlan;
  const pmPro = profile.model === 'pro-pm';
  const macHm = firmware.targetDevice.lierdaMac && profile.chip === 'EC718HM';
  const sourceLabel = firmware.targetDevice.lierdaRecoverySource
    ? '迁移前分区（原始备份）'
    : '设备当前分区（内部 Flash 偏移）';
  const reinstallMessage = appOnly
    ? '将写入 APP 并清空应用文件系统。设备绑定、设置及内部文件将丢失。保留并校验其他内部分区。'
    : '将重装底包和 APP，清空应用文件系统。设备绑定、设置及内部文件将丢失。保留并校验出厂数据及校准区。';
  const offset = (value) => '0x' + value.toString(16).padStart(6, '0').toUpperCase();
  return (
    <dl className="flash-summary">
      <div><dt>{t('目标芯片')}</dt><dd>{firmware.chip}</dd></div>
      <div><dt>{t('目标开发板')}</dt><dd>{t(firmware.boardModel)}</dd></div>
      <div><dt>{t('固件包')}</dt><dd>{firmware.filename}</dd></div>
      <div><dt>{t('写入前备份')}</dt><dd>{pmPro
        ? t('内部 Flash 4 MiB 和 SPI1 外置 Flash 4 MiB，按此顺序保存。')
        : t('全部内部 Flash（@0 MiB）', profile.size / 0x100000)}</dd></div>
      {(profile.chip === 'EC718PM' || macHm) && mode === 'reinstall' && [
        [sourceLabel, profile],
        ['固件目标分区（内部 Flash 偏移）', firmware.targetProfile],
      ].map(([label, { app, modempkg, baseImages }]) => (
        <div key={label}>
          <dt>{t(label)}</dt>
          <dd>
            {macHm && <div>{modempkg ?? 'F9D_D'} · AP <code>{offset(baseImages[1].address)}</code></div>}
            <div>APP <code>{offset(app.address)}–{offset(app.address + app.capacity - 1)}</code></div>
            <div>{t('文件系统')} <code>{offset(app.fsStart)}–{offset(app.fsStart + app.fsSize - 1)}</code></div>
          </dd>
        </div>
      ))}
      <div>
        <dt>{t('擦除范围（内部 Flash 偏移）')}</dt>
        <dd>{eraseRanges.map(({ start, end }) => (
          <div key={start}><code>{offset(start)}–{offset(end - 1)}</code></div>
        ))}</dd>
      </div>
      <div>
        <dt>{t('写入范围')}</dt>
        <dd>
          {mode === 'reinstall'
            ? t(reinstallMessage)
            : mode === 'pm-pro' ? t('更新语音应用，保留其他内部分区。整片覆盖并校验 4 MiB 外置 Flash，原有外置文件将被替换。')
            : mode === 'app' ? t('APP 应用区，保留其余分区。')
            : t('BL、AP、CP 和 APP。可能清除绑定、设置和内部文件。')}
          {pmPro && mode === 'reinstall' && <div>{t('将整片覆盖并校验 4 MiB SPI1 外置 Flash，原有界面资源和外置文件将被替换。')}</div>}
          {(profile.model === 'lite' || macHm) && mode === 'reinstall' && !appOnly && (
            <div>{t('跨底包重装中断后，可能需要使用利尔达原厂工具恢复。')}</div>
          )}
          {macHm && profile.modempkg === 'F9D_B' && <div>{t('切换底包后，原有 VSIM 功能可能无法使用。')}</div>}
        </dd>
      </div>
      {firmware.writePlan.requiresBoardConfirmation && (
        <div>
          <dt>{t('核对实物')}</dt>
          <dd>
            {t('已识别 NT26F9D0 模组，无法自动确认开发板外设。')}
            <label className="check">
              <input type="checkbox" checked={Boolean(firmware.boardConfirmed)}
                onChange={event => onConfirmBoard(event.target.checked)} />
              {t('我确认连接的是 EC718HM Pro 视频板。')}
            </label>
          </dd>
        </div>
      )}
    </dl>
  );
}
