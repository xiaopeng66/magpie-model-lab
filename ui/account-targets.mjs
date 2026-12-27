import { accountLabel, normalizeAccount } from '../lib/targets.mjs';

export function createAccountTargets({ document, api, openDrawer, closeDrawer, footer, onChange = () => {} }) {
  const bindings = new Map(), capabilities = new Map(); let supported = false, generation = 0;
  const loadAccounts = model => api('api/accounts?provider=' + encodeURIComponent(model.provider) + '&model=' + encodeURIComponent(model.id));
  const routeMap = result => new Map((result.accounts || []).filter(item => item.enabled !== false && item.available !== false && result.capabilities?.pinned !== false)
    .map(item => [item.id, item.routes || { gateway: true }]));
  const node = (tag, text) => { const element = document.createElement(tag); if (text !== undefined) element.textContent = text; return element; };
  const button = (label, action) => { const element = node('button', label); element.type = 'button'; element.addEventListener('click', action); return element; };
  const read = id => structuredClone(bindings.get(id) || [{ mode: 'auto' }]);
  async function open(model, origin, { initial, onApply } = {}) {
    const content = openDrawer('选择账号', origin, 'compact', () => { generation++; origin?.setAttribute('aria-expanded', 'false'); }), version = ++generation;
    origin?.setAttribute('aria-expanded', 'true'); content.classList.add('phase-tool-content');
    const picked = new Map((initial || read(model.id)).map(account => [account.mode === 'auto' ? '' : account.id, account]));
    const controls = new Map(), available = new Map(); let loading = false, saving = false, loadFailed = false, routes;
    const list = node('div'), feedback = node('p'); list.className = 'phase-account-list'; feedback.className = 'help'; feedback.setAttribute('role', 'status');
    feedback.setAttribute('tabindex', '-1');
    const warning = node('p'); warning.className = 'help'; warning.setAttribute('role', 'status'); warning.hidden = true;
    const explanation = node('p', '勾选多个固定账号，可对比同一模型。'); explanation.className = 'help';
    const selection = node('div'), selectLabel = node('label'), selectAll = node('input'), selectionCount = node('span');
    selection.className = 'phase-account-selection'; selectLabel.className = 'check-row phase-account-select-all';
    selectAll.type = 'checkbox'; selectAll.setAttribute('aria-label', '全选可用账号'); selectAll.disabled = true;
    selectionCount.className = 'help'; selectionCount.setAttribute('role', 'status'); selectionCount.setAttribute('aria-atomic', 'true');
    selectLabel.append(selectAll, node('span', '全选可用账号')); selection.append(selectLabel);
    content.append(node('h3', model.name || model.id), explanation, selection, warning, list, feedback);
    const updateSelection = () => {
      const count = [...picked.keys()].filter(id => id && available.has(id)).length;
      selectAll.checked = available.size > 0 && count === available.size;
      selectAll.indeterminate = count > 0 && count < available.size;
      const busy = loading || saving;
      selectAll.disabled = busy || !available.size;
      apply.disabled = busy || loadFailed || !picked.size;
      if (refresh.disabled !== busy) {
        refresh.disabled = busy;
        for (const [id, control] of controls) if (!id || available.has(id)) control.disabled = busy;
      }
      if (!loading) selectionCount.textContent = loadFailed ? '' : `已选 ${count} / 可选 ${available.size} 个固定账号${picked.has('') ? ' · 自动分配' : ''}`;
    };
    selectAll.addEventListener('change', () => {
      if (selectAll.disabled || version !== generation) return;
      if (selectAll.checked) { picked.clear(); for (const [id, account] of available) picked.set(id, account); }
      else for (const id of [...picked.keys()]) if (id) picked.delete(id);
      for (const [id, control] of controls) control.checked = picked.has(id);
      updateSelection();
    });
    const apply = button('确认账号选择', async () => {
      if (apply.disabled || loading || version !== generation) return;
      try {
        const accounts = [...picked.values()].map(normalizeAccount);
        if (!accounts.length) { feedback.textContent = '请至少选择自动分配或一个账号'; return; }
        if (onApply) {
          feedback.textContent = '正在核对并保存账号目标…';
          if (document.activeElement === apply) feedback.focus();
        }
        saving = true; updateSelection();
        let nextOrigin;
        if (onApply) {
          const result = await onApply(accounts);
          if (version !== generation) return;
          if (result?.remaining) {
            picked.clear();
            for (const account of result.remaining) picked.set(account.id || '', account);
            for (const [id, control] of controls) control.checked = picked.has(id);
            feedback.textContent = result.message;
            return;
          }
        } else {
          bindings.set(model.id, accounts); capabilities.set(model.id, routes); nextOrigin = onChange(model.id);
        }
        if (version === generation) {
          closeDrawer();
          if (nextOrigin?.isConnected && !nextOrigin.disabled) {
            nextOrigin.focus({ preventScroll: true });
            if (document.activeElement === nextOrigin) nextOrigin.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
          }
        }
      }
      catch (error) { if (version === generation) feedback.textContent = error.message; }
      finally {
        saving = false;
        if (version === generation) {
          updateSelection();
          if (document.activeElement === feedback) feedback.scrollIntoView({ block: 'nearest' });
        }
      }
    }); apply.className = 'primary'; footer().append(button('取消', closeDrawer), apply);
    const row = (account, name, disabled = false, state = '', descriptor = {}) => {
      const label = node('label'), input = node('input'); label.className = 'check-row phase-account-option'; input.type = 'checkbox'; input.checked = picked.has(account.mode === 'auto' ? '' : account.id); input.disabled = disabled;
      if (account.id) input.dataset.accountId = account.id;
      const key = account.id || ''; controls.set(key, input);
      if (key && !disabled) available.set(key, account);
      const keyDescription = descriptor.kind === 'key' ? `API Key · ${descriptor.primary ? '主 Key' : '附加 Key'} · ${descriptor.keyPrefix || '…'}${descriptor.disambiguate ? ' · 指纹 ' + descriptor.id.slice(4, 14) : ''}` : '';
      input.setAttribute('aria-label', keyDescription ? name + ' · ' + keyDescription : name); input.addEventListener('change', () => {
        if (input.disabled || version !== generation) return;
        if (input.checked) {
          if (!key) { for (const [id, other] of controls) if (id) other.checked = false; picked.clear(); }
          else { picked.delete(''); if (controls.get('')) controls.get('').checked = false; }
          picked.set(key, account);
        } else picked.delete(key);
        updateSelection();
      });
      const identity = node('span'), title = node('span', name), detail = node('span', account.mode === 'auto' ? '直连优先匹配模型范围，网关由 Magpie 分配' : keyDescription || account.id);
      identity.className = 'phase-account-identity'; title.className = 'phase-account-name'; title.title = name; detail.className = 'phase-account-meta' + (keyDescription ? ' phase-account-key-meta' : ''); detail.title = keyDescription || account.id || '';
      identity.append(title, detail);
      if (disabled && descriptor.unavailableReason) {
        const reason = node('span', descriptor.unavailableReason); reason.className = 'phase-account-reason'; reason.id = `phase-account-reason-${version}-${controls.size}`;
        input.setAttribute('aria-describedby', reason.id); identity.append(reason);
      }
      label.append(input, identity);
      if (state) { const badge = node('span', state); badge.className = 'phase-account-state'; label.append(badge); }
      list.append(label);
    };
    const load = async () => {
      if (loading || saving || version !== generation) return;
      const restoreFocus = document.activeElement === refresh;
      loading = true; list.setAttribute('aria-busy', 'true'); feedback.textContent = '正在读取账号…';
      warning.hidden = true; warning.textContent = '';
      if (restoreFocus) feedback.focus();
      updateSelection();
      try {
        const result = await loadAccounts(model); if (version !== generation) return;
        routes = routeMap(result);
        loadFailed = false; list.replaceChildren(); controls.clear(); available.clear(); row({ mode: 'auto' }, '自动分配'); const candidates = result.accounts || [];
        const labelKey = account => JSON.stringify([Boolean(account.primary), account.keyPrefix || '…']);
        const labels = new Set(), repeated = new Set();
        for (const account of candidates.filter(item => item.kind === 'key')) { const key = labelKey(account); if (labels.has(key)) repeated.add(key); labels.add(key); }
        for (const account of candidates) {
          const unavailable = account.enabled === false || account.available === false || result.capabilities?.pinned === false;
          if (unavailable) picked.delete(account.id);
          const target = { mode: 'pinned', id: account.id, ...(account.name ? { name: account.name } : {}) };
          if (!unavailable && picked.has(account.id)) picked.set(account.id, target);
          const state = unavailable ? '不可用' : account.routes?.outsideModelList ? '仅直连' : '';
          row(target, account.name || account.id, unavailable, state, { ...account, disambiguate: repeated.has(labelKey(account)) });
        }
        for (const id of picked.keys()) if (id && !available.has(id)) picked.delete(id);
        const status = result.capabilities?.pinned === false ? result.capabilities.reason || '宿主未确认固定账号路由能力' : candidates.length ? '实际使用的账号以测试结果为准。' : '此供应商暂无可显示的账号，可保留自动分配。';
        warning.textContent = result.warning || ''; warning.hidden = !result.warning;
        feedback.textContent = status;
      } catch (error) { if (version !== generation) return; loadFailed = true; list.replaceChildren(); controls.clear(); available.clear(); feedback.textContent = `${error.message}。请刷新账号后再确认。`; }
      finally {
        loading = false;
        if (version === generation) {
          updateSelection(); list.setAttribute('aria-busy', 'false');
          if (restoreFocus && document.activeElement === feedback) refresh.focus();
        }
      }
    };
    const refresh = button('刷新账号', load); selection.append(refresh, selectionCount); await load();
  }
  return { load(value) { supported = value === true; }, get supported() { return supported; }, read, open,
    label(id) {
      const accounts = bindings.get(id);
      if (!accounts || accounts[0].mode === 'auto') return { value: '自动分配' };
      if (accounts.length > 1) return { value: `${accounts.length} 个固定账号` };
      const [account] = accounts, value = accountLabel(account);
      return /^key:[a-f0-9]{64}$/.test(account.id) ? { value, name: account.name || 'API Key', fingerprint: account.id.slice(4, 14) } : { value };
    },
    routes(model, account) { return account.mode === 'auto' ? model.routes : capabilities.get(model.id)?.get(account.id) ?? { gateway: false }; },
    async refresh(models) {
      for (const [id, accounts] of [...bindings]) {
        const model = models.get(id);
        if (!model || !accounts.some(account => account.mode === 'pinned')) continue;
        const result = await loadAccounts(model);
        if (bindings.get(id) === accounts) capabilities.set(id, routeMap(result));
      }
    },
    remove(id) { bindings.delete(id); capabilities.delete(id); }, clear() { bindings.clear(); capabilities.clear(); },
    targets(selected, legacyAccounts) { return [...selected].flatMap(([modelId, effort]) => (bindings.get(modelId) || (legacyAccounts?.get(modelId) ? [{ mode: 'pinned', id: legacyAccounts.get(modelId) }] : [{ mode: 'auto' }])).map(account => ({ modelId, effort, account: structuredClone(account) }))); },
  };
}
