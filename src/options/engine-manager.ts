import { ENGINE_CONFIGS, NVIDIA_MODELS, NVIDIA_DEFAULT_MODEL, type EngineId, type UserPreferences } from '../shared/types';
import { availableEngines, translationBatchSize } from '../shared/engine-settings';
import { escapeHtml } from '../shared/utils';

function isHttpUrl(value: string): boolean {
  try {
    return ['http:', 'https:'].includes(new URL(value).protocol);
  } catch {
    return false;
  }
}

export function renderEngineManager(
  prefs: UserPreferences,
  send: <T = unknown>(type: string, payload?: unknown) => Promise<T>,
  changed: (prefs: UserPreferences) => void,
  toast: (message: string, type?: 'success' | 'error') => void,
): void {
  const list = document.getElementById('engine-key-list')!;
  list.replaceChildren();
  const toolbar = document.createElement('div');
  toolbar.className = 'engine-toolbar';
  const add = document.createElement('button');
  add.type = 'button';
  add.className = 'btn btn-primary';
  add.textContent = '＋ 新增翻譯引擎';
  toolbar.append(add);
  const restore = document.createElement('button');
  restore.type = 'button';
  restore.className = 'btn btn-secondary';
  restore.textContent = '恢復內建引擎';
  restore.hidden = !prefs.hiddenEngines?.length;
  toolbar.append(restore);
  list.append(toolbar);

  async function persist(next: UserPreferences) {
    await send('UPDATE_PREFERENCES', next);
    changed(next);
  }
  restore.onclick = async () => {
    try { await persist({ ...prefs, hiddenEngines: [] }); }
    catch (e) { toast(String(e), 'error'); }
  };
  add.onclick = () => {
    add.disabled = true;
    editor(`user-${crypto.randomUUID()}`, true);
  };
  for (const engine of availableEngines(prefs)) editor(engine.id, false);

  function editor(id: EngineId, fresh: boolean) {
    const profile = prefs.customEngines?.find(p => p.id === id);
    const builtin = ENGINE_CONFIGS[id];
    const config = prefs.engineConfigs?.[id] ?? {};
    const form = document.createElement('form');
    form.className = 'engine-editor';
    form.dataset.engine = id;
    const name = profile?.name || config.displayName || builtin?.displayName || '我的 AI 翻譯';
    // openai/anthropic 內建引擎已移除，對應協議選項一併收回。
    const protocolOptions: Array<'custom' | 'gemini' | string> = [
      'custom', 'gemini',
      ...(builtin && !['custom', 'gemini'].includes(id) ? [id] : []),
    ];
    const formatField = fresh || profile
      ? `<label>API 格式<select name="protocol">
          ${protocolOptions.map(p =>
            `<option value="${p}" ${p === (profile?.protocol || builtin?.id || 'custom') ? 'selected' : ''}>${p === 'custom' ? 'OpenAI 相容 API' : escapeHtml(ENGINE_CONFIGS[p as EngineId].displayName)}</option>`).join('')}
        </select></label>`
      : `<label>引擎類型<input value="${escapeHtml(builtin ? `內建 · ${builtin.name}` : '自訂')}" readonly></label>`;
    // NVIDIA 內建引擎：模型為下拉選單（Riva Translate 兩顆），其餘引擎自由輸入。
    const modelField = id === 'nvidia'
      ? `<label>模型<select name="model">${NVIDIA_MODELS.map(m =>
          `<option value="${m}"${m === (config.model || NVIDIA_DEFAULT_MODEL) ? ' selected' : ''}>${m}</option>`).join('')}</select></label>`
      : `<label>模型<input name="model" placeholder="例如 gpt-4o-mini" value="${escapeHtml(config.model ?? '')}"></label>`;
    form.innerHTML = `
      <div class="engine-editor-heading"><strong>${escapeHtml(fresh ? '新增翻譯引擎' : name)}</strong>
      <span class="key-status">載入金鑰狀態…</span></div>
      <div class="engine-editor-grid">
        <label>名稱<input name="name" required maxlength="80" value="${escapeHtml(name)}"></label>
        ${formatField}
        <label class="engine-wide">API Endpoint（完整網址）<input name="endpoint" type="url" placeholder="留空使用官方預設" value="${escapeHtml(config.endpoint ?? '')}"></label>
        ${modelField}
        <label>每批翻譯段數<input name="batchSize" type="number" min="1" max="50" step="1" required value="${translationBatchSize(config.batchSize)}"></label>
        <label class="engine-wide">API Key<input name="key" type="password" autocomplete="new-password" placeholder="留空保留現有金鑰"></label>
      </div>
      <p class="hint">每批 1–50 段，預設 8 段。Google 逐段送出，此數字等於同時請求數（最多 20）；AI 引擎則是一次請求包含的段數。段落不是畫面換行。</p>
      <div class="engine-toolbar">
        <button type="submit" class="btn btn-primary">${fresh ? '新增' : '儲存修改'}</button>
        <button type="button" class="btn btn-secondary test-engine"${fresh ? ' disabled title="請先新增引擎"' : ' title="使用已儲存的設定送出一段測試譯文"'}>測試連線</button>
        <button type="button" class="btn btn-secondary clear-key">清除 API Key</button>
        <button type="button" class="btn btn-secondary delete-engine">${fresh ? '取消' : '刪除引擎'}</button>
      </div>`;
    list.append(form);
    const status = form.querySelector('.key-status')!;
    if (fresh) status.textContent = '尚未新增';
    else void send<{ hasKey: boolean }>('GET_API_KEY', { engine: id })
      .then(r => { status.textContent = r.hasKey ? '已設定金鑰' : builtin?.requiresApiKey === false ? '免金鑰' : '未設定金鑰'; })
      .catch(() => { status.textContent = '無法讀取金鑰狀態'; });
    const buttons = () => Array.from(form.querySelectorAll('button'));
    const testBtn = form.querySelector('.test-engine') as HTMLButtonElement;
    const busy = (value: boolean) => buttons().forEach(b => { b.disabled = value || (b === testBtn && fresh); });
    let dirty = false;
    form.addEventListener('input', () => { dirty = true; });
    testBtn.onclick = async () => {
      if (dirty) { toast('請先按「儲存修改」，再用已儲存的設定測試', 'error'); return; }
      busy(true);
      try {
        const result = await send<{ preview: string }>('TEST_ENGINE', { engine: id });
        toast(`連線成功：${result.preview}`, 'success');
      } catch (error) {
        toast(`連線失敗：${(error as Error).message}`, 'error');
      } finally {
        busy(false);
      }
    };
    form.onsubmit = async event => {
      event.preventDefault();
      if (!form.reportValidity()) return;
      const data = new FormData(form);
      const field = (key: string) => String(data.get(key) ?? '').trim();
      const protocol = fresh ? field('protocol') : (profile?.protocol || id);
      const endpoint = field('endpoint');
      if (!field('name')) { toast('請輸入引擎名稱', 'error'); return; }
      if (endpoint && !isHttpUrl(endpoint)) {
        toast('Endpoint 必須是完整的 HTTP 或 HTTPS 網址', 'error'); return;
      }
      if (protocol === 'custom' && !endpoint) { toast('OpenAI 相容 API 必須填入 Endpoint', 'error'); return; }
      busy(true);
      try {
        const next = { ...prefs, engineConfigs: { ...prefs.engineConfigs, [id]: {
          ...config, displayName: field('name'), endpoint: endpoint || undefined,
          model: field('model') || undefined, batchSize: Number(field('batchSize')),
        } } };
        if (fresh || profile) {
          // profile 協議僅限 gemini/custom（openai/anthropic 內建已移除）；
          // 舊資料或異常值一律回退為 custom。
          next.customEngines = [...(prefs.customEngines ?? []).filter(p => p.id !== id),
            { id: id as `user-${string}`, name: field('name'), protocol: protocol === 'gemini' ? 'gemini' : 'custom' }];
        }
        if (field('key')) await send('SAVE_API_KEY', { engine: id, apiKey: field('key') });
        await persist(next);
        toast('翻譯引擎已儲存');
      } catch (e) { toast(`儲存失敗：${String(e)}`, 'error'); busy(false); }
    };
    (form.querySelector('.clear-key') as HTMLButtonElement).onclick = async () => {
      busy(true);
      try {
        await send('SAVE_API_KEY', { engine: id });
        (form.elements.namedItem('key') as HTMLInputElement).value = '';
        status.textContent = '未設定金鑰';
        toast('API Key 已清除');
      } catch (e) { toast(String(e), 'error'); }
      finally { busy(false); }
    };
    (form.querySelector('.delete-engine') as HTMLButtonElement).onclick = async () => {
      if (fresh) { form.remove(); add.disabled = false; return; }
      if (!confirm(`刪除「${name}」及其 API Key？`)) return;
      busy(true);
      try {
        const next = { ...prefs, engineConfigs: { ...prefs.engineConfigs },
          customEngines: (prefs.customEngines ?? []).filter(p => p.id !== id),
          hiddenEngines: builtin ? [...(prefs.hiddenEngines ?? []), id] : prefs.hiddenEngines,
          fallbackEngines: prefs.fallbackEngines.filter(e => e !== id),
        };
        delete next.engineConfigs[id];
        const remaining = availableEngines(next);
        if (!remaining.length) throw new Error('至少需要保留一個翻譯引擎');
        if (next.defaultEngine === id) next.defaultEngine = remaining[0].id;
        await send('SAVE_API_KEY', { engine: id });
        await persist(next);
        toast('翻譯引擎已刪除');
      } catch (e) { toast(String(e), 'error'); busy(false); }
    };
  }
}
