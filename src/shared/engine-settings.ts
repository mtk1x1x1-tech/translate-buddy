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
  return [...Object.values(ENGINE_CONFIGS).map(engine => ({
    ...engine, displayName: prefs.engineConfigs?.[engine.id]?.displayName || engine.displayName,
  })), ...custom]
    .filter(engine => !(prefs.hiddenEngines ?? []).includes(engine.id));
}

export function translationBatchSize(value: unknown): number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 50 ? value : 8;
}
