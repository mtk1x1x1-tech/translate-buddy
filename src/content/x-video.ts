import { sendMessage } from '../shared/utils';
import { availableEngines } from '../shared/engine-settings';
import { backgroundWithOpacity, stripSoundTags } from '../shared/subtitle';
import type { UserPreferences } from '../shared/types';
import { UI, VIDEO_FALLBACK } from '../shared/tokens';
import { resolveAsrLanguage, tinyAsrWordsText, type TinyAsrEvent } from '../asr/models';

interface LocalRecognition {
  processLocally: boolean;
  lang: string;
  continuous: boolean;
  onresult: ((event: { resultIndex: number; results: ArrayLike<{ isFinal: boolean; 0: { transcript: string } }> }) => void) | null;
  onerror: ((event: { error: string }) => void) | null;
  onend: (() => void) | null;
  start(track: MediaStreamTrack): void;
  abort(): void;
}
type PackStatus = 'available' | 'downloadable' | 'downloading' | 'unavailable';
const browser = globalThis as typeof globalThis & {
  Translator?: {
    availability(options: { sourceLanguage: string; targetLanguage: string }): Promise<PackStatus>;
    create(options: { sourceLanguage: string; targetLanguage: string; signal: AbortSignal }): Promise<{
      translate(text: string): Promise<string>; destroy(): void;
    }>;
  };
  SpeechRecognition?: RecognitionFactory;
  webkitSpeechRecognition?: RecognitionFactory;
};
interface RecognitionFactory {
  new(): LocalRecognition;
  available(options: { langs: string[]; processLocally: true }): Promise<PackStatus>;
  install(options: { langs: string[]; processLocally: true }): Promise<boolean>;
}

// Pick the visible playing video, not the first (often preloaded) feed item.
function visibleVideo() {
  return Array.from(document.querySelectorAll('video')).map(video => {
    const r = video.getBoundingClientRect();
    const area = Math.max(0, Math.min(innerWidth, r.right) - Math.max(0, r.left))
      * Math.max(0, Math.min(innerHeight, r.bottom) - Math.max(0, r.top));
    return { video, area };
  }).filter(x => x.area > 0).sort((a, b) =>
    Number(a.video.paused) - Number(b.video.paused) || b.area - a.area)[0]?.video;
}

function chromeTarget(language: string): string {
  if (language === 'zh-TW') return 'zh-Hant';
  if (language === 'zh-CN') return 'zh-Hans';
  return language;
}

/** Captions that already speak the target language need no translation. */
function isTargetTrack(language: string | undefined, target: string): boolean {
  if (!language) return false;
  if (language === target) return true;
  const normalized = chromeTarget(target);
  return language === normalized || language.replace('_', '-') === normalized;
}

/** WebVTT carries formatting and X word timings alongside the spoken text. */
function cueText(cue: TextTrackCue): string {
  const text = (cue as VTTCue).getCueAsHTML?.().textContent ?? '';
  // Some tracks escape the timing tags, so the parser returns them as text.
  return text.replace(/<\/?x-word-ms\b[^>]*>/gi, '').replace(/\s+/g, ' ').trim();
}

/**
 * @param initialPrefs Preferences already loaded by content/video.ts. Passing
 * them avoids an `await` before the audio picker, because Chrome drops the user
 * gesture once the click handler yields — without this the picker cannot open
 * straight from the translate button.
 */
