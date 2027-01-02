import type { MeView } from './api';
import { serverNow } from './countdown';
import { overlayFor, titleNotice, type ScreenState } from './overlay';
import { rosterRows } from './roster';

export interface ScreenActions {
  enter(characterId: number): void;
  create(name: string): void;
  backToTitle(): void;
  reload(): void;
}

export interface ScreenModel {
  state: ScreenState;
  me: MeView | 'loading' | 'failed';
  // Local time the list was fetched at, and the local time now (for the removal countdown).
  fetchedAtMs: number;
  nowMs: number;
  createMessage: string | undefined;
  creating: boolean;
}

const el = <K extends keyof HTMLElementTagNameMap>(
  doc: Document,
  tag: K,
  text?: string,
  attrs: Record<string, string> = {},
): HTMLElementTagNameMap[K] => {
  const node = doc.createElement(tag);
  if (text !== undefined) node.textContent = text;
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  return node;
};

const button = (doc: Document, text: string, id: string, onClick: () => void) => {
  const b = el(doc, 'button', text, { type: 'button', 'data-action': id });
  b.addEventListener('click', onClick);
  return b;
};

// The screen for a state, as a fresh tree: text is always set as text, never as HTML.
export function buildScreen(
  doc: Document,
  model: ScreenModel,
  actions: ScreenActions,
): HTMLElement {
  const { state } = model;
  const root = el(doc, 'section', undefined, { 'data-screen': state.kind });
  if (state.cause) root.dataset.cause = state.cause;

  if (state.kind === 'title') {
    buildTitle(doc, root, model, actions);
  } else if (state.kind === 'world') {
    root.append(
      el(doc, 'p', 'In the world', { 'data-role': 'hud' }),
      button(doc, 'Back to title', 'back', actions.backToTitle),
    );
  } else {
    const overlay = overlayFor(state);
    if (overlay) {
      root.setAttribute('role', 'alert');
      root.append(el(doc, 'p', overlay.text, { 'data-role': 'overlay' }));
      if (overlay.reload) root.append(button(doc, 'Reload', 'reload', actions.reload));
      if (overlay.backToTitle)
        root.append(button(doc, 'Back to title', 'back', actions.backToTitle));
    }
  }
  return root;
}

function buildTitle(doc: Document, root: HTMLElement, model: ScreenModel, actions: ScreenActions) {
  const notice = titleNotice(model.state);
  if (notice) root.append(el(doc, 'p', notice, { 'data-role': 'notice', role: 'alert' }));

  const list = el(doc, 'ul', undefined, { 'data-role': 'roster' });
  if (model.me === 'loading') {
    root.append(el(doc, 'p', 'Loading your characters…', { 'data-role': 'loading' }));
  } else if (model.me === 'failed') {
    root.append(
      el(doc, 'p', 'Your characters could not be loaded.', { 'data-role': 'load-error' }),
    );
  } else {
    const now = serverNow(model.me.serverTimeMs, model.fetchedAtMs, model.nowMs);
    for (const row of rosterRows(model.me.characters, now)) {
      const item = el(doc, 'li', undefined, {
        'data-character': String(row.id),
        'data-status': row.status,
      });
      item.append(el(doc, 'span', row.name, { 'data-role': 'name' }));
      item.append(
        el(doc, 'span', row.status === 'awake' ? 'awake' : 'asleep', { 'data-role': 'status' }),
      );
      if (row.removal) item.append(el(doc, 'span', row.removal, { 'data-role': 'removal' }));
      item.append(button(doc, 'Enter world', 'enter', () => actions.enter(row.id)));
      list.append(item);
    }
    root.append(list);
  }

  const form = el(doc, 'form', undefined, { 'data-role': 'create' });
  const input = el(doc, 'input', undefined, {
    name: 'name',
    type: 'text',
    'aria-label': 'Name',
    maxlength: '40',
    autocomplete: 'off',
  });
  const submit = el(doc, 'button', 'New character', { type: 'submit' });
  submit.disabled = model.creating;
  form.append(input, submit);
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    actions.create(input.value);
  });
  root.append(form);
  if (model.createMessage) {
    root.append(
      el(doc, 'p', model.createMessage, { 'data-role': 'create-message', role: 'alert' }),
    );
  }
}
