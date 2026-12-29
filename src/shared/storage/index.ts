/**
 * Chrome Storage wrapper with type safety, encryption, and sync support
 */

import type {
  StorageSchema,
  User,
  UserPreferences,
  Glossary,
  TranslationHistoryEntry,
  UsageStats,
  CustomPrompt,
  EngineId,
} from '../types';

const STORAGE_VERSION = 1;
const STORAGE_KEYS = {
  USER: 'user',
  PREFERENCES: 'preferences',
  GLOSSARIES: 'glossaries',
  HISTORY: 'translationHistory',
  ENGINE_USAGE: 'engineUsage',
  CUSTOM_PROMPTS: 'customPrompts',
  EXCLUDED_DOMAINS: 'excludedDomains',
  INCLUDED_DOMAINS: 'includedDomains',
  LAST_SYNC: 'lastSync',
  VERSION: 'version',
  ENCRYPTED_KEYS: 'encryptedKeys',
} as const;

type StorageKey = typeof STORAGE_KEYS[keyof typeof STORAGE_KEYS];

// Encryption key derived from extension ID + user salt
//
// SECURITY BOUNDARY (honest limits of this design):
// - Protects against: plaintext greps of disk, keys leaking into
//   exportStorage()/importStorage() backups, casual screen-share exposure.
// - Does NOT protect against: local malware with disk access to the
//   chrome.storage.local LevelDB, because the derivation input includes the
//   publicly-known extension ID. Browser extension platforms provide no true
//   hardware-backed secret; this is inherent, not fixable in-code.
// - Keys are NEVER included in exportStorage()/importStorage() — re-enter
//   them after importing a backup.
let encryptionKey: CryptoKey | null = null;
let userSalt: string | null = null;

async function getEncryptionKey(): Promise<CryptoKey> {
  if (encryptionKey) return encryptionKey;
  
  const extensionId = chrome.runtime.id;
  const salt = userSalt || extensionId;
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(extensionId + salt),
    { name: 'PBKDF2' },
    false,
    ['deriveKey']
  );
  
  encryptionKey = await crypto.subtle.deriveKey(
    {
      name: 'PBKDF2',
      salt: new TextEncoder().encode(salt),
      iterations: 100000,
      hash: 'SHA-256',
    },
    keyMaterial,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
  
  return encryptionKey;
}

async function encrypt(data: string): Promise<string> {
  const key = await getEncryptionKey();
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encoded = new TextEncoder().encode(data);
  const encrypted = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv },
    key,
    encoded
  );
  const combined = new Uint8Array(iv.length + encrypted.byteLength);
  combined.set(iv);
  combined.set(new Uint8Array(encrypted), iv.length);
  return btoa(String.fromCharCode(...combined));
}

async function decrypt(encryptedData: string): Promise<string> {
  const key = await getEncryptionKey();
  const combined = Uint8Array.from(atob(encryptedData), c => c.charCodeAt(0));
  const iv = combined.slice(0, 12);
  const data = combined.slice(12);
  const decrypted = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv },
    key,
    data
  );
  return new TextDecoder().decode(decrypted);
}

// Generic storage functions
async function get<T>(key: StorageKey, defaultValue: T): Promise<T> {
  return new Promise((resolve) => {
    chrome.storage.local.get(key, (result) => {
      resolve(result[key] ?? defaultValue);
    });
  });
}

async function set(key: StorageKey, value: unknown): Promise<void> {
  return new Promise((resolve, reject) => {
    chrome.storage.local.set({ [key]: value }, () => {
      if (chrome.runtime.lastError) {
        reject(new Error(chrome.runtime.lastError.message));
      } else {
        resolve();
      }
    });
  });
}

export async function removeKey(key: StorageKey): Promise<void> {
  return new Promise((resolve, reject) => {
    chrome.storage.local.remove(key, () => {
      if (chrome.runtime.lastError) {
        reject(new Error(chrome.runtime.lastError.message));
      } else {
        resolve();
      }
    });
  });
}

export async function clearAll(): Promise<void> {
  return new Promise((resolve, reject) => {
    chrome.storage.local.clear(() => {
      if (chrome.runtime.lastError) {
        reject(new Error(chrome.runtime.lastError.message));
      } else {
        resolve();
      }
    });
  });
}