export function installXVideoControl(
  selectedVideo?: HTMLVideoElement,
  initialPrefs: Partial<UserPreferences> = {},
  /** Lets the caller know whether a translation is running, so the icon can
   *  act as start/stop without a panel to read the state from. */
  onStateChange?: (running: boolean) => void,
) {
  let session: AbortController | undefined;
  // No corner panel at all: the floating icon on the video is the only chrome.
  // Anything that still has to be said (a model download Chrome only starts
  // inside a click, or a real error) is drawn over the video and fades away.
  let notice: HTMLDivElement | null = null;
  let noticeTimer = 0;

  function ensureNotice(): HTMLDivElement {
    if (notice) return notice;
    const el = document.createElement('div');
    el.style.cssText = 'position:fixed;z-index:2147483646;transform:translateX(-50%);'
      + 'max-width:min(80vw,520px);padding:8px 14px;border-radius:8px;'
      + 'background:rgba(18,18,18,.92);color:white;font:14px/1.5 system-ui;'
      + 'text-align:center;display:none;pointer-events:none';
    document.body.appendChild(el);
    notice = el;
    return el;
  }

  function placeNotice(): void {
    const el = notice;
    if (!el) return;
    const target = selectedVideo ?? visibleVideo();
    if (!target) { el.style.left = '50%'; el.style.top = '18%'; return; }
    const r = target.getBoundingClientRect();
    el.style.left = `${r.left + r.width / 2}px`;
    el.style.top = `${r.top + r.height * 0.72}px`;
  }

  function note(text: string, ms = 0): void {
    window.clearTimeout(noticeTimer);
    const el = ensureNotice();
    el.textContent = text;
    el.style.pointerEvents = 'none';
    placeNotice();
    el.style.display = 'block';
    if (ms) noticeTimer = window.setTimeout(() => { if (!session) clearNote(); }, ms);
  }

  function clearNote(): void {
    window.clearTimeout(noticeTimer);
    if (notice) notice.style.display = 'none';
  }

  function stop(message = ''): void {
    session?.abort();
    session = undefined;
    onStateChange?.(false);
    if (message) note(message, 8000);
    else clearNote();
  }

  function rememberAudioConsent(preferences: Partial<UserPreferences>): void {
    void chrome.storage.local.get('preferences').then(stored => {
      const current = (stored.preferences ?? {}) as Partial<UserPreferences>;
      return chrome.storage.local.set({
        preferences: { ...preferences, ...current, videoAllowAudioCapture: true },
      });
    }).catch(() => undefined);
  }

  async function start() {
    const video = selectedVideo ?? visibleVideo();
    if (!video) { note('請先播放要翻譯的影片', 4000); return; }
    const controller = new AbortController();
    session = controller;
    onStateChange?.(true);
    const { signal } = controller;
    const finish = (msg: string) => { if (session === controller) stop(msg); };
    const cleanup = (fn: () => void) => signal.addEventListener('abort', fn, { once: true });
    // Chrome only starts a model download inside a user gesture. There is no
    // panel left, so the prompt is a button drawn over the video; its click
    // resumes the step while the gesture is still valid.
    function askClick(label: string, hint: string): Promise<void> {
      return new Promise<void>((resolve, reject) => {
        const el = ensureNotice();
        const text = document.createElement('div');
        text.textContent = hint;
        const btn = document.createElement('button');
        btn.textContent = label;
        btn.style.cssText = 'margin-top:6px;font:inherit;padding:4px 12px;border-radius:6px;'
          + `border:1px solid ${UI.noticeBorder};background:${UI.noticeButton};color:white;cursor:pointer`;
        btn.onclick = event => {
          if (!event.isTrusted) return;
          el.style.display = 'none';
          el.style.pointerEvents = 'none';
          resolve();
        };
        cleanup(() => {
          el.style.pointerEvents = 'none';
          reject(new DOMException('已取消', 'AbortError'));
        });
        el.replaceChildren(text, btn);
        el.style.pointerEvents = 'auto';
        placeNotice();
        el.style.display = 'block';
      });
    }
    async function withDownload<T>(label: string, run: () => Promise<T>): Promise<T> {
      try {
        return await run();
      } catch (error) {
        if (!/activation|gesture|NotAllowed/i.test(String(error))) throw error;
        await askClick(`下載${label}`, `需要下載${label}，請點一下按鈕（只需一次）`);
        return run();
      }
    }

    // Snapshot taken without awaiting (see the doc comment on install).
    const preferences = Object.keys(initialPrefs).length
      ? initialPrefs
      : await chrome.storage.local.get('preferences')
        .then(stored => (stored.preferences ?? {}) as Partial<UserPreferences>)
        .catch(() => ({} as Partial<UserPreferences>));
    if (signal.aborted) return;
    // 無字幕影片的在地語音引擎：Chrome 內建（僅英文，沿用旧路徑）或 TinyASR。
    const asrEngine = preferences.videoAsrEngine === 'tinyasr' ? 'tinyasr' : 'chrome';
    const target = preferences.videoTargetLanguage || 'zh-TW';
    const tracks = Array.from(video.textTracks)
      .filter(t => ['captions', 'subtitles'].includes(t.kind));
    const targetTrack = preferences.videoPreferHumanCaptions === false
      ? undefined
      : tracks.find(track => isTargetTrack(track.language, target));
    const track = targetTrack ?? tracks.sort((a, b) =>
      Number(b.mode === 'showing') - Number(a.mode === 'showing'))[0];
    // A human caption in the target language is already the answer.
    const useHumanTrack = !!targetTrack;
    const source = track?.language || 'en';

    const selected = preferences.videoEngine ?? (preferences.videoUseOpenAI ? 'openai' : 'local');
    const cloud = selected !== 'local';
    const engine = cloud ? availableEngines(preferences).find(item => item.id === selected) : undefined;
    const Recognition = browser.SpeechRecognition ?? browser.webkitSpeechRecognition;

    const openPicker = () => navigator.mediaDevices.getDisplayMedia({
      video: { displaySurface: 'browser' }, audio: true, preferCurrentTab: true,
    } as DisplayMediaStreamOptions);

    async function acquireAudio(): Promise<MediaStream> {
      // The icon click is still a live gesture, so Chrome's own tab picker opens
      // straight away — it is also the only place "分享分頁音訊" can be ticked.
      const stream = await openPicker();
      rememberAudioConsent(preferences);
      return stream;
    }

    let stream: MediaStream | null = null;
    let tinyAsrAudio: AudioContext | undefined;
    try {
      if (cloud && !engine) throw Error('所選引擎已移除或隱藏，請至「影片字幕」重新選擇。');
      if (!track && asrEngine === 'chrome' && !Recognition?.available) throw Error('沒有字幕軌；此 Chrome 不支援本機英文語音辨識。');
      if (!track) {
        // Before any other await: the picker must open inside the same click.
        stream = await acquireAudio();
        if (signal.aborted) { stream.getTracks().forEach(t => t.stop()); return; }
        cleanup(() => stream!.getTracks().forEach(t => t.stop()));
        if (stream.getVideoTracks()[0]?.getSettings().displaySurface !== 'browser'
            || !stream.getAudioTracks().length)
          throw Error('需要選擇瀏覽器分頁並分享分頁音訊');
        for (const t of stream.getTracks()) t.addEventListener('ended', () => finish('分享已結束'), { signal });
        if (asrEngine === 'tinyasr') {
          // 在剛結束的 user gesture 附近建立 16 kHz 音訊圖：首次使用要下載
          // 數十分鐘的語言包，之後再建 AudioContext 會被自動播放政策擋成 suspended。
          const ctx = new AudioContext({ sampleRate: 16000 });
          await ctx.resume().catch(() => undefined);
          tinyAsrAudio = ctx;
          cleanup(() => { void tinyAsrAudio?.close().catch(() => undefined); });
        }
      }

      const pair = { sourceLanguage: source, targetLanguage: chromeTarget(target) };
      const translationPack = cloud || useHumanTrack
        ? 'available'
        : await browser.Translator?.availability(pair);
      if (signal.aborted) return;
      if (!translationPack || translationPack === 'unavailable') throw Error(`本機不支援 ${source} → ${target}，可至「影片字幕」設定選用 API。`);
      if (!track && asrEngine === 'chrome') {
        const speechPack = await Recognition!.available({
          langs: ['en-US'], processLocally: true,
        });
        if (signal.aborted) return;
        if (speechPack === 'unavailable') throw Error('Chrome 的本機英文辨識模型不可用。');

        // No blocking window.confirm(): a modal here freezes the flow and cannot
        // be pre-answered from settings, which is exactly what the user hit.
        // Downloads are the only step that may still need its own click.
        if (speechPack !== 'available') {
          const installed = await withDownload('英文辨識模型', () => Recognition!.install({
            langs: ['en-US'], processLocally: true,
          }));
          if (!installed) throw Error('未能安裝 Chrome 語音包');
          if (signal.aborted) return;
        }
      }
      const createTranslator = () => browser.Translator!.create({ ...pair, signal });
      const translator = cloud || useHumanTrack ? null : translationPack === 'available' ? await createTranslator()
        : await withDownload('本機翻譯模型', createTranslator);
      if (signal.aborted) { translator?.destroy(); return; }
      cleanup(() => translator?.destroy());

      const caption = document.createElement('div');
      caption.style.cssText = 'position:fixed;z-index:2147483646;text-align:center;font-family:system-ui;white-space:pre-line;display:flex;flex-direction:column;align-items:center;gap:4px';
      const originalEl = document.createElement('span');
      const translatedEl = document.createElement('span');
      const scale = preferences.videoFontSize ?? 1;
      const originalBg = backgroundWithOpacity(
        preferences.videoOriginalBg ?? VIDEO_FALLBACK.originalBg,
        preferences.videoOriginalBgOpacity ?? (preferences.videoOriginalBg === 'transparent' ? 0 : 100));
      originalEl.style.cssText = `font-size:${1.1 * scale * 18}px;font-weight:600;line-height:1.4;color:${preferences.videoOriginalColor ?? VIDEO_FALLBACK.originalColor};background:${originalBg};text-shadow:0 1px 3px rgba(0,0,0,.8);padding:${originalBg === 'transparent' ? '0' : '2px 10px'};border-radius:6px`;
      const translatedBg = backgroundWithOpacity(
        preferences.videoTranslatedBg ?? VIDEO_FALLBACK.translatedBg,
        preferences.videoTranslatedBgOpacity ?? 85);
      const translatedClear = translatedBg === 'transparent';
      translatedEl.style.cssText = `font-size:${scale * 18}px;line-height:1.5;color:${preferences.videoTranslatedColor ?? VIDEO_FALLBACK.translatedColor};background:${translatedBg};padding:${translatedClear ? '0' : '3px 12px'};border-radius:6px;max-width:95%;transition:opacity .15s;${translatedClear ? 'text-shadow:0 1px 3px rgba(0,0,0,.85);' : ''}`;
      const order = preferences.videoOrder ?? 'original-first';
      originalEl.style.order = order === 'translated-first' ? '2' : '1';
      translatedEl.style.order = order === 'translated-first' ? '1' : '2';
      originalEl.style.display = useHumanTrack || preferences.videoDisplayMode === 'translated' ? 'none' : 'block';
      translatedEl.style.display = useHumanTrack ? 'none' : 'inline-block';
      const learning = preferences.videoLearningMode === true;
      caption.style.pointerEvents = learning ? 'auto' : 'none';
      if (learning) {
        translatedEl.style.opacity = '0';
        caption.addEventListener('mouseenter', () => { translatedEl.style.opacity = '1'; });
        caption.addEventListener('mouseleave', () => { translatedEl.style.opacity = '0'; });
      }
      caption.style.display = 'none';
      caption.append(originalEl, translatedEl);
      document.body.appendChild(caption);
      cleanup(() => caption.remove());

      const url = location.href;
      const src = video.currentSrc;
      const position = () => {
        if (!video.isConnected || location.href !== url || (src && src !== video.currentSrc)) {
          // Switching to another post is normal browsing, not an error worth a
          // message: end the session quietly.
          if (session === controller) stop();
          return;
        }
        const r = video.getBoundingClientRect();
        caption.style.left = `${r.left}px`;
        caption.style.width = `${r.width}px`;
        caption.style.bottom = `${innerHeight - r.bottom + 16}px`;
      };
      const timer = window.setInterval(position, 300);
      cleanup(() => clearInterval(timer));
      position();
      if (signal.aborted) return;

      // ---------- translation with look-ahead ----------
      // Cues are all loaded up-front by X, so lines can be translated *before*
      // the playhead reaches them. That is what makes the overlay feel instant
      // instead of "press play and wait for a round trip".
      const cache = new Map<string, string>();
      const filter = (text: string) =>
        preferences.videoFilterSoundTags === false ? text : stripSoundTags(text);

      async function translateBatch(texts: string[]): Promise<string[]> {
        if (!texts.length) return [];
        if (translator) {
          const out: string[] = [];
          for (const text of texts) {
            if (signal.aborted) return out;
            try { out.push(await translator.translate(text)); }
            catch { out.push(''); }
          }
          return out;
        }
        // Cloud engines accept a batch: one round trip for many lines.
        const out: string[] = new Array(texts.length).fill('');
        for (let i = 0; i < texts.length; i += 12) {
          if (signal.aborted) break;
          const chunk = texts.slice(i, i + 12);
          const res = await sendMessage<{
            ok: boolean;
            data?: { translations: Array<{ id: string; translated: string }> };
            error?: { message: string };
          }>({
            type: 'TRANSLATE_SUBTITLES',
            payload: {
              cues: chunk.map((text, index) => ({ id: String(index), text })),
              targetLang: target,
              engine: selected,
              selectedEngineOnly: true,
            },
          });
          if (!res.ok || !res.data) throw Error(res.error?.message || '翻譯失敗');
          res.data.translations.forEach((item, index) => {
            if (item.translated) out[i + index] = item.translated;
          });
        }
        return out;
      }

      async function ensureTranslated(texts: string[]): Promise<void> {
        const missing = [...new Set(texts.map(filter))].filter(text => text && !cache.has(text));
        if (!missing.length) return;
        const results = await translateBatch(missing);
        missing.forEach((text, index) => {
          if (results[index]) cache.set(text, results[index]);
        });
      }

      let prefetching = false;
      let prefetchHorizon = 0;
      async function prefetch(untilTime: number): Promise<void> {
        if (useHumanTrack) return;
        syncEntries();
        prefetchHorizon = Math.max(prefetchHorizon, untilTime);
        if (prefetching) return;
        prefetching = true;
        try {
          while (!signal.aborted) {
            const pending = entries
              .filter(entry => entry.start <= prefetchHorizon && !cache.has(entry.text))
              .slice(0, 60)
              .map(entry => entry.text);
            if (!pending.length) break;
            await ensureTranslated(pending);
          }
        } catch {
          // Prefetch is an optimisation: the visible line still translates on demand.
        } finally {
          prefetching = false;
        }
      }

      // ---------- caption rendering ----------
      let sequence = 0;
      let lastShown = '';
      async function display(text: string) {
        const filtered = filter(text);
        if (!filtered) { caption.style.display = 'none'; lastShown = ''; return; }
        caption.style.display = 'flex';
        if (useHumanTrack) { translatedEl.textContent = filtered; return; }
        originalEl.textContent = filtered;
        if (learning) translatedEl.style.opacity = '0';
        const hit = cache.get(filtered);
        if (hit) { translatedEl.textContent = hit; return; }
        const id = ++sequence;
        translatedEl.textContent = '⋯';
        try {
          const [translated] = await translateBatch([filtered]);
          if (translated) cache.set(filtered, translated);
          if (!signal.aborted && id === sequence) translatedEl.textContent = translated || '（無譯文）';
        } catch (e) { finish(String(e)); }
      }

      const entries: Array<{ start: number; text: string }> = [];
      let prefetchTimer: number | undefined;

      // X populates `cues` lazily, so the list is refreshed instead of frozen
      // at start-up (an empty snapshot was why prefetch could report 0 lines).
      const syncEntries = () => {
        const cues = Array.from(track?.cues ?? []);
        if (cues.length === entries.length) return;
        entries.length = 0;
        for (const cue of cues) {
          const text = filter(cueText(cue));
          if (text) entries.push({ start: cue.startTime, text });
        }
        // Sort defensively: some tracks append out of order while loading.
        entries.sort((a, b) => a.start - b.start);
      };

      if (track) {
        const oldMode = track.mode;
        // 'disabled' must become 'hidden' before activeCues exist; 'showing'
        // must too, otherwise the platform paints its own caption underneath
        // ours. Restored on stop.
        if (oldMode !== 'hidden') {
          if (oldMode === 'disabled' || preferences.videoHideNativeCaptions !== false) {
            track.mode = 'hidden';
            cleanup(() => { if (track.mode === 'hidden') track.mode = oldMode; });
          }
        }

        syncEntries();

        const update = () => {
          const text = Array.from(track.activeCues ?? []).map(cueText).filter(Boolean).join('\n');
          if (!text || text === lastShown) return;
          lastShown = text;
          void display(text);
        };
        track.addEventListener('cuechange', update, { signal });
        update();

        const nudge = () => { if (!video.paused) void prefetch(video.currentTime + 75); };
        prefetchTimer = window.setInterval(nudge, 2000);
        cleanup(() => { if (prefetchTimer) clearInterval(prefetchTimer); });
        nudge();
      } else if (asrEngine === 'tinyasr') {
        // TinyASR（Telegram 開源、裝置端、75 語言）：音訊 chunk 送到 offscreen
        // 文件的引擎，換回带詞級時間的 commit 事件；翻譯／顯示管線與內建路徑相同。
        const lang = resolveAsrLanguage(preferences);
        const asrId = crypto.randomUUID();
        const res = await sendMessage<{ ok?: boolean; error?: { message?: string } }>(
          { type: 'ASR_START', payload: { sessionId: asrId, lang } }, 600000,
        );
        if (!res?.ok) throw Error(res?.error?.message || 'TinyASR 無法啟動');
        const audio = tinyAsrAudio ?? new AudioContext({ sampleRate: 16000 });
        tinyAsrAudio = undefined; // 所有權轉給這個分支的 cleanup。
        // state 是异步变化的；用函数回读避开 TS 对联合类型的 narrowing。
        const isRunning = (): boolean => audio.state === 'running';
        if (!isRunning()) {
          await audio.resume().catch(() => undefined);
          if (!isRunning()) throw Error('瀏覽器暫停了音訊，請再按一次「翻譯小助手」重試');
        }
        const source = audio.createMediaStreamSource(stream!);
        const processor = audio.createScriptProcessor(4096, 1, 1);
        const sink = audio.createGain();
        sink.gain.value = 0;
        source.connect(processor);
        processor.connect(sink);
        sink.connect(audio.destination);
        let pending = new Float32Array(0);
        processor.onaudioprocess = event => {
          const input = event.inputBuffer;
          const channels = input.numberOfChannels;
          const mono = new Float32Array(input.length);
          for (let channel = 0; channel < channels; channel++) {
            const data = input.getChannelData(channel);
            for (let i = 0; i < data.length; i++) mono[i] += data[i] / channels;
          }
          const merged = new Float32Array(pending.length + mono.length);
          merged.set(pending);
          merged.set(mono, pending.length);
          const whole = Math.floor(merged.length / 32000) * 32000; // 每 2 秒送一 chunk
          if (whole > 0) {
            pending = merged.slice(whole);
            // 不用 sendMessage 工具函式：背景對 chunk 不回話，callback 版會收到 lastError。
            void chrome.runtime.sendMessage({
              type: 'ASR_AUDIO_CHUNK', payload: { sessionId: asrId, pcm: merged.slice(0, whole) },
            }).catch(() => undefined);
          } else {
            pending = merged;
          }
        };
        let announced = false;
        const onAsrMessage = (message: { type?: string; sessionId?: string; ev?: TinyAsrEvent[]; text?: string }) => {
          if (message?.sessionId !== asrId) return;
          if (message.type === 'ASR_EVENTS') {
            for (const ev of message.ev ?? []) {
              if (ev.type !== 'commit') continue;
              const text = tinyAsrWordsText(ev.words);
              if (!text) continue;
              if (!announced) { announced = true; clearNote(); }
              void display(text);
            }
          } else if (message.type === 'ASR_PROGRESS') {
            note(message.text ?? '');
          } else if (message.type === 'ASR_ERROR') {
            finish(message.text || 'TinyASR 辨識失敗');
          }
        };
        chrome.runtime.onMessage.addListener(onAsrMessage);
        cleanup(() => {
          processor.onaudioprocess = null;
          source.disconnect();
          processor.disconnect();
          sink.disconnect();
          void audio.close().catch(() => undefined);
          chrome.runtime.onMessage.removeListener(onAsrMessage);
          void chrome.runtime.sendMessage({ type: 'ASR_STOP', payload: { sessionId: asrId } }).catch(() => undefined);
        });
        note('TinyASR：辨識到語句就會顯示字幕');
      } else {
        const recognizer = new Recognition!();
        if (!('processLocally' in recognizer)) throw Error('本機辨識不可用');
        recognizer.processLocally = true;
        recognizer.lang = 'en-US';
        recognizer.continuous = true;
        recognizer.onresult = e => {
          const result = Array.from(e.results).slice(e.resultIndex).filter(r => r.isFinal);
          if (result.length) void display(result.map(r => r[0].transcript).join(' '));
        };
        recognizer.onerror = e => finish(`本機語音辨識：${e.error}`);
        recognizer.onend = () => finish('語音辨識已結束');
        cleanup(() => {
          recognizer.onresult = recognizer.onerror = recognizer.onend = null;
          recognizer.abort();
        });
        recognizer.start(stream!.getAudioTracks()[0]);
      }
    } catch (e) {
      const message = String(e);
      // Closing the picker or cancelling a prompt is not an error worth showing.
      finish(/已取消|NotAllowed|AbortError/.test(message) ? '' : message);
    }
  }
  // Also used by the side panel toggle, which passes no element.
  void start();
  return () => { stop(); window.clearTimeout(noticeTimer); notice?.remove(); notice = null; };
}
