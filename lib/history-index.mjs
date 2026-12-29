import { readGrade } from './suites.mjs';
import { failureInfo } from './diagnostics.mjs';
import { clientConditions } from './request-plan.mjs';
const contains = (value, query) => String(value || '').toLocaleLowerCase().includes(String(query || '').toLocaleLowerCase());
export function historyMatches(run, annotation = {}, filters = {}) {
  if (filters.kind && (run.kind || 'pelican') !== filters.kind) return false;
  if (typeof filters.protected === 'boolean' && Boolean(annotation.protected) !== filters.protected) return false;
  if (filters.note && !contains(annotation.note, filters.note)) return false;
  if (filters.from || filters.to) {
    const at = Date.parse(run.createdAt);
    if (filters.from && at < Date.parse(filters.from) || filters.to && at >= Date.parse(filters.to)) return false;
  }
  if (filters.route || filters.client || filters.role) {
    const { route, client } = clientConditions(run), role = client ? run.clientSelection?.role || 'single' : 'unknown';
    if (filters.route && filters.route !== (route || 'unknown') || filters.client && filters.client !== (client || 'unknown') || filters.role && filters.role !== role) return false;
  }
  if (filters.result && run.status !== filters.result && readGrade(run)?.verdict !== filters.result && failureInfo(run)?.code !== filters.result) return false;
  if (!filters.model && !filters.account && !filters.text) return true;
  const model = `${run.model || ''} ${run.modelName || ''} ${run.providerName || ''}`;
  if (filters.model && !contains(model, filters.model)) return false;
  const account = run.accountTarget?.mode === 'pinned' ? `${run.accountTarget.id} ${run.accountTarget.name || ''}` : run.kind === 'fingerprint' && run.account ? run.account : '自动路由';
  if (filters.account && !contains(account, filters.account)) return false;
  return !filters.text || contains(`${model} ${account} ${annotation.note || ''}`, filters.text);
}