// Encrypted storage for sensitive data (API keys)
async function setEncrypted(key: string, value: string): Promise<void> {
  const encrypted = await encrypt(value);
  const encryptedKeys = await get<Record<string, string>>(STORAGE_KEYS.ENCRYPTED_KEYS, {});
  encryptedKeys[key] = encrypted;
  await set(STORAGE_KEYS.ENCRYPTED_KEYS, encryptedKeys);
}

async function getEncrypted(key: string): Promise<string | null> {
  const encryptedKeys = await get<Record<string, string>>(STORAGE_KEYS.ENCRYPTED_KEYS, {});
  const encrypted = encryptedKeys[key];
  if (!encrypted) return null;
  try {
    return await decrypt(encrypted);
  } catch {
    return null;
  }
}

async function removeEncrypted(key: string): Promise<void> {
  const encryptedKeys = await get<Record<string, string>>(STORAGE_KEYS.ENCRYPTED_KEYS, {});
  delete encryptedKeys[key];
  await set(STORAGE_KEYS.ENCRYPTED_KEYS, encryptedKeys);
}

// User management
export async function getUser(): Promise<User | null> {
  return get(STORAGE_KEYS.USER, null);
}

export async function setUser(user: User | null): Promise<void> {
  if (user) {
    userSalt = user.id;
    encryptionKey = null; // Reset encryption key for new user
  }
  await set(STORAGE_KEYS.USER, user);
}

export async function updateUser(updates: Partial<User>): Promise<User | null> {
  const user = await getUser();
  if (!user) return null;
  const updated = { ...user, ...updates, lastActiveAt: Date.now() };
  await setUser(updated);
  return updated;
}

// Preferences
export async function getPreferences(): Promise<UserPreferences> {
  const stored = await get(STORAGE_KEYS.PREFERENCES, DEFAULT_PREFERENCES);
  return sanitizePreferences(stored);
}

/**
 * 舊設定收斂（2026-12 引擎精簡：移除 DeepL/OpenAI/Anthropic/彩雲/火山、新增
 * NVIDIA、內建 Custom 模板移出清單）。舊的 defaultEngine/fallbackEngines/
 * videoEngine 可能指向已不存在的引擎——設定頁 select 找不到項目會存成空值、
 * 弄壞後續翻譯；舊 user-* profile 的 openai/anthropic 協定併映射為
 * OpenAI 相容（custom）。讀取出口一律回落安全值；不改寫 storage 內的原值。
 */
function sanitizePreferences(prefs: UserPreferences): UserPreferences {
  const available = new Set(availableEngines(prefs).map(engine => engine.id));
  let next = prefs;
  if (!available.has(prefs.defaultEngine)) next = { ...next, defaultEngine: 'google' };
  const fallback = (next.fallbackEngines ?? []).filter(id => available.has(id));
  if (fallback.length !== (next.fallbackEngines?.length ?? 0)) next = { ...next, fallbackEngines: fallback };
  if (next.videoEngine && next.videoEngine !== 'local' && !available.has(next.videoEngine)) {
    next = { ...next, videoEngine: 'local' };
  }
  const profiles = next.customEngines;
  if (profiles?.some(p => p.protocol !== 'gemini' && p.protocol !== 'custom')) {
    next = { ...next, customEngines: profiles.map(p =>
      p.protocol === 'gemini' || p.protocol === 'custom' ? p : { ...p, protocol: 'custom' }) };
  }
  return next;
}

export async function setPreferences(prefs: UserPreferences): Promise<void> {
  await set(STORAGE_KEYS.PREFERENCES, prefs);
}

export async function updatePreferences(updates: Partial<UserPreferences>): Promise<UserPreferences> {
  const prefs = await getPreferences();
  const updated = { ...prefs, ...updates };
  await setPreferences(updated);
  return updated;
}

// Glossaries
export async function getGlossaries(): Promise<Glossary[]> {
  return get(STORAGE_KEYS.GLOSSARIES, []);
}

export async function setGlossaries(glossaries: Glossary[]): Promise<void> {
  await set(STORAGE_KEYS.GLOSSARIES, glossaries);
}

export async function addGlossary(glossary: Glossary): Promise<void> {
  const glossaries = await getGlossaries();
  glossaries.push(glossary);
  await setGlossaries(glossaries);
}

