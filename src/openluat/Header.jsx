import { useEffect, useRef, useState } from 'react';
import { getLanguage, setLanguage, t } from '../i18n.mjs';
import brandMark from '../assets/xiaotai-brand-mark.png';
import { board } from './firmware.mjs';

export function AirHeader({ language, updateLanguage, reload, disabled }) {
  const helpDialog = useRef(null);
  const [helpOpen, setHelpOpen] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const [fullscreenError, setFullscreenError] = useState('');

  useEffect(() => {
    const changed = () => setFullscreen(Boolean(document.fullscreenElement));
    document.addEventListener('fullscreenchange', changed);
    if (location.hash === '#troubleshooting') {
      helpDialog.current.showModal();
      setHelpOpen(true);
    }
    return () => document.removeEventListener('fullscreenchange', changed);
  }, []);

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
      <dialog ref={helpDialog} id="troubleshooting" aria-labelledby="air-help" onClose={() => setHelpOpen(false)}>
        <h2 id="air-help">{board}</h2>
        {language === 'en' ? (
          <>
            <p>Use desktop Chrome or Edge. Connect only one board. Check the module marking and carrier revision.</p>
            <p>On the XiaoTai home screen, click Connect. Granted ports are reused. If prompted, choose MI_06, then MI_02 and the loader. On Mac you can also try direct USB.</p>
            <p>For first install or missing runtime ports, hold BOOT while resetting, release BOOT and select the 17D1:0001 download port.</p>
            <p>Review the write range and save the backup privately. Keep power and USB connected throughout verification.</p>
          </>
        ) : (
          <>
            <p>请用桌面版 Chrome 或 Edge，只接一块板，核对模组丝印和载板版本。</p>
            <p>回到小钛首页后点「连接设备」。已授权的接口会自动识别并切换。首次授权按提示依次选 MI_06、MI_02 和下载口。两个运行口都可能显示为 com，可在设备管理器查看硬件 ID。Mac 也可用「USB 直连」。</p>
            <p>原厂板或找不到运行串口时，按住 BOOT 复位，松开 BOOT 后点「选择下载口」，选择 17D1:0001。</p>
            <p>确认写入范围，妥善保管备份。写入和回读期间请勿断电、拔线、休眠或刷新页面。</p>
          </>
        )}
        <form method="dialog" className="row dialog-actions actions">
          <button className="btn" type="submit" disabled={disabled} onClick={reload}>
            {language === 'en' ? 'Refresh firmware catalog' : '刷新固件目录'}
          </button>
          <button className="btn">{t('返回')}</button>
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
