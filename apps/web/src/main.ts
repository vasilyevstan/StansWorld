import './style.css';
import { startApp } from './app';
import { describeHealth } from './status';

const statusEl = document.querySelector<HTMLElement>('#status');
const appEl = document.querySelector<HTMLElement>('#app');

async function refresh(): Promise<void> {
  let text: string;
  try {
    const res = await fetch('/api/health', { cache: 'no-store' });
    text = describeHealth(await res.json());
  } catch {
    text = describeHealth(null);
  }
  if (statusEl) statusEl.textContent = text;
}

void refresh();
setInterval(() => void refresh(), 5000);

if (appEl) {
  const app = startApp(appEl, window);
  if (import.meta.env.DEV && import.meta.env.MODE !== 'production') {
    void import('./debug/install').then((m) => m.installDebug(app, window));
  }
}