export async function updateGlossary(id: string, updates: Partial<Glossary>): Promise<Glossary | null> {
  const glossaries = await getGlossaries();
  const index = glossaries.findIndex(g => g.id === id);
  if (index === -1) return null;
  glossaries[index] = { ...glossaries[index], ...updates, updatedAt: Date.now() };
  await setGlossaries(glossaries);
  return glossaries[index];
}

export async function deleteGlossary(id: string): Promise<boolean> {
  const glossaries = await getGlossaries();
  const filtered = glossaries.filter(g => g.id !== id);
  if (filtered.length === glossaries.length) return false;
  await setGlossaries(filtered);
  return true;
}

export async function getGlossary(id: string): Promise<Glossary | null> {
  const glossaries = await getGlossaries();
  return glossaries.find(g => g.id === id) || null;
}

// Translation History
export async function getHistory(limit = 100): Promise<TranslationHistoryEntry[]> {
  const history = await get<TranslationHistoryEntry[]>(STORAGE_KEYS.HISTORY, []);
  return history.slice(0, limit);
}

export async function addHistoryEntry(entry: TranslationHistoryEntry): Promise<void> {
  const history = await get<TranslationHistoryEntry[]>(STORAGE_KEYS.HISTORY, []);
  history.unshift(entry);
  // Keep max 1000 entries
  if (history.length > 1000) history.length = 1000;
  await set(STORAGE_KEYS.HISTORY, history);
}

export async function clearHistory(): Promise<void> {
  await set(STORAGE_KEYS.HISTORY, []);
}

// Engine Usage Stats
export async function getEngineUsage(): Promise<Record<EngineId, UsageStats>> {
  return get(STORAGE_KEYS.ENGINE_USAGE, {} as Record<EngineId, UsageStats>);
}

export async function incrementEngineUsage(engine: EngineId, characters: number): Promise<void> {
  const usage = await getEngineUsage();
  const current = usage[engine] || { characters: 0, requests: 0, errors: 0, lastUsed: 0 };
  usage[engine] = {
    characters: current.characters + characters,
    requests: current.requests + 1,
    errors: current.errors,
    lastUsed: Date.now(),
  };
  await set(STORAGE_KEYS.ENGINE_USAGE, usage);
}

export async function incrementEngineError(engine: EngineId): Promise<void> {
  const usage = await getEngineUsage();
  const current = usage[engine] || { characters: 0, requests: 0, errors: 0, lastUsed: 0 };
  usage[engine] = { ...current, errors: current.errors + 1 };
  await set(STORAGE_KEYS.ENGINE_USAGE, usage);
}

// Custom Prompts
export async function getCustomPrompts(): Promise<CustomPrompt[]> {
  return get(STORAGE_KEYS.CUSTOM_PROMPTS, []);
}

export async function setCustomPrompts(prompts: CustomPrompt[]): Promise<void> {
  await set(STORAGE_KEYS.CUSTOM_PROMPTS, prompts);
}

export async function addCustomPrompt(prompt: CustomPrompt): Promise<void> {
  const prompts = await getCustomPrompts();
  prompts.push(prompt);
  await setCustomPrompts(prompts);
}

export async function updateCustomPrompt(id: string, updates: Partial<CustomPrompt>): Promise<CustomPrompt | null> {
  const prompts = await getCustomPrompts();
  const index = prompts.findIndex(p => p.id === id);
  if (index === -1) return null;
  prompts[index] = { ...prompts[index], ...updates, updatedAt: Date.now() };
  await setCustomPrompts(prompts);
  return prompts[index];
}

export async function deleteCustomPrompt(id: string): Promise<boolean> {
  const prompts = await getCustomPrompts();
  const filtered = prompts.filter(p => p.id !== id);
  if (filtered.length === prompts.length) return false;
  await setCustomPrompts(filtered);
  return true;
}

// Domain lists
export async function getExcludedDomains(): Promise<string[]> {
  return get(STORAGE_KEYS.EXCLUDED_DOMAINS, []);
}

export async function setExcludedDomains(domains: string[]): Promise<void> {
  await set(STORAGE_KEYS.EXCLUDED_DOMAINS, domains);
}

export async function addExcludedDomain(domain: string): Promise<void> {
  const domains = await getExcludedDomains();
  if (!domains.includes(domain)) {
    domains.push(domain);
    await setExcludedDomains(domains);
  }
}

