import { UI } from '../shared/tokens';

let cancelPicker: (() => void) | undefined;

/** Prefer a unique ID; otherwise anchor a structural path at the nearest stable ID or landmark. */
function sectionSelector(element: Element): string {
  const parts: string[] = [];
  for (let current: Element | null = element; current && current !== document.body; current = current.parentElement) {
    const tag = current.localName;
    if (current.id && !current.id.startsWith('it-')) {
      const id = `#${CSS.escape(current.id)}`;
      if (document.querySelectorAll(id).length === 1) return [id, ...parts].join(' > ');
    }
    if (current.matches('main, article, section, aside, [role="main"]')) {
      const group = current.matches('[role="main"]') ? `${tag}[role="main"]` : tag;
      if (document.querySelectorAll(group).length === 1) return [group, ...parts].join(' > ');
      for (const className of current.classList) {
        const candidate = `${tag}.${CSS.escape(className)}`;
        if (document.querySelectorAll(candidate).length === 1) return [candidate, ...parts].join(' > ');
      }
    }
    const siblings = Array.from(current.parentElement?.children ?? []).filter(sibling => sibling.localName === tag);
    parts.unshift(siblings.length > 1 ? `${tag}:nth-of-type(${siblings.indexOf(current) + 1})` : tag);
  }
  return ['body', ...parts].join(' > ');
}

export function pickPageSection(onPick: (selector: string) => void): void {
  cancelPicker?.();
  const controller = new AbortController();
  const { signal } = controller;
  const overlay = document.createElement('div');
  const hint = document.createElement('div');
  overlay.setAttribute('aria-hidden', 'true');
  overlay.style.cssText = `position:fixed;z-index:2147483647;pointer-events:none;border:2px solid ${UI.select};background:${UI.select}20;box-sizing:border-box`;
  hint.style.cssText = `position:fixed;z-index:2147483647;pointer-events:none;top:12px;left:50%;transform:translateX(-50%);background:${UI.hintBar};color:white;padding:8px 12px;border-radius:8px;font:14px system-ui`;
  hint.textContent = '點選要翻譯的區塊 · ↑ 擴大 / ↓ 縮小 · Enter 確認 · Esc 取消';
  hint.setAttribute('role', 'status');
  overlay.hidden = true;
  document.documentElement.append(overlay, hint);

  let path: Element[] = [];
  let index = 0;
  const close = () => {
    controller.abort();
    overlay.remove();
    hint.remove();
    cancelPicker = undefined;
  };
  cancelPicker = close;
  const mark = () => {
    const target = path[index];
    overlay.hidden = !target?.isConnected;
    if (overlay.hidden) return;
    const { left, top, width, height } = target.getBoundingClientRect();
    Object.assign(overlay.style, { left: `${left}px`, top: `${top}px`, width: `${width}px`, height: `${height}px` });
  };
  const point = (event: MouseEvent) => {
    const target = document.elementFromPoint(event.clientX, event.clientY);
    if (!target || target.closest('#it-pill, #it-pill-toast, .it-selection-popup')) return;
    const original = target.closest('[data-it-translation-node]')?.parentElement ?? target;
    const hit = original.closest('p, li, blockquote, h1, h2, h3, h4, h5, h6, div, article, section, main, aside, nav, td, [role="main"]');
    if (hit === path[0]) return;
    path = [];
    index = 0;
    for (let current = hit; current && current !== document.body; current = current.parentElement) {
      if (current.getBoundingClientRect().width > 0) path.push(current);
    }
    mark();
  };
  const select = () => {
    const target = path[index];
    if (!target?.isConnected) return;
    const selector = sectionSelector(target);
    close();
    onPick(selector);
  };
  window.addEventListener('pointermove', point, { signal });
  window.addEventListener('scroll', mark, { capture: true, passive: true, signal });
  window.addEventListener('resize', mark, { signal });
  window.addEventListener('click', event => {
    if (!event.isTrusted) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    point(event);
    select();
  }, { capture: true, signal });
  window.addEventListener('keydown', event => {
    if (!event.isTrusted || !['Escape', 'Enter', 'ArrowUp', 'ArrowDown'].includes(event.key)) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (event.key === 'Escape') close();
    else if (event.key === 'Enter') select();
    else {
      index = Math.max(0, Math.min(path.length - 1, index + (event.key === 'ArrowUp' ? 1 : -1)));
      mark();
    }
  }, { capture: true, signal });
}
