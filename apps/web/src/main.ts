import './style.css';
import { describeHealth } from './status';

const statusEl = document.querySelector<HTMLElement>('#status');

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
