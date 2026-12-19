import type { GlossaryEntry } from '../shared/types';

const discordMenu = [
  ':is(#channels, [data-list-id="channels"], [data-list-item-id^="channels___"]) [class*="channelName"]',
  ':is(#channels, [data-list-id="channels"], [data-list-item-id^="channels___"]) :is(h3, [role="heading"])[class*="name_"]',
  ':is(#channels, [data-list-id="channels"], [data-list-item-id^="channels___"]) :is(h3, [role="heading"], [role="button"][aria-expanded]) [class*="name_"]',
  '[data-list-item-id^="channels___"][aria-expanded] [class*="name_"]',
].join(', ');

export function pageRules(host: string) {
  const domain = (name: string) => host === name || host.endsWith(`.${name}`);
  if (domain('discord.com') || domain('discordapp.com')) return {
    chat: true,
    menu: discordMenu,
    body: `${discordMenu}, [id^="message-content-"], [id^="message-accessories-"] [class*="embedDescription"]`,
    skip: '[class*="mention" i], [class*="timestamp" i], [class*="username" i], [class*="emoji" i], [class*="reaction" i], [class*="spoilerHidden" i], [role="textbox"], [data-slate-editor], time',
  };
  if (domain('github.com')) return {
    body: '.markdown-body, .comment-body, [data-testid="issue-title"], .js-issue-title, .commit-title',
    skip: '.blob-code, .highlight, .react-code-text, [data-testid="code-cell"], .user-mention, kbd, samp, .author',
  };
  if (domain('reddit.com')) return {
    body: 'shreddit-post [slot="title"], [slot="text-body"], shreddit-comment [slot="comment"], .usertext-body, a.title, [data-testid="post-content"]',
    skip: '[slot="authorName"], [slot="credit-bar"], faceplate-timeago, .author, time',
  };
  if (domain('x.com') || domain('twitter.com')) return {
    body: '[data-testid="tweetText"], [data-testid="UserDescription"], [data-testid="twitterArticleRichTextView"]',
    skip: '[data-testid="User-Name"], [data-testid="socialContext"], time, a[href^="/hashtag/"]',
  };
  if (domain('youtube.com')) return {
    body: '#title h1, #video-title, #video-title-link, #description-inline-expander, #content-text, #attributed-snippet-text',
    skip: '#movie_player, .ytp-caption-window-container, #author-text, #it-subtitle-overlay, ytd-thumbnail',
  };
  if (domain('syosetu.com') || domain('kakuyomu.jp') || domain('royalroad.com')) return {
    body: '.p-novel__body, #novel_honbun, .widget-episodeBody, .chapter-content',
    skip: 'rt, rp, .chapter-navigation',
  };
  return undefined;
}

// Only keep high-confidence identifiers and recurring proper names. Never
// promote page text to a system prompt or overwrite the user's dictionary.
export function learnTerms(text: string, counts: Map<string, number>, terms: Set<string>, glossary: GlossaryEntry[]) {
  if (terms.size >= 64) return;
  const candidates = /\b(?:[A-Z][a-z]{1,20}(?: [A-Z][a-z]{1,20}){1,2}|[A-Z]{2,10}\d{0,3}|[A-Za-z]{2,16}[A-Z][a-zA-Z\d]{1,15})\b/g;
  for (const [word] of text.matchAll(candidates)) {
    if (terms.size >= 64) break;
    if (terms.has(word) || /^(?:The|This|That|How|What|When|Why|Please|Chapter|Part|We|You|My|Our|In|On) /.test(word)) continue;
    if (!counts.has(word) && counts.size >= 512) continue;
    const count = (counts.get(word) ?? 0) + 1;
    counts.set(word, count);
    if (word.includes(' ') && count < 2) continue;
    if (glossary.some(e => word.toLowerCase().includes(e.source.toLowerCase()))) continue;
    terms.add(word);
  }
}

export function qualityIssue(source: string, output: string, target: string): string | undefined {
  const src = source.normalize('NFKC').trim();
  const out = output.normalize('NFKC').trim();
  if (!out) return '未回傳譯文';
  const numbers = (s: string) => (s.replace(/(\d)[,，](?=\d{3}(?:\D|$))/g, '$1').match(/\d+/g) ?? [])
    .map(n => n.replace(/^0+(?=\d)/, '')).sort().join('|');
  if (numbers(src) !== numbers(out)) return '數字不一致';
  const repeat = /(.{6,60}?[。！？.!?])(?:\s*\1){2,}/u;
  if (repeat.test(out) && !repeat.test(src)) return '譯文異常重複';
  const letters = src.match(/\p{L}/gu)?.length ?? 0;
  if (letters >= 60 && (out.match(/\p{L}/gu)?.length ?? 0) < letters / 12) return '疑似漏翻';
  if (letters < 16 || /https?:\/\/|^[A-Z\d _.-]+$/.test(src)) return;
  const script: Record<string, RegExp> = {
    zh: /\p{Script=Han}/u, ja: /[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}]/u,
    ko: /\p{Script=Hangul}/u, ru: /\p{Script=Cyrillic}/u, ar: /\p{Script=Arabic}/u,
    en: /\p{Script=Latin}/u, fr: /\p{Script=Latin}/u, de: /\p{Script=Latin}/u,
    es: /\p{Script=Latin}/u, pt: /\p{Script=Latin}/u,
  };
  const expected = script[target.split('-')[0]];
  if (expected && !expected.test(out) && (!expected.test(src) || out !== src)) return '疑似語言不符';
  return undefined;
}
