import { DEFAULT_PREFERENCES, type EngineId, type TranslatePagePayload, type UserPreferences } from './types';
import { availableEngines } from './engine-settings';

export type PageSettings = Required<Pick<TranslatePagePayload,
  'scope' | 'engine' | 'displayMode' | 'glossaryId' | 'aiContext' | 'onDemand'>> & { selector?: string };

export interface PageStatus {
  active: boolean;
  busy: boolean;
  translatedCount: number;
  pending: number;
  failed: number;
  lastError?: string;
  engines: EngineId[];
  engine?: EngineId;
  usedFallback: boolean;
  section?: PageSettings;
}

export function siteSettingsKey(url: string): string | undefined {
  try {
    const { protocol, hostname } = new URL(url);
    if (protocol === 'https:' || protocol === 'http:') return `pageSettings:${hostname}`;
  } catch { /* no website */ }
  return undefined;
}

export async function readSiteSettings(url: string): Promise<PageSettings | undefined> {
  const key = siteSettingsKey(url);
  if (key) return (await chrome.storage.local.get(key))[key];
  return undefined;
}

export function pagePayload(prefs: UserPreferences = DEFAULT_PREFERENCES, site?: PageSettings): TranslatePagePayload {
  const requestedEngine = site?.engine ?? prefs.defaultEngine;
  const engines = availableEngines(prefs);
  return {
    sourceLang: prefs.sourceLanguage,
    targetLang: prefs.targetLanguage,
    engine: engines.some(engine => engine.id === requestedEngine)
      ? requestedEngine : engines.find(engine => engine.id === prefs.defaultEngine)?.id ?? engines[0]?.id ?? 'google',
    scope: site?.scope ?? prefs.pageScope ?? 'main',
    selector: site?.scope === 'section' ? site.selector : undefined,
    displayMode: site?.displayMode ?? (prefs.showOriginalText === false ? 'replace' : prefs.translationDisplayMode),
    showOriginal: true,
    glossaryId: site?.glossaryId ?? null,
    aiContext: (site?.aiContext ?? prefs.aiContext) === true,
    onDemand: (site?.onDemand ?? prefs.translationOnDemand) === true,
  };
}

export async function readAIContextPreference(url: string): Promise<boolean> {
  const [site, { preferences }] = await Promise.all([
    readSiteSettings(url), chrome.storage.local.get('preferences'),
  ]);
  return (site?.aiContext ?? preferences?.aiContext) === true;
}

export function nearbyTranslationContext(title: string, before?: string, after?: string): string {
  return [
    title.trim() && `Title: ${title.trim().slice(0, 160)}`,
    before?.trim() && `Before: ${before.trim().slice(-320)}`,
    after?.trim() && `After: ${after.trim().slice(0, 320)}`,
  ].filter(Boolean).join('\n');
}
