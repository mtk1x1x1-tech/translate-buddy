import { UI } from '../shared/tokens';

export function videoUnderPoint(videos: Iterable<HTMLVideoElement>, x: number, y: number) {
  for (const video of videos) {
    if (!video.isConnected) continue;
    const r = video.getBoundingClientRect();
    if (!r.width || !r.height) continue;
    const left = Math.max(0, r.left);
    const top = Math.max(0, r.top);
    const right = Math.min(innerWidth, r.right);
    const bottom = Math.min(innerHeight, r.bottom);
    if (right - left < 48 || bottom - top < 48) continue;
    if (x >= left && x <= right && y >= top && y <= bottom) return video;
  }
  return undefined;
}

export function installVideoShortcut(start: (video: HTMLVideoElement) => void) {
  const host = document.createElement('div');
  // `all: initial` keeps page styles out; every property set later must also be
  // important, otherwise this reset wins and the button sits at its static spot.
  host.style.cssText = 'all:initial!important;position:fixed!important;display:block!important;contain:layout!important';
  host.style.setProperty('z-index', '2147483646', 'important');
  const button = document.createElement('button');
  button.type = 'button';
  button.title = '翻譯小助手：翻譯這部影片';
  button.setAttribute('aria-label', button.title);
  button.style.cssText = `display:block;width:34px;height:34px;padding:3px;border:1px solid ${UI.muted};border-radius:8px;background:white;cursor:pointer`;
  const icon = document.createElement('img');
  icon.src = chrome.runtime.getURL('assets/icons/icon32.png');
  icon.alt = '譯';
  icon.width = icon.height = 26;
  button.append(icon);
  host.attachShadow({ mode: 'closed' }).append(button);

  let target: HTMLVideoElement | undefined;
  const events = new AbortController();
  const options = { capture: true, signal: events.signal };
  const hide = () => { target = undefined; host.remove(); };
  document.addEventListener('pointerover', event => {
    if (event.target === host) return;
    const video = videoUnderPoint(document.querySelectorAll('video'), event.clientX, event.clientY);
    if (!video) { hide(); return; }
    const r = video.getBoundingClientRect();
    target = video;
    host.style.setProperty('left', `${Math.min(innerWidth, r.right) - 40}px`, 'important');
    // YouTube puts its own close (✕) button in the very top-right corner
    // (watch page, miniplayer, fullscreen). Drop below it there so the two
    // never overlap; everywhere else keeps the corner spot that already works.
    const base = Math.max(0, r.top);
    const onYouTube = globalThis.location?.hostname.includes('youtube.') === true;
    const top = onYouTube ? Math.min(base + 54, Math.max(base + 6, r.bottom - 40)) : base + 6;
    host.style.setProperty('top', `${top}px`, 'important');
    const parent = document.fullscreenElement ?? document.documentElement;
    if (host.parentElement !== parent) parent.append(host);
  }, options);
  document.addEventListener('pointerout', event => { if (!event.relatedTarget) hide(); }, options);
  window.addEventListener('scroll', hide, options);
  window.addEventListener('resize', hide, options);
  button.onclick = event => {
    if (!event.isTrusted || !target?.isConnected) return;
    const video = target;
    hide();
    start(video);
  };
  return () => { events.abort(); hide(); };
}
