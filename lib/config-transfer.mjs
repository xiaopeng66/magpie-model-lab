import { randomUUID, randomBytes, createHash } from 'node:crypto';
import { mkdir, lstat, readFile, open, readdir, rename, unlink } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { invalid, safeError } from './gateway.mjs';
import { configTargetLimitError, normalizeTarget, normalizeAccount, identityHash } from './targets.mjs';
import { restoreFavoritesState, scheduleLists, scheduleRevision, validateSchedule } from './favorites.mjs';
import { normalizeParameters } from './test-parameters.mjs';
import { dailyTimes } from './scheduler.mjs';
import metadata from '../package.json' with { type: 'json' };
import { parsePrivateJSON } from './state-file.mjs';
const object=value=>value&&typeof value==='object'&&!Array.isArray(value);
const white=(value,keys)=>Object.fromEntries(keys.filter(k=>Object.hasOwn(value,k)).map(k=>[k,structuredClone(value[k])]));
const rejectKeys=(value,keys)=>{if(!object(value)||Object.keys(value).some(k=>!keys.includes(k)))throw invalid('配置含未知字段或无效对象');};
export const configDigest=value=>identityHash(JSON.stringify(value));
const byteHash=bytes=>createHash('sha256').update(bytes).digest('hex');
const kinds=['candy','pelican'];
const sharedFields=['effort','maxTokens','timeoutMs'];
const parameterFields=[...sharedFields,'prompt','concurrency','generationApis','clientModes'];
const scheduleFields=['name','mode','times','intervalMinutes','start','end','allDay','days','timeZone'];
const settingFields=['manual','presets','retention','progressNotice','queue'];
const pathsFor=root=>({settings:join(root,'.settings','state.json'),favorites:join(root,'.favorites','state.json')});
const IMPORT_ID='[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}';
const IMPORT_SNAPSHOT=`${IMPORT_ID}-(?:settings|favorites)-(?:old|new)`;
const IMPORT_SCRATCH=new RegExp(`^(?:journal|${IMPORT_SNAPSHOT})\\.json\\.${IMPORT_ID}\\.tmp$`, 'i');
const IMPORT_SCRATCH_MIN_AGE_MS=24*60*60*1000;
const diskIdentity=stat=>stat?.ino>0n?`${stat.ino}:${stat.birthtimeNs}`:'';
const sameDiskEntry=(before,after)=>Boolean(before&&after&&diskIdentity(before)&&before.dev===after.dev&&diskIdentity(before)===diskIdentity(after));
async function ordinary(path,limit=2*1024*1024){const stat=await lstat(path);if(!stat.isFile()||stat.isSymbolicLink()||stat.size>limit)throw invalid('配置事务文件不是允许大小内的普通文件',503);return readFile(path);}
async function directory(path){for(let at=path;;at=dirname(at)){const stat=await lstat(at);if(!stat.isDirectory()||stat.isSymbolicLink())throw invalid('配置事务路径不是普通目录',503);if(dirname(at)===at)break;}}
async function durableWrite(path,bytes){await directory(dirname(path));try{await ordinary(path);}catch(error){if(error.code!=='ENOENT')throw error;}const temp=path+'.'+randomUUID()+'.tmp',file=await open(temp,'wx',0o600);try{try{await file.writeFile(bytes);await file.sync();}finally{await file.close();}await rename(temp,path);}finally{await unlink(temp).catch(()=>{});}}
const journalPath=root=>join(root,'.imports','journal.json');
const IMPORT_ARTIFACT=new RegExp(`^(?:${IMPORT_SNAPSHOT}|journal-${IMPORT_ID}-(?:prepared|committed))\\.json$`);
async function assertNoJournal(root) {
  try { await lstat(journalPath(root)); } catch (error) { if (error.code === 'ENOENT') return; }
  throw invalid('配置事务日志尚未恢复，请重启核对后再操作', 503);
}
const CLEANUP_WARNING='配置事务已恢复，但恢复文件清理未完成；文件已保留，可稍后重试。';
async function cleanupWarning(root, remove = unlink) {
  const imports = dirname(journalPath(root));
  try { await directory(imports); } catch (error) { return error.code === 'ENOENT' ? '' : CLEANUP_WARNING; }
  const cutoff = Date.now() - IMPORT_SCRATCH_MIN_AGE_MS;
  let warning = '';
  try {
    const rootStat = await lstat(root, { bigint: true }), importsStat = await lstat(imports, { bigint: true });
    for (const name of await readdir(imports)) {
      const scratch = IMPORT_SCRATCH.test(name);
      if (!scratch && !IMPORT_ARTIFACT.test(name)) continue;
      const path = join(imports, name);
      let stat;
      try { stat = await lstat(path, { bigint: true }); }
      catch (error) { if (error.code !== 'ENOENT') warning = CLEANUP_WARNING; continue; }
      if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1n || stat.size > 2n * 1024n * 1024n || scratch && Number(stat.mtimeMs) > cutoff) continue;
      await directory(imports);
      const currentRoot = await lstat(root, { bigint: true }), currentImports = await lstat(imports, { bigint: true });
      if (!sameDiskEntry(rootStat, currentRoot) || !sameDiskEntry(importsStat, currentImports)) return CLEANUP_WARNING;
      await assertNoJournal(root);
      try {
        const current = await lstat(path, { bigint: true });
        if (!sameDiskEntry(stat, current) || stat.mtimeNs !== current.mtimeNs || stat.size !== current.size || !current.isFile() || current.isSymbolicLink() || current.nlink !== 1n) continue;
        await remove(path);
      } catch (error) { if (error.code !== 'ENOENT') warning = CLEANUP_WARNING; }
    }
  } catch { return CLEANUP_WARNING; }
  return warning;
}
export async function recoverConfigJournal(root,{remove=unlink}={}){
  const path=journalPath(root);let bytes;try{bytes=await ordinary(path);}catch(error){if(error.code==='ENOENT')return{recoveryError:'',cleanupWarning:await cleanupWarning(root,remove)};return{recoveryError:safeError(error),cleanupWarning:''};}
  try{
    await directory(root);await directory(dirname(path));const journal=parsePrivateJSON(bytes),fixed=pathsFor(root);
    if(journal.schema!=='model-lab-config-journal-v1'||!['prepared','committed'].includes(journal.phase)||!/^[a-f0-9-]{36}$/.test(journal.id||'')||!Array.isArray(journal.files)||journal.files.length!==2||new Set(journal.files.map(f=>f.kind)).size!==2)throw invalid('配置恢复 journal 无效');
    const backups=[];
    for(const f of journal.files){if(!Object.hasOwn(fixed,f.kind)||!['oldHash','newHash'].every(k=>/^[a-f0-9]{64}$/.test(f[k]||''))||f.backup!==`${journal.id}-${f.kind}-old.json`||f.staged!==`${journal.id}-${f.kind}-new.json`)throw invalid('配置恢复引用无效');await directory(dirname(fixed[f.kind]));const hash=byteHash(await ordinary(fixed[f.kind]));if(![f.oldHash,f.newHash].includes(hash)||journal.phase==='committed'&&hash!==f.newHash)throw invalid('配置文件出现未知摘要，未覆盖外部修改');const backup=await ordinary(join(dirname(path),f.backup));if(byteHash(backup)!==f.oldHash)throw invalid('配置恢复备份摘要不符');backups.push({path:fixed[f.kind],bytes:backup});}
    if(journal.phase==='prepared')for(const backup of backups)await durableWrite(backup.path,backup.bytes);
    await rename(path,join(dirname(path),`journal-${journal.id}-${journal.phase}.json`));return{recoveryError:'',recovered:journal.phase==='committed'?'new':'old',cleanupWarning:await cleanupWarning(root,remove)};
  }catch(error){return{recoveryError:'配置事务恢复失败，写入与调度已暂停：'+safeError(error)};}
}
export class ConfigTransfer {
  constructor({settings,favorites,runner,scheduler,dir=runner.store.dir,isExternalBusy=()=>false,now=Date.now,monoNow=runner.monoNow,io={}}){
    this.settings=settings;this.favorites=favorites;this.runner=runner;this.scheduler=scheduler;this.dir=dir;this.isExternalBusy=isExternalBusy;
    this.now=now;this.monoNow=monoNow ?? (() => performance.now());this.tokens=new Map();this.maintaining=false;this.recoveryError='';this.cleanupWarning='';this.closed=false;this.pending=Promise.resolve();this.io={step:async(_stage,action)=>action(),...io};
  }
  previewExpired(preview) { return preview.expires <= this.now() || preview.deadline <= this.monoNow(); }
  async retryCleanup() {
    this.assertAvailable();
    if (this.maintaining || this.cleaning) throw invalid('配置维护期间请稍后重试', 409);
    this.cleaning = assertNoJournal(this.dir).then(() => cleanupWarning(this.dir, this.io.removeImportArtifact));
    try {
      this.cleanupWarning = await this.cleaning;
      return { cleanupWarning: this.cleanupWarning };
    } finally { this.cleaning = null; }
  }
  assertAvailable() {
    if (this.closed) throw invalid('配置迁移正在关闭', 503);
    this.assertHealthy();
  }
  assertHealthy() {
    if (this.recoveryError || this.settings.recoveryError || this.favorites.recoveryError || this.favorites.file.recoveryError || this.runner.annotations?.recoveryError) throw invalid('本地配置等待恢复，请先核对原文件再迁移配置', 503);
  }
  export({shareMode=false}={}){
    this.assertAvailable();
    if(typeof shareMode!=='boolean')throw invalid('分享模式无效');const state=this.favorites.state,refs=new Map(state.favorites.map((f,i)=>[f.id,`target-${i+1}`]));
    const payload={settings:white(this.settings.snapshot(),settingFields),favorites:state.favorites.map(f=>({sourceRef:refs.get(f.id),modelId:f.modelId,account:shareMode&&f.account.mode==='pinned'?{mode:'rebind'}:structuredClone(f.account),parameters:white(f,parameterFields),fingerprint:white(f.fingerprint,['api','strict','serviceTier']),...(f.fingerprint.account?{fingerprintAccount:shareMode?{mode:'rebind'}:{mode:'pinned',id:f.fingerprint.account}}:{})})),plans:state.plans.map((p,i)=>({sourceRef:`plan-${i+1}`,favoriteRef:refs.get(p.favoriteIds[0]),kind:p.kinds[0],...white(p,scheduleFields)}))};
    const limitError = configTargetLimitError(payload.favorites, payload.plans);
    if (limitError) throw invalid(limitError, 413);
    if (shareMode && payload.settings.queue) payload.settings.queue.accounts = {};
    const document = {schema:'model-lab-config-v1',pluginVersion:metadata.version,exportedAt:new Date(this.now()).toISOString(),payload,digest:configDigest(payload)};
    if (Buffer.byteLength(JSON.stringify(document, null, 2)) > 2 * 1024 * 1024) throw invalid('配置导出超过 2 MiB，请减少预设或收藏规模', 413);
    return document;
  }
  validate(document) {
    if (!object(document)) throw invalid('配置含未知字段或无效对象');
    if (Buffer.byteLength(JSON.stringify(document, null, 2)) > 2 * 1024 * 1024) throw invalid('配置文件超过 2 MiB', 413);
    rejectKeys(document, ['schema', 'pluginVersion', 'exportedAt', 'payload', 'digest']);
    if (document.schema !== 'model-lab-config-v1' || document.digest !== configDigest(document.payload)) throw invalid('配置版本未知或内容摘要不符');
    rejectKeys(document.payload, ['settings', 'favorites', 'plans']);
    const payload = structuredClone(document.payload);
    rejectKeys(payload.settings, [...settingFields, 'budget']);
    // RYP: old signed config files remain importable, but cannot restore removed quotas.
    delete payload.settings.budget;
    const settings = { ...this.settings.snapshot(), ...structuredClone(payload.settings) };
    if (settings.queue) settings.schema = 2;
    this.settings.validate(settings);
    if (!Array.isArray(payload.favorites) || !Array.isArray(payload.plans)) throw invalid('配置目标或计划格式无效');
    const limitError = configTargetLimitError(payload.favorites, payload.plans);
    if (limitError) throw invalid(limitError, 413);
    const refs = new Set();
    for (const f of payload.favorites) {
      rejectKeys(f, ['sourceRef', 'modelId', 'account', 'parameters', 'fingerprint', 'fingerprintAccount']);
      if (typeof f.sourceRef !== 'string' || !/^target-\d+$/.test(f.sourceRef) || refs.has(f.sourceRef)) throw invalid('配置目标关联重复或无效');
      refs.add(f.sourceRef); rejectKeys(f.parameters, parameterFields); rejectKeys(f.fingerprint, ['api', 'strict', 'serviceTier']);
      if (!object(f.account)) throw invalid('配置目标缺少有效的账号设置');
      if (f.account.mode === 'rebind') rejectKeys(f.account, ['mode']);
      else normalizeTarget(f);
      if (f.fingerprintAccount?.mode === 'rebind') rejectKeys(f.fingerprintAccount, ['mode']);
      else if (f.fingerprintAccount) normalizeAccount(f.fingerprintAccount);
      if (f.parameters.concurrency) rejectKeys(f.parameters.concurrency, ['pelican', 'candy', 'fingerprint']);
      restoreFavoritesState({ schema: 3, revision: 0, enabled: true, concurrency: 3, plans: [], claims: [], favorites: [{
        ...f.parameters, ...normalizeTarget({ modelId: f.modelId, account: f.account.mode === 'rebind' ? { mode: 'auto' } : f.account }), id: randomUUID(),
        fingerprint: { ...f.fingerprint, account: f.fingerprintAccount?.mode === 'pinned' ? f.fingerprintAccount.id : '' },
      }] });
    }
    const plans = new Set(), pairs = new Set();
    for (const p of payload.plans) {
      rejectKeys(p, ['sourceRef', 'favoriteRef', 'kind', ...scheduleFields]);
      if (!refs.has(p.favoriteRef) || !kinds.includes(p.kind)) throw invalid('配置计划关联重复或无效');
      const pair = `${p.favoriteRef}:${p.kind}`;
      if (typeof p.sourceRef !== 'string' || !/^plan-\d+$/.test(p.sourceRef) || plans.has(p.sourceRef) || pairs.has(pair)) throw invalid('配置计划关联重复或无效');
      plans.add(p.sourceRef); pairs.add(pair); validateSchedule({ ...p, enabled: false }); dailyTimes(p);
    }
    return payload;
  }
  discardPreview(token) {
    const preview = this.tokens.get(token);
    this.tokens.delete(token);
    if (preview?.retentionToken) this.runner.retentionPreviews.discard(preview.retentionToken);
  }
  async preview(input){
    this.assertAvailable();
    rejectKeys(input,['document','choices','bindings']);const payload=this.validate(input.document),choices=input.choices||{},bindings=input.bindings||{};rejectKeys(choices,['targets','plans','settings']);for(const group of ['targets','plans','settings'])if(choices[group]!=null&&!object(choices[group]))throw invalid('冲突选择无效');if(!object(bindings))throw invalid('账号绑定选择无效');
    const beforeSettings=this.settings.snapshot(),beforeFavorites=structuredClone(this.favorites.state),nextSettings=structuredClone(beforeSettings),nextFavorites=structuredClone(beforeFavorites),unresolved=[],differences=[],mapping=new Map(),affected=new Set(),at=new Date(this.now()).toISOString();
    const references = new Map();
    const mapFavorite = (sourceRef, id) => {
      mapping.set(sourceRef, id);
      references.set(id, sourceRef);
    };
    let catalog;
    const clearedPolicies = [];
    for(const [key,value]of Object.entries(payload.settings)){
      const choice = choices.settings?.[key] || 'keep';
      if (choice === 'keep') continue;
      if (choice !== 'overwrite' && !(choice === 'merge' && key === 'presets')) throw invalid('设置冲突选择无效，只有方案支持按名称合并');
      if (key === 'presets') {
        for (const preset of value) {
          const old = nextSettings.presets.find(item => item.kind === preset.kind && item.name === preset.name);
          if (old && choice === 'merge') continue;
          const parameters = normalizeParameters(preset.kind, preset.parameters, { defaultPrompt: this.settings.defaultPrompt, preset: true });
          if (old?.parameters.clientMode && !parameters.clientMode) clearedPolicies.push({ preset: preset.name, kind: preset.kind });
          const next = { id: old?.id || randomUUID(), name: preset.name, kind: preset.kind, parameters, createdAt: old?.createdAt || at, updatedAt: at };
          if (old) nextSettings.presets[nextSettings.presets.indexOf(old)] = next;
          else nextSettings.presets.push(next);
        }
      }
      else nextSettings[key]=structuredClone(value);
    }
    this.settings.normalizeForStorage(nextSettings);
    if(nextSettings.queue)nextSettings.schema=2;
    for(const item of payload.favorites){
      const action=choices.targets?.[item.sourceRef]||'keep';if(!['keep','overwrite','skip'].includes(action))throw invalid('目标冲突选择无效');if(action==='skip'){differences.push({sourceRef:item.sourceRef,action:'skip'});continue;}
      const binding=bindings[item.sourceRef]||{},account=item.account.mode==='rebind'?binding.account:item.account;
      if(!account){unresolved.push({sourceRef:item.sourceRef,code:'binding',modelId:item.modelId});continue;}
      catalog ??= new Map((await this.runner.models()).map(model => [model.id, model]));
      const target=normalizeTarget({modelId:item.modelId,account}),old=nextFavorites.favorites.find(f=>f.targetKey===target.targetKey),model=catalog.get(item.modelId);
      if(!model){unresolved.push({sourceRef:item.sourceRef,code:'model_unavailable',modelId:item.modelId});continue;}
      try{if(target.account.mode==='pinned')target.account=await this.runner.gateway.assertAccount(model.provider,target.account,model.id);}catch(error){unresolved.push({sourceRef:item.sourceRef,code:'account_unavailable',modelId:item.modelId,reason:safeError(error)});continue;}
      if(old && references.has(old.id)){unresolved.push({sourceRef:item.sourceRef,code:'duplicate_target',modelId:item.modelId});continue;}
      let fpAccount=item.fingerprintAccount?.mode==='rebind'?binding.fingerprintAccount:item.fingerprintAccount;
      if(item.fingerprintAccount&&!fpAccount){unresolved.push({sourceRef:item.sourceRef,code:'fingerprint_binding',modelId:item.modelId});continue;}
      if(fpAccount){fpAccount=normalizeAccount(fpAccount);if(fpAccount.mode==='pinned')try{await this.runner.gateway.assertAccount(model.provider,fpAccount,model.id);}catch(error){unresolved.push({sourceRef:item.sourceRef,code:'fingerprint_account_unavailable',reason:safeError(error)});continue;}}
      if(old&&action==='keep'){mapFavorite(item.sourceRef,old.id);differences.push({sourceRef:item.sourceRef,action:'keep',favoriteId:old.id});continue;}
      const incoming={...item.parameters,modelId:item.modelId,account:target.account,fingerprint:{...item.fingerprint,account:fpAccount?.id||''},...(old?{id:old.id}:{})};
      const favorite=this.favorites.applyFavorite(nextFavorites,incoming,model,{replacePolicies:true});mapFavorite(item.sourceRef,favorite.id);differences.push({sourceRef:item.sourceRef,action:old?'overwrite':'add',favoriteId:favorite.id});
      if (old) {
        const sharedChanged = sharedFields.some(field => old[field] !== favorite[field]);
        for (const kind of kinds) {
          if (old.clientModes?.[kind] && !favorite.clientModes?.[kind]) clearedPolicies.push({ sourceRef: item.sourceRef, kind });
          if (!sharedChanged && old.clientModes?.[kind] === favorite.clientModes?.[kind] &&
              old.generationApis[kind] === favorite.generationApis[kind] && old.concurrency[kind] === favorite.concurrency[kind] &&
              (kind !== 'pelican' || old.prompt === favorite.prompt)) continue;
          for (const plan of nextFavorites.plans) if (plan.favoriteIds.includes(old.id) && plan.kinds.includes(kind)) affected.add(plan.id);
        }
      }
    }
    for (const item of payload.plans) {
      const id = mapping.get(item.favoriteRef);
      if (!id) continue;
      const old = nextFavorites.plans.find(plan => plan.favoriteIds[0] === id && plan.kinds[0] === item.kind);
      const action = choices.plans?.[item.sourceRef] || 'keep';
      if (!['keep', 'overwrite', 'skip'].includes(action)) throw invalid('计划冲突选择无效');
      if (action === 'skip' || old && action === 'keep') continue;
      const plan = { ...white(item, scheduleFields), ...scheduleLists(item), id: old?.id || randomUUID(), revision: scheduleRevision(old, item),
        favoriteIds: [id], kinds: [item.kind] };
      if (old) nextFavorites.plans[nextFavorites.plans.indexOf(old)] = plan;
      else nextFavorites.plans.push(plan);
      affected.add(plan.id);
    }
    for (const plan of nextFavorites.plans) if (affected.has(plan.id)) {
      plan.enabled = false;
      plan.resumeAfter = at;
    }
    if(configDigest(nextSettings)!==configDigest(beforeSettings))nextSettings.revision++;
    if(configDigest(nextFavorites)!==configDigest(beforeFavorites)) {
      nextFavorites.revision++;
      this.favorites.compactClaimsIfNeeded(nextFavorites, new Date(at));
    }
    this.settings.validate(nextSettings);restoreFavoritesState(nextFavorites);
    try { this.settings.file.encode(nextSettings); this.favorites.file.encode(nextFavorites); }
    catch (error) {
      if (error.status !== 413) throw error;
      throw invalid('导入后的完整配置超过本地状态大小限制，请减少预设或收藏规模', 413);
    }
    const base={settingsRevision:beforeSettings.revision,favoritesRevision:beforeFavorites.revision,settingsHash:configDigest(beforeSettings),favoritesHash:configDigest(beforeFavorites)},candidateDigest=configDigest({settings:nextSettings,favorites:nextFavorites});
    const token = unresolved.length ? null : randomBytes(32).toString('hex');
    const days = nextSettings.retention.days;
    const shorter = days !== null && (beforeSettings.retention.days === null || days < beforeSettings.retention.days);
    const retentionImpact = token && shorter ? await this.runner.previewRetention({ days }) : null;
    try {
      this.assertAvailable();
      if (this.maintaining || this.settings.snapshot().revision !== beforeSettings.revision || this.favorites.state.revision !== beforeFavorites.revision) throw invalid('预览期间配置已变化，请重新预览', 409);
      if (token) {
        for (const [key, value] of this.tokens) if (this.previewExpired(value)) this.discardPreview(key);
        if (this.tokens.size >= 20) this.discardPreview(this.tokens.keys().next().value);
        this.tokens.set(token, { base, settings: nextSettings, favorites: nextFavorites, candidateDigest, pausedPlanIds: [...affected],
          retentionToken: retentionImpact?.previewToken, expires: this.now() + 300000, deadline: this.monoNow() + 300000 });
      }
    } catch (error) {
      if (retentionImpact) this.runner.retentionPreviews.discard(retentionImpact.previewToken);
      throw error;
    }
    const pausedPlans = nextFavorites.plans.filter(plan => affected.has(plan.id)).map(plan => ({
      sourceRef: references.get(plan.favoriteIds[0]), kind: plan.kinds[0],
    }));
    return{token,unresolved,differences,clearedPolicies,pausedPlans,pausedPlanIds:[...affected],retentionImpact,candidateDigest,...base};
  }
  apply(input) {
    if (this.maintaining || this.cleaning) return Promise.reject(invalid('已有维护或导出操作，请完成后重试', 409));
    const task = this.applyImport(input);
    this.pending = task.catch(() => {});
    return task;
  }
  async close() {
    this.closed = true;
    await Promise.allSettled([this.pending, this.cleaning]);
    for (const token of this.tokens.keys()) this.discardPreview(token);
  }
  async applyImport(input){
    this.assertAvailable();
    rejectKeys(input, ['token', 'confirm', 'confirmRetention']);
    const preview = this.tokens.get(input.token);
    const invalidate = message => { this.discardPreview(input.token); throw invalid(message, 409); };
    if (!preview || this.previewExpired(preview)) invalidate('配置预览 token 已失效，请重新预览');
    if (input.confirm !== true) throw invalid('请确认最终配置影响');
    if (preview.retentionToken && input.confirmRetention !== true) throw invalid('请明确确认保留期限缩短的长期清理影响');
    if (this.maintaining || this.isExternalBusy()) throw invalid('已有维护或导出操作，请完成后重试', 409);
    this.maintaining=true;if(this.scheduler)this.scheduler.paused=true;
    try{
      // Handled validation failures end an operation; storage health is checked separately below.
      await this.scheduler?.pending.catch(() => {});
      await this.favorites.dispatches.catch(() => {});
      await this.favorites.pending.catch(() => {});
      await this.settings.file.pending.catch(() => {});
      await this.runner.annotations?.file.pending.catch(() => {});
      await this.runner.submissions.catch(() => {});
      this.assertHealthy();
      if (this.previewExpired(preview)) invalidate('配置预览已过期，请重新预览');
      if(this.runner.queue.length||this.runner.active.size||this.runner.pendingFinishes.size||this.isExternalBusy())throw invalid('请等待任务结束后恢复配置',409);
      const current = this.settings.snapshot();
      if (preview.base.settingsHash !== configDigest(current) || preview.base.favoritesHash !== configDigest(this.favorites.state)) invalidate('本地配置已变化，请重新预览');
      this.runner.maintenance=true;
      if (preview.retentionToken) {
        try {
          const old = this.runner.retentionPreviews.context(preview.retentionToken);
          this.runner.retentionPreviews.verify(preview.retentionToken, this.runner.retentionContext(preview.settings.retention.days, old.previewAt));
        } catch (error) {
          this.discardPreview(input.token);
          throw error;
        }
      }
      await this.commit(preview);
      this.settings.file.data=structuredClone(preview.settings);this.favorites.file.data=structuredClone(preview.favorites);this.favorites.state=structuredClone(preview.favorites);this.runner.automaticConcurrency=preview.favorites.concurrency;
      this.tokens.delete(input.token);
      if (preview.retentionToken) this.runner.retentionPreviews.consume(preview.retentionToken);
      this.runner.emit('favorites',{});this.runner.emit('settings_changed',{revision:preview.settings.revision,changedGroups:settingFields});
      return { applied: true, candidateDigest: preview.candidateDigest, pausedPlanIds: preview.pausedPlanIds, ...(this.cleanupWarning && { cleanupWarning: this.cleanupWarning }) };
    }finally{this.maintaining=false;if(!this.recoveryError){this.runner.maintenance=false;if(this.scheduler)this.scheduler.paused=false;}}
  }
  async commit(preview){
    const imports=join(this.dir,'.imports');try{await mkdir(imports);}catch(error){if(error.code!=='EEXIST')throw error;}await directory(imports);const id=randomUUID(),fixed=pathsFor(this.dir),files=[];
    await assertNoJournal(this.dir);
    const originals = new Map();
    for (const [kind, file] of [['settings', this.settings.file], ['favorites', this.favorites.file]]) {
      await directory(dirname(fixed[kind])); const bytes = await ordinary(fixed[kind], file.maxBytes);
      let disk; try { disk = JSON.parse(new TextDecoder('utf-8', {fatal:true}).decode(bytes)); } catch { throw invalid('本地配置文件已损坏，未覆盖原文件', 409); }
      if (configDigest(disk) !== configDigest(file.data)) throw invalid('配置文件已由外部修改，请重启核对后重新预览', 409);
      originals.set(kind, { old: bytes, next: Buffer.from(file.encode(preview[kind])) });
    }
    const journal={schema:'model-lab-config-journal-v1',id,phase:'prepared',files};
    try{
      for (const [kind, { old, next }] of originals) {
        const backup = `${id}-${kind}-old.json`, staged = `${id}-${kind}-new.json`;
        await durableWrite(join(imports, backup), old); await durableWrite(join(imports, staged), next);
        files.push({ kind, oldHash: byteHash(old), newHash: byteHash(next), backup, staged });
      }
      await this.io.step('prepared',()=>durableWrite(journalPath(this.dir),Buffer.from(JSON.stringify(journal,null,2))));
      for(const f of files)await this.io.step(`replaced:${f.kind}`,async()=>{if(byteHash(await ordinary(fixed[f.kind]))!==f.oldHash)throw invalid('配置文件已由外部修改',409);await rename(join(imports,f.staged),fixed[f.kind]);});
      journal.phase='committed';await this.io.step('committed',()=>durableWrite(journalPath(this.dir),Buffer.from(JSON.stringify(journal,null,2))));
    } catch (error) {
      if (error.crash) { this.recoveryError = '配置提交中断，需启动恢复 journal'; throw error; }
      const result = await this.recover();
      if (result.recovered !== 'new') throw error;
      return;
    }
    await this.recover();
  }
  async recover() {
    const result = await recoverConfigJournal(this.dir, { remove: this.io.removeImportArtifact });
    if (result.recoveryError) {
      this.recoveryError = result.recoveryError;
      this.settings.file.pause(result.recoveryError);
      this.favorites.recoveryError = result.recoveryError;
      throw invalid(result.recoveryError, 503);
    }
    this.cleanupWarning = result.cleanupWarning;
    return result;
  }
}
