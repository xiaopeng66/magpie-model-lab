export function createRunNotes({ document, api, read, apply, drafts = new Map() }) {
  const node = (tag, text) => { const out = document.createElement(tag); if (text !== undefined) out.textContent = text; return out; };
  let editorGeneration = 0;
  return { open(id) {
    const generation = ++editorGeneration, ownsEditor = () => generation === editorGeneration;
    const initial = read(id), previousDraft = drafts.get(id), draft = previousDraft ? { ...previousDraft } : null, entry = node('div'), add = node('button', '添加备注'), root = node('section'), note = node('textarea'), status = node('p'), current = node('p'), actions = node('div'), save = node('button', '保存备注'), refresh = node('button', '读取当前备注并保留草稿');
    let cachedDraft = draft;
    // A reopened editor owns a separate cache entry even when its text is unchanged.
    if (draft) drafts.set(id, draft);
    root.className = 'run-notes'; root.setAttribute('aria-label', '记录备注'); note.rows = 4; note.maxLength = 4000; note.setAttribute('aria-label', '记录备注'); note.placeholder = '在这里填写此记录的备注';
    entry.className = 'run-notes-entry'; add.className = 'add-run-note quiet'; add.type = 'button'; entry.append(add, root);
    note.value = draft?.note ?? initial.annotation?.note ?? '';
    const field = (label, input) => { const row = node('label'); row.className = 'editor-field'; row.append(node('span', label), input); return row; };
    const revisionOf = (value, fallback = 0) => value.runRevision ?? value.annotation?.revision ?? fallback;
    let expected = draft?.expected ?? revisionOf(initial), observedRevision = revisionOf(initial), dirty = Boolean(draft), saving = false, conflict = false, editing = false;
    const staleRevision = (value, fallback = 0) => revisionOf(value, fallback) < Math.max(observedRevision, revisionOf(read(id)));
    status.className = current.className = 'help'; status.setAttribute('role', 'status'); save.type = refresh.type = 'button'; save.className = 'primary'; refresh.className = 'quiet'; refresh.hidden = true;
    actions.className = 'run-notes-actions'; actions.append(save, refresh); root.append(field('备注 · 最多 2000 字', note), actions, status, current);
    if (draft) status.textContent = '尚未保存';
    const visibility = () => { root.hidden = !note.value && !dirty && !conflict && !editing; add.hidden = !root.hidden; };
    add.addEventListener('click', () => { editing = true; visibility(); note.focus(); });
    const remember = () => { if (!ownsEditor()) return; dirty = true; visibility(); cachedDraft = { note: note.value, expected }; drafts.set(id, cachedDraft); if (!conflict) status.textContent = '尚未保存'; };
    note.addEventListener('input', remember);
    const update = value => {
      const incomingRevision = revisionOf(value); if (incomingRevision < observedRevision) return; observedRevision = incomingRevision;
      if (!dirty) { note.value = value.annotation?.note || ''; expected = incomingRevision; }
      else if (incomingRevision !== expected) { conflict = true; save.disabled = true; refresh.hidden = false; status.textContent = '此记录备注或保护状态已更新，草稿保留；读取当前备注并核对后再保存。'; }
      visibility();
    };
    const acknowledge = (value, submitted, message) => {
      if (staleRevision(value, expected + 1)) { apply(value); update(read(id)); return; }
      const latest = drafts.get(id); dirty = Boolean(latest && latest.note !== submitted.note);
      expected = revisionOf(value, expected + 1); observedRevision = Math.max(observedRevision, expected); conflict = false;
      if (ownsEditor() || latest && latest === cachedDraft) { if (dirty) { cachedDraft = { ...latest, expected }; drafts.set(id, cachedDraft); } else drafts.delete(id); }
      apply(value); status.textContent = dirty ? '已保存提交版本；继续编辑的草稿尚未保存。' : message; refresh.hidden = true; current.textContent = '';
      if (!dirty) editing = false;
      visibility();
    };
    refresh.addEventListener('click', async () => {
      refresh.disabled = true;
      try { const detail = await api('api/runs/' + id); apply(detail.annotation); if (!ownsEditor()) return; if (staleRevision(detail.annotation)) { update(read(id)); return; } expected = revisionOf(detail.annotation); observedRevision = Math.max(observedRevision, expected); conflict = false; save.disabled = saving; remember(); status.textContent = '已读取当前备注，草稿保留；再次保存会替换当前备注。'; current.textContent = `当前备注：${detail.annotation.annotation?.note || '无'}`; }
      catch (error) { status.textContent = error.message; }
      finally { refresh.disabled = false; }
    });
    save.addEventListener('click', async () => {
      if (saving || conflict) return; saving = true; save.disabled = true;
      const submitted = { note: note.value };
      const wanted = { runId: id, expectedRunRevision: expected, note: note.value };
      try {
        if ([...wanted.note].length > 2000) throw new Error('备注最多 2000 字');
        const value = await api('api/runs/annotations', { method: 'POST', body: JSON.stringify(wanted) }); acknowledge(value, submitted, '备注已保存');
      } catch (error) {
        remember(); status.textContent = `${error.message}；草稿保留。`; refresh.hidden = false;
        if (error.status === 409) conflict = true;
        else if (!error.status || error.status >= 500) {
          try { const remote = (await api('api/runs/' + id)).annotation; if ((remote.runRevision ?? remote.annotation?.revision ?? 0) > wanted.expectedRunRevision && (remote.annotation?.note || '') === wanted.note) acknowledge(remote, submitted, '已读取并确认备注保存成功'); else apply(remote); }
          catch { /* The draft remains available until an explicit read. */ }
        }
      } finally { saving = false; save.disabled = conflict; }
    });
    update(initial); return { root: entry, update };
  } };
}