export async function removeExcludedDomain(domain: string): Promise<void> {
  const domains = await getExcludedDomains();
  const filtered = domains.filter(d => d !== domain);
  await setExcludedDomains(filtered);
}

export async function getIncludedDomains(): Promise<string[]> {
  return get(STORAGE_KEYS.INCLUDED_DOMAINS, []);
}

export async function setIncludedDomains(domains: string[]): Promise<void> {
  await set(STORAGE_KEYS.INCLUDED_DOMAINS, domains);
}

// API Keys (encrypted)
export async function setApiKey(engine: EngineId, key: string): Promise<void> {
  await setEncrypted(`apiKey_${engine}`, key);
}

export async function getApiKey(engine: EngineId): Promise<string | null> {
  return getEncrypted(`apiKey_${engine}`);
}

export async function removeApiKey(engine: EngineId): Promise<void> {
  await removeEncrypted(`apiKey_${engine}`);
}

export async function getAllApiKeys(): Promise<Record<EngineId, string | null>> {
  // 需要金鑰的引擎（2026-12 清單；一併補齊先前遺漏的 youdao）
  const engines: EngineId[] = ['gemini', 'youdao', 'nvidia', 'custom'];
  const result: Record<EngineId, string | null> = {} as Record<EngineId, string | null>;
  for (const engine of engines) {
    result[engine] = await getApiKey(engine);
  }
  return result;
}

// Sync
export async function getLastSync(): Promise<number> {
  return get(STORAGE_KEYS.LAST_SYNC, 0);
}

export async function setLastSync(timestamp: number): Promise<void> {
  await set(STORAGE_KEYS.LAST_SYNC, timestamp);
}

// Version & Migration
export async function getVersion(): Promise<number> {
  return get(STORAGE_KEYS.VERSION, 0);
}

export async function setVersion(version: number): Promise<void> {
  await set(STORAGE_KEYS.VERSION, version);
}

export async function migrateIfNeeded(): Promise<void> {
  const currentVersion = await getVersion();
  if (currentVersion < STORAGE_VERSION) {
    console.log(`Migrating storage from v${currentVersion} to v${STORAGE_VERSION}`);
    // Add migration logic here
    await setVersion(STORAGE_VERSION);
  }
}

// Full storage export/import (for backup/sync)
export async function exportStorage(): Promise<string> {
  const data: Partial<StorageSchema> = {
    user: await getUser(),
    preferences: await getPreferences(),
    glossaries: await getGlossaries(),
    translationHistory: await getHistory(1000),
    engineUsage: await getEngineUsage(),
    customPrompts: await getCustomPrompts(),
    excludedDomains: await getExcludedDomains(),
    includedDomains: await getIncludedDomains(),
    lastSync: await getLastSync(),
    version: STORAGE_VERSION,
  };
  return JSON.stringify(data, null, 2);
}

export async function importStorage(json: string): Promise<void> {
  try {
    const data = JSON.parse(json) as Partial<StorageSchema>;
    if (data.user) await setUser(data.user);
    if (data.preferences) await setPreferences(data.preferences);
    if (data.glossaries) await setGlossaries(data.glossaries);
    if (data.translationHistory) await set(STORAGE_KEYS.HISTORY, data.translationHistory);
    if (data.engineUsage) await set(STORAGE_KEYS.ENGINE_USAGE, data.engineUsage);
    if (data.customPrompts) await setCustomPrompts(data.customPrompts);
    if (data.excludedDomains) await setExcludedDomains(data.excludedDomains);
    if (data.includedDomains) await setIncludedDomains(data.includedDomains);
    if (data.lastSync) await setLastSync(data.lastSync);
    if (data.version) await setVersion(data.version);
  } catch (error) {
    throw new Error(`Import failed: ${error}`);
  }
}

// Initialize
export async function initStorage(): Promise<void> {
  await migrateIfNeeded();
  
  // Listen for storage changes
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local') {
      // Notify other parts of the extension
      chrome.runtime.sendMessage({
        type: 'STORAGE_CHANGED',
        changes: Object.keys(changes),
      }).catch(() => {}); // Ignore if no listener
    }
  });
}

// Import default preferences
import { DEFAULT_PREFERENCES } from '../types';
import { availableEngines } from '../engine-settings';