/**
 * Entitlements & Usage Module
 *
 * ★ 現況：所有功能直接開放，無付費牆、無帳號、無任何網路連線。
 *   本模組只做兩件事：
 *   1) 權限 API（恆為「開放」）— 其餘模組透過這些 API 判定，未來若要
 *      重新啟用付費牆，只需在此檔回復真實判斷，其他模組零改動。
 *   2) 每日用量統計（僅供 UI 顯示，無額度限制）。
 */

import type { SubscriptionTier, EngineId } from '../types';

// ============ Usage Limits ============

export interface UsageLimits {
  dailyCharacters: number;        // -1 = unlimited
  glossaryEntries: number;
  historyEntries: number;
  pdfPagesPerMonth: number;
  subtitleMinutesPerMonth: number;
  epubChaptersPerMonth: number;
  customPrompts: number;
}

const UNLIMITED: UsageLimits = {
  dailyCharacters: -1,
  glossaryEntries: -1,
  historyEntries: -1,
  pdfPagesPerMonth: -1,
  subtitleMinutesPerMonth: -1,
  epubChaptersPerMonth: -1,
  customPrompts: -1,
};

// ============ Tier / Feature API ============

export async function getCurrentTier(): Promise<SubscriptionTier> {
  return 'pro';
}

export async function isPro(): Promise<boolean> {
  return true;
}

export async function isPaidTier(): Promise<boolean> {
  return true;
}

export async function hasFeature(_feature: string): Promise<boolean> {
  return true;
}

export async function requireFeature(_feature: string): Promise<void> {
  // 全功能開放
}

export async function hasPremiumEngine(_engineId: EngineId): Promise<boolean> {
  return true;
}

export async function getLimits(): Promise<UsageLimits> {
  return UNLIMITED;
}

export async function checkLimit(
  _limitKey: keyof UsageLimits,
  usedAmount: number
): Promise<{ allowed: boolean; limit: number; used: number }> {
  return { allowed: true, limit: Infinity, used: usedAmount };
}

// ============ Daily Usage Tracking ============

interface DailyUsage {
  date: string; // YYYY-MM-DD
  characters: number;
  pdfPages: number;
  subtitleMinutes: number;
  epubChapters: number;
}

const USAGE_KEY = 'daily_usage';

async function getDailyUsage(): Promise<DailyUsage> {
  const today = new Date().toISOString().slice(0, 10);
  return new Promise((resolve) => {
    chrome.storage.local.get(USAGE_KEY, (result) => {
      const usage = result[USAGE_KEY] as DailyUsage | undefined;
      if (usage && usage.date === today) {
        resolve(usage);
      } else {
        resolve({ date: today, characters: 0, pdfPages: 0, subtitleMinutes: 0, epubChapters: 0 });
      }
    });
  });
}

async function updateDailyUsage(updates: Partial<DailyUsage>): Promise<void> {
  const usage = await getDailyUsage();
  const updated = { ...usage, ...updates };
  return new Promise((resolve) => {
    chrome.storage.local.set({ [USAGE_KEY]: updated }, resolve);
  });
}

export async function recordCharacterUsage(characters: number): Promise<void> {
  const usage = await getDailyUsage();
  await updateDailyUsage({ characters: usage.characters + characters });
}

export async function recordPdfPageUsage(pages: number): Promise<void> {
  const usage = await getDailyUsage();
  await updateDailyUsage({ pdfPages: usage.pdfPages + pages });
}

export async function recordSubtitleUsage(minutes: number): Promise<void> {
  const usage = await getDailyUsage();
  await updateDailyUsage({ subtitleMinutes: usage.subtitleMinutes + minutes });
}

export async function recordEpubChapterUsage(chapters: number): Promise<void> {
  const usage = await getDailyUsage();
  await updateDailyUsage({ epubChapters: usage.epubChapters + chapters });
}

export async function getTodayUsage(): Promise<DailyUsage> {
  return getDailyUsage();
}

// ============ Init ============

export async function initSubscription(): Promise<void> {
  // 本擴充功能完全離線運作：清除歷史版本可能留下的更新鬧鐘。
  try {
    await chrome.alarms.clear('refreshEntitlements');
  } catch {
    // ignore
  }
}