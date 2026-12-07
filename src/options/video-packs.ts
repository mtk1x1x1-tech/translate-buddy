type Pair = { sourceLanguage: string; targetLanguage: string };
const languages = 'ar bg bn cs da de el en es fi fr he hi hr hu id it ja kn ko lt mr nl no pl pt ro ru sk sl sv ta te th tr uk vi zh zh-Hant'.split(' ');

export function setupVideoPacks() {
  const api = (globalThis as typeof globalThis & { Translator?: {
    availability(pair: Pair): Promise<string>;
    create(options: Pair & { monitor(m: EventTarget): void }): Promise<{ destroy(): void }>;
  } }).Translator;
  const source = document.querySelector<HTMLSelectElement>('#video-pack-source')!;
  const target = document.querySelector<HTMLSelectElement>('#video-pack-target')!;
  const add = document.querySelector<HTMLButtonElement>('#video-pack-add')!;
  const list = document.querySelector('#video-pack-list')!;
  const status = document.querySelector('#video-pack-status')!;
  const names = new Intl.DisplayNames(['zh-TW'], { type: 'language' });
  for (const code of languages) {
    source.add(new Option(names.of(code), code));
    target.add(new Option(names.of(code), code));
  }
  source.value = 'en';
  target.value = 'zh-Hant';
  const url = 'chrome://on-device-translation-internals/';
  document.querySelector('#video-pack-manage')!.addEventListener('click', () => {
    void chrome.tabs.create({ url }).catch(() => { status.textContent = `請在網址列開啟 ${url}`; });
  });
  if (!api) {
    list.textContent = '此瀏覽器未提供 Translator API';
    add.disabled = true;
    return;
  }
  let generation = 0;
  let downloading = false;
  async function refresh() {
    const id = ++generation;
    const pair = { sourceLanguage: source.value, targetLanguage: target.value };
    add.disabled = true;
    try {
      // Chrome uses English-pivot packs. Also check the exact pairs this page
      // prepared: availability is privacy-filtered and direction-specific.
      const stored = await chrome.storage.local.get('videoPreparedPairs');
      const pairs = new Set(languages.filter(code => code !== 'en').map(code => `en:${code}`));
      for (const key of Array.isArray(stored.videoPreparedPairs) ? stored.videoPreparedPairs : []) {
        if (typeof key === 'string') pairs.add(key);
      }
      const ready = await Promise.all([...pairs].map(async key => {
        const [from, to] = key.split(':');
        if (!languages.includes(from) || !languages.includes(to)) return;
        if (await api!.availability({ sourceLanguage: from, targetLanguage: to }) === 'available')
          return `${names.of(from)} → ${names.of(to)}`;
        return undefined;
      }));
      const state = pair.sourceLanguage === pair.targetLanguage ? 'unavailable' : await api!.availability(pair);
      if (id !== generation || downloading) return;
      list.textContent = ready.filter(Boolean).join('、') || '目前未查到';
      status.textContent = ({ available: '此組合已就緒', downloadable: '可新增', downloading: '下載中', unavailable: '不支援此組合' })[state] ?? '';
      add.disabled = state !== 'downloadable' && state !== 'downloading';
    } catch (error) {
      if (id === generation) status.textContent = `查詢失敗：${String(error)}`;
    }
  }
  add.onclick = async () => {
    downloading = source.disabled = target.disabled = add.disabled = true;
    ++generation;
    const pair = { sourceLanguage: source.value, targetLanguage: target.value };
    status.textContent = '準備下載…';
    try {
      const translator = await api.create({ ...pair, monitor(m) {
        m.addEventListener('downloadprogress', event => {
          status.textContent = `下載中 ${Math.round((event as ProgressEvent).loaded * 100)}%`;
        });
      } });
      translator.destroy();
      const { videoPreparedPairs = [] } = await chrome.storage.local.get('videoPreparedPairs');
      await chrome.storage.local.set({ videoPreparedPairs: [...new Set([...videoPreparedPairs, `${source.value}:${target.value}`])] });
    } catch (error) {
      status.textContent = `新增失敗：${String(error)}`;
      add.disabled = false;
      return;
    } finally { downloading = source.disabled = target.disabled = false; }
    void refresh();
  };
  source.onchange = target.onchange = refresh;
  const refreshVisible = () => {
    if (!downloading && document.querySelector('#section-video')?.classList.contains('active')) void refresh();
  };
  document.querySelector('[data-section="video"]')!.addEventListener('click', refreshVisible);
  window.addEventListener('focus', refreshVisible);
  refreshVisible();
}
