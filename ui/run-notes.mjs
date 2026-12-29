function validNoteState(value, id, minimumRevision = 0) {
  if (value?.runId !== id || !Number.isSafeInteger(value.revision) || value.revision < minimumRevision ||
      !Number.isSafeInteger(value.runRevision) || value.runRevision < 0) return false;
  const entry = value.annotation;
  return entry === null || Boolean(entry && typeof entry === 'object' && !Array.isArray(entry) &&
    (entry.revision === undefined || entry.revision === value.runRevision) &&
    (entry.protected === undefined || typeof entry.protected === 'boolean') &&
    (typeof entry.note === 'string' || entry.note === undefined && entry.protected === true));
}

const matchesNote = (value, wanted) => (value.annotation === null ? '' : value.annotation.note) === wanted.note;

export function createRunNotes({ document, api, read, apply, confirmAction, drafts = new Map() }) {
  const node = (tag, text) => { const out = document.createElement(tag); if (text !== undefined) out.textContent = text; return out; };
  const inFlight = new Map();
  let currentEditor;
  function forget(id) {
    drafts.delete(id); inFlight.delete(id);
    if (currentEditor?.id === id) currentEditor.dispose();
  }
  return { forget, open(id, hasRun = () => true, onLocked) {
    const editor = { id, locked: false }, ownsEditor = () => currentEditor === editor;
    let confirmation;
    editor.dispose = () => {
      confirmation?.abort();
      if (ownsEditor()) currentEditor = null;
    };
    currentEditor = editor;
    const initial = read(id), draft = drafts.get(id), entry = node('div'), add = node('button', '添加备注'), root = node('section'), note = node('textarea'), status = node('p'), current = node('p'), actions = node('div'), save = node('button', '保存备注'), refresh = node('button', '读取当前备注并保留草稿');
    const discard = node('button', '放弃草稿');
    root.className = 'run-notes'; root.setAttribute('aria-label', '记录备注'); note.rows = 4; note.maxLength = 4000; note.setAttribute('aria-label', '记录备注'); note.placeholder = '在这里填写此记录的备注';
    entry.className = 'run-notes-entry'; add.className = 'add-run-note quiet'; add.type = 'button'; entry.append(add, root);
    note.value = draft?.note ?? initial.annotation?.note ?? '';
    const field = (label, input) => { const row = node('label'); row.className = 'editor-field'; row.append(node('span', label), input); return row; };
    const revisionOf = value => value.runRevision ?? value.annotation?.revision ?? 0;
    let expected = draft?.expected ?? revisionOf(initial), observedRevision = revisionOf(initial), dirty = Boolean(draft), conflict = false, editing = false;
    const staleRevision = value => value.runRevision < Math.max(observedRevision, revisionOf(read(id)));
    const readRemote = async () => {
      const detail = await api('api/runs/' + id);
      if ((detail?.id !== undefined && detail.id !== id) || !validNoteState(detail?.annotation, id, read(id).revision)) throw new Error('未读取到当前记录的备注，草稿保留。');
      return detail.annotation;
    };
    status.className = current.className = 'help'; status.setAttribute('role', 'status'); save.type = refresh.type = 'button'; save.className = 'primary'; refresh.className = 'quiet'; refresh.hidden = true;
    discard.type = 'button'; discard.className = 'quiet';
    actions.className = 'run-notes-actions'; actions.append(save, refresh, discard); root.append(field('备注 · 最多 2000 字', note), actions, status, current);
    if (draft) status.textContent = '尚未保存';
    status.setAttribute('tabindex', '-1');
    const visibility = () => {
      discard.hidden = !dirty;
      if (editor.locked) {
        if (note.value || dirty) root.hidden = false;
        return;
      }
      if (note.value || dirty || conflict || editing) {
        root.hidden = false;
        if (document.activeElement === add) note.focus({ preventScroll: true });
        add.hidden = true;
      } else {
        add.hidden = false;
        if (root.contains(document.activeElement)) add.focus({ preventScroll: true });
        root.hidden = true;
      }
    };
    const syncPending = () => {
      const pending = inFlight.get(id);
      discard.disabled = Boolean(pending);
      refresh.disabled = editor.locked || Boolean(pending); save.disabled = refresh.disabled || conflict;
      if (pending && !editor.locked && !conflict) status.textContent = pending.message;
    };
    editor.resume = message => {
      if (!editor.locked && !conflict && status.textContent === message) status.textContent = dirty ? '尚未保存' : '';
      syncPending();
    };
    const begin = (control, message) => {
      editor.message = message; inFlight.set(id, editor); status.textContent = message;
      if (document.activeElement === control) status.focus({ preventScroll: true });
      syncPending();
    };
    const lock = (message, heading) => {
      if (editor.locked) return;
      editor.locked = true;
      const pending = inFlight.get(id);
      if (pending) pending.locked = true;
      status.textContent = message;
      if (document.activeElement === add) heading.focus({ preventScroll: true });
      if (document.activeElement === save || document.activeElement === refresh) {
        status.focus({ preventScroll: true });
        status.scrollIntoView?.({ block: 'nearest' });
      }
      save.disabled = refresh.disabled = refresh.hidden = add.hidden = true;
      current.textContent = '';
    };
    const finish = target => {
      if (inFlight.get(id) !== editor) return;
      inFlight.delete(id);
      if (!ownsEditor()) {
        if (currentEditor?.id === id) currentEditor.resume(editor.message);
        return;
      }
      syncPending();
      if (editor.locked) {
        if (ownsEditor() && hasRun() && root.isConnected && document.activeElement === status) status.scrollIntoView?.({ block: 'nearest' });
        return;
      }
      if (ownsEditor() && hasRun() && root.isConnected && document.activeElement === status) {
        (root.hidden ? add : conflict ? refresh : target).focus({ preventScroll: true });
      }
    };
    add.addEventListener('click', () => { editing = true; visibility(); note.focus(); });
    const remember = () => {
      if (!ownsEditor()) return;
      dirty = true; visibility(); drafts.set(id, { note: note.value, expected, conflict });
      if (!conflict && !editor.locked) status.textContent = '尚未保存';
    };
    note.addEventListener('input', remember);
    const markConflict = () => {
      conflict = true; current.textContent = ''; refresh.hidden = false;
      status.textContent = '此记录备注或保护状态已更新，草稿保留；读取当前备注并核对后再保存。';
      if (document.activeElement === save) refresh.focus({ preventScroll: true });
      save.disabled = true;
    };
    const update = value => {
      const incomingRevision = revisionOf(value); if (incomingRevision < observedRevision) return; observedRevision = incomingRevision;
      if (!dirty) { note.value = value.annotation?.note || ''; expected = incomingRevision; }
      else if (!editor.locked && incomingRevision !== expected) markConflict();
      visibility();
    };
    const canDiscard = () => ownsEditor() && hasRun() && root.isConnected && dirty && !inFlight.has(id);
    discard.addEventListener('click', async () => {
      if (confirmation || !canDiscard()) return;
      const captured = drafts.get(id);
      confirmation = new AbortController();
      const confirmed = await confirmAction('放弃草稿', '只放弃本页这条记录的未保存草稿，恢复上次读取的备注。不会删除已保存的备注，也不会撤销已提交的操作。', '放弃草稿', confirmation.signal);
      confirmation = null;
      if (!confirmed || !canDiscard() || drafts.get(id) !== captured) return;
      const restore = document.activeElement === discard, latest = read(id);
      drafts.delete(id); dirty = conflict = editing = false;
      note.value = latest.annotation?.note ?? ''; expected = observedRevision = revisionOf(latest);
      current.textContent = ''; refresh.hidden = true; save.disabled = editor.locked;
      if (!editor.locked) status.textContent = '';
      visibility();
      if (restore) {
        const target = root.hidden ? add : editor.locked && !note.value ? status : note;
        target.focus({ preventScroll: true }); target.scrollIntoView?.({ block: 'nearest' });
      }
    });
    editor.acknowledge = (value, submitted, message) => {
      if (editor.locked || !hasRun()) return;
      if (staleRevision(value)) { update(read(id)); return; }
      const latest = drafts.get(id); dirty = Boolean(latest && latest.note !== submitted.note);
      expected = value.runRevision; observedRevision = Math.max(observedRevision, expected); conflict = false;
      if (ownsEditor() || latest && inFlight.get(id) === editor) {
        if (dirty) drafts.set(id, { ...latest, expected, conflict: false });
        else drafts.delete(id);
      }
      apply(value); status.textContent = dirty ? '已保存提交版本；继续编辑的草稿尚未保存。' : message; refresh.hidden = true; current.textContent = '';
      if (!dirty) editing = false;
      visibility();
    };
    editor.reject = error => {
      if (!dirty) remember();
      if (error.status === 409) return markConflict();
      status.textContent = `${error.message}；草稿保留。`; refresh.hidden = false;
    };
    refresh.addEventListener('click', async () => {
      if (editor.locked || inFlight.has(id) || confirmation || !ownsEditor() || !hasRun()) return;
      begin(refresh, '正在读取当前备注…');
      let target = refresh;
      try {
        const remote = await readRemote(); if (editor.locked || !hasRun()) return;
        apply(remote); if (!ownsEditor()) return;
        if (staleRevision(remote)) { update(read(id)); return; }
        expected = remote.runRevision; observedRevision = Math.max(observedRevision, expected); conflict = false;
        remember(); status.textContent = '已读取当前备注，草稿保留；再次保存会替换当前备注。';
        current.textContent = `当前备注：${remote.annotation?.note || '无'}`; target = note;
      }
      catch (error) { if (!editor.locked) status.textContent = error.message; }
      finally { finish(target); }
    });
    save.addEventListener('click', async () => {
      if (editor.locked || inFlight.has(id) || confirmation || conflict || !ownsEditor() || !hasRun()) return;
      if ([...note.value].length > 2000) { remember(); status.textContent = '备注最多 2000 字；草稿保留。'; return; }
      begin(save, '正在保存备注…');
      const recipient = () => currentEditor?.id === id && drafts.has(id) ? currentEditor : editor;
      const wanted = { runId: id, expectedRunRevision: expected, note: note.value };
      try {
        const value = await api('api/runs/annotations', { method: 'POST', body: JSON.stringify(wanted) });
        if (!validNoteState(value, id, read(id).revision) || value.runRevision !== wanted.expectedRunRevision + 1 || !matchesNote(value, wanted)) throw new Error('备注保存结果未确认');
        recipient().acknowledge(value, wanted, '备注已保存');
      } catch (error) {
        if (editor.locked || !hasRun()) return;
        if (error.status === 423) return onLocked(error.message);
        if (error.status === 409 && drafts.has(id)) drafts.get(id).conflict = true;
        recipient().reject(error);
        if (!error.status || error.status >= 500) {
          try {
            const remote = await readRemote();
            if (editor.locked || !hasRun()) return;
            if (remote.runRevision > wanted.expectedRunRevision && matchesNote(remote, wanted)) recipient().acknowledge(remote, wanted, '已读取并确认备注保存成功');
            else apply(remote);
          }
          catch { /* The draft remains available until an explicit read. */ }
        }
      } finally { finish(save); }
    });
    if (draft?.conflict) markConflict();
    update(initial); syncPending(); return { root: entry, update, lock, dispose: editor.dispose };
  } };
}
