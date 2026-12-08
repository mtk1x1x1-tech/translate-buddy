/**
 * YouTube timedtext：直接向播放器的字幕軌 API 拿整份字幕。
 *
 * 大部分歌曲影片「沒有字幕」其實是 CC 沒開——YouTube 幾乎每支影片都有
 * 自動產生（ASR）字幕，只是不開 CC 就不渲染到 DOM。這裡從 playerResponse
 * 拿 captionTracks，用 baseUrl 抓 json3（含 ASR 的逐字 tOffsetMs），一次
 * 取得整份 cue 與字級時間，不必開 CC。
 */

export interface YtWord {
  /** 這個字開始唱的時間（秒） */
  at: number;
  /** 唱到這個字時，累積到的字元數（用於填色比例） */
  upTo: number;
}

export interface YtCue {
  start: number;
  end: number;
  text: string;
  /** ASR 軌才有；手動字幕整行一起出現時為空 */
  words: YtWord[];
}

interface YtTrack {
  baseUrl?: string;
  languageCode?: string;
  kind?: string;
}

/** 從字串的 from 起點抓一個平衡的 {...}（處理字串與跳脫）。 */
function extractBalancedJson(source: string, from: number): string | null {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = from; i < source.length; i++) {
    const ch = source[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(from, i + 1);
    }
  }
  return null;
}

/** 備援：頁面 DOM 裡的 `var ytInitialPlayerResponse = {...}` 直接 parse。 */
function scrapePlayerInfo(): YtPlayerInfo {
  for (const script of document.querySelectorAll('script')) {
    const text = script.textContent ?? '';
    const at = text.indexOf('ytInitialPlayerResponse');
    if (at === -1) continue;
    const brace = text.indexOf('{', at);
    if (brace === -1) continue;
    const json = extractBalancedJson(text, brace);
    if (!json) continue;
    try {
      const parsed = JSON.parse(json) as {
        captions?: { playerCaptionsTracklistRenderer?: { captionTracks?: YtTrack[] } };
        microformat?: { playerMicroformatRenderer?: { category?: string } };
      };
      return {
        tracks: parsed.captions?.playerCaptionsTracklistRenderer?.captionTracks ?? [],
        category: parsed.microformat?.playerMicroformatRenderer?.category ?? '',
        timedtextUrls: [],
      };
    } catch {
      // 換下一個 script 繼續試
    }
  }
  return { tracks: [], category: '', timedtextUrls: [] };
}

export interface YtPlayerInfo {
  tracks: YtTrack[];
  /** playerResponse.microformat 的影片分類（"Music" …），歌曲判斷用 */
  category: string;
  /** 播放器自己請求過的 timedtext URL（簽名全新，可直接重用） */
  timedtextUrls: string[];
}

/**
 * 主要來源：注入頁面世界的取值腳本。`movie_player.getPlayerResponse()` 在
 * SPA 切換影片後仍是「目前這支」的資料，比 DOM 裡的 script 標籤新。
 */
function readPlayerInfoFromPageWorld(): Promise<YtPlayerInfo> {
  return new Promise(resolve => {
    const marker = `it-tracks-${Math.random().toString(36).slice(2)}`;
    const holder = document.createElement('div');
    holder.id = marker;
    holder.style.display = 'none';
    document.documentElement.appendChild(holder);
    const script = document.createElement('script');
    script.textContent = `(function(){
      var el = document.getElementById(${JSON.stringify(marker)});
      if (!el) return;
      var tracks = [], category = "", urls = [];
      try {
        var player = document.getElementById('movie_player');
        var pr = (player && typeof player.getPlayerResponse === 'function')
          ? player.getPlayerResponse()
          : (window.ytInitialPlayerResponse || null);
        tracks = (pr && pr.captions && pr.captions.playerCaptionsTracklistRenderer
          && pr.captions.playerCaptionsTracklistRenderer.captionTracks) || [];
        category = (pr && pr.microformat && pr.microformat.playerMicroformatRenderer
          && pr.microformat.playerMicroformatRenderer.category) || "";
        urls = performance.getEntriesByType('resource')
          .map(function (e) { return e.name; })
          .filter(function (u) { return u.indexOf('/api/timedtext') >= 0; })
          .slice(-4)
          .reverse();
      } catch (e) {}
      el.dataset.info = JSON.stringify({ t: tracks, c: category, u: urls });
      el.remove();
    })();`;
    document.documentElement.appendChild(script);
    script.remove();
    window.setTimeout(() => {
      let info: YtPlayerInfo = { tracks: [], category: '', timedtextUrls: [] };
      try {
        const raw = JSON.parse(holder.getAttribute('data-info') || '{}') as {
          t?: YtTrack[];
          c?: string;
          u?: string[];
        };
        info = { tracks: raw.t ?? [], category: raw.c ?? '', timedtextUrls: raw.u ?? [] };
      } catch {
        // 保持空值
      }
      holder.remove();
      resolve(info);
    }, 60);
  });
}

