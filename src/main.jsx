import { createRoot } from 'react-dom/client';
import { App } from './App.jsx';
import './flasher.css';

const root = createRoot(document.getElementById('root'));
if (new URLSearchParams(location.search).get('board') === 'openluat-air780ehv') {
  import('./openluat/Workbench.jsx').then(
    ({ AirWorkbench }) => root.render(<AirWorkbench />),
    () => root.render(<p role="alert">合宙烧录页面加载失败，请刷新重试。 <a href="./">返回工作台</a></p>),
  );
} else {
  root.render(<App />);
}
