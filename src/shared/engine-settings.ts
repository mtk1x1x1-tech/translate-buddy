import { ENGINE_CONFIGS, type EngineId, type UserPreferences } from './types';

export function availableEngines(prefs: Partial<UserPreferences>) {
  const custom = (prefs.customEngines ?? []).map(profile => ({
    ...ENGINE_CONFIGS[profile.protocol],
    id: profile.id as EngineId,
    displayName: profile.name,
    // 自訂引擎（LM Studio / Ollama 等）金鑰為選填 —— 不要在側邊欄
    // 顯示「需要 API Key」；真的缺金鑰時，引擎會回報具體錯誤。
    requiresApiKey: false,
  }));
  // 內建「自定義 API」模板不進清單（2026-12 引擎精簡）：使用者透過「新增翻譯引擎」
  // 加入 OpenAI 相容／Gemini 引擎（user-* profiles），built-in custom 僅保留協議機制。
  return [...Object.values(ENGINE_CONFIGS)
    .filter(engine => engine.id !== 'custom')
    .map(engine => ({
      ...engine, displayName: prefs.engineConfigs?.[engine.id]?.displayName || engine.displayName,
    })), ...custom]
    .filter(engine => !(prefs.hiddenEngines ?? []).includes(engine.id));
}

export function translationBatchSize(value: unknown): number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 50 ? value : 8;
}