async function playerInfo(): Promise<YtPlayerInfo> {
  const fromPage = await readPlayerInfoFromPageWorld().catch(() => null);
  if (fromPage && (fromPage.tracks.length || fromPage.timedtextUrls.length)) return fromPage;
  const scraped = scrapePlayerInfo();
  return { ...scraped, timedtextUrls: fromPage?.timedtextUrls ?? [] };
}

function normalizeLanguage(code: string | undefined): string {
  return (code ?? '').toLowerCase().replace('_', '-');
}

function pickTrack(tracks: YtTrack[], targetLang: string): YtTrack | undefined {
  const target = normalizeLanguage(targetLang);
  const base = target.split('-')[0];
  const score = (track: YtTrack): number => {
    const lang = normalizeLanguage(track.languageCode);
    if (!lang) return -1;
    if (lang === target) return track.kind === 'asr' ? 4 : 5; // 人工字幕優先
    if (lang.split('-')[0] === base) return track.kind === 'asr' ? 2 : 3;
    if (base !== 'en' && lang.startsWith('en')) return 1; // 英文兜底
    return -1;
  };
  return [...tracks].sort((a, b) => score(b) - score(a)).find(track => score(track) >= 0);
}

function parseJson3(data: unknown): YtCue[] {
  const cues: YtCue[] = [];
  const events = (data as { events?: Array<{
    tStartMs?: number;
    dDurationMs?: number;
    segs?: Array<{ utf8?: string; tOffsetMs?: number }>;
  }> }).events ?? [];
  for (const event of events) {
    if (!event.segs) continue;
    const start = (event.tStartMs ?? 0) / 1000;
    const end = start + (event.dDurationMs ?? 0) / 1000;
    if (end <= start) continue;
    let text = '';
    const words: YtWord[] = [];
    for (const seg of event.segs) {
      const raw = seg.utf8 ?? '';
      if (!raw.trim()) {
        if (text && !text.endsWith(' ')) text += ' ';
        continue;
      }
      const piece = raw.replace(/\s+/g, ' ');
      text += !text || text.endsWith(' ') ? piece.trimStart() : piece;
      if (typeof seg.tOffsetMs === 'number') {
        words.push({ at: start + seg.tOffsetMs / 1000, upTo: text.length });
      }
    }
    const clean = text.replace(/\s+/g, ' ').trim();
    if (!clean) continue;
    cues.push({
      start,
      end,
      text: clean,
      words: words
        .map(word => ({ at: word.at, upTo: Math.min(word.upTo, clean.length) }))
        .filter(word => word.upTo > 0),
    });
  }
  return cues;
}

/**
 * 取得目前影片的整份字幕。找不到軌、抓失敗或解出來是空的都回 null，
 * 呼叫端退回原本的 DOM 抓取流程。
 */
function forceJson3(url: string): string {
  if (url.includes('fmt=')) return url.replace(/([?&])fmt=[^&]*/, '$1fmt=json3');
  return `${url}&fmt=json3`;
}

async function fetchJson3(url: string): Promise<YtCue[] | null> {
  const response = await fetch(url, { credentials: 'include' }).catch(() => null);
  if (!response || !response.ok) {
    console.info(`[IT-Video] timedtext fetch ${response ? response.status : 'network error'}: ${url.slice(0, 120)}`);
    return null;
  }
  const data = await response.json().catch(() => null);
  if (!data) {
    console.info('[IT-Video] timedtext response was not JSON');
    return null;
  }
  const cues = parseJson3(data);
  if (!cues.length) console.info('[IT-Video] timedtext parsed to zero cues');
  return cues.length ? cues : null;
}

export async function fetchYouTubeTimedCues(
  targetLang: string,
): Promise<{ lang: string; cues: YtCue[]; category: string } | null> {
  const info = await playerInfo();
  console.info(`[IT-Video] timedtext: tracks=${info.tracks.length} playerUrls=${info.timedtextUrls.length} category=${info.category || '-'}`);
  const track = pickTrack(info.tracks, targetLang);
  const attempts: Array<{ url: string; lang: string }> = [];
  if (track?.baseUrl) {
    attempts.push({ url: forceJson3(track.baseUrl), lang: normalizeLanguage(track.languageCode) || 'en' });
  }
  // 播放器自己載過的 timedtext（CC 一開就會出現）：簽名全新，直接重用。
  for (const url of info.timedtextUrls) attempts.push({ url: forceJson3(url), lang: '' });
  for (const attempt of attempts) {
    const cues = await fetchJson3(attempt.url);
    if (cues) {
      return { lang: attempt.lang || 'en', cues, category: info.category };
    }
  }
  if (!attempts.length) console.info('[IT-Video] timedtext: no track and no player URL');
  return null;
}
