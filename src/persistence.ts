import {saveSyncFailure} from './sync-failure-details.js';
import {saveRejectedRecords} from './ingestion-quarantine.js';
import {rawRecord,rawReadErrors} from './raw-record-reader.js';
import {dataCoverage} from './data-coverage.js';
import {readHRVEvidence,attachHRVEvidence} from './hrv-evidence.js';
import {sleepHRVFromRaw} from './hrv-source.js';
import {activityHeartRateAnalysis,activityHeartRateSamples} from './workout-analysis.js';
import {triggerSync,getSyncProgress} from './mcp-sync.js';
import {buildDaily,normalizedData} from './daily-health.js';
import {fieldSemantics,dataContract} from './semantics.js';
import {applyStepPolicy,stepsAudit} from './step-audit.js';
import {fetchActivityDetails,activityDetail,projectHealth} from './activity-details.js';
import {nativeStartBudgetMs,nativeBatchBudgetMs,fetchPendingNativeWorkout,nativeSyncState} from './workout-native.js';
import {MiFitnessAdapter} from './collector/adapter.js';
import {CollectorError,nativeFetcher,type Fetcher} from './collector/http.js';
import {keys,type MetricKey,type RawRecord} from './collector/models.js';
import {dateCN,addDays,dateRange,parseRecord,value} from './collector/parser.js';
import {b64,digest,utf8} from './collector/crypto.js';
import type {Env} from './verification.js';
export interface Statement {bind(...v:unknown[]):Statement;run():Promise<{meta:{changes:number}}> ;first<T=Record<string,unknown>>():Promise<T|null>;all<T=Record<string,unknown>>():Promise<{results:T[]}>;}
export interface Database {prepare(q:string):Statement;batch(q:Statement[]):Promise<unknown>;}
export interface PersistentEnv extends Env {DB?:Database;PERSIST_SYNC_ENABLED?:string;}
type Job={resting_hr_retry_after?:number|null;start_date:string;end_date:string;metric_index:number;current_date:string;cursor:string|null;seen_json:string;complete:number;lease_token:string|null;lease_until:number;updated_at:number;run_id?:string|null;run_started_at?:number|null;run_error_code?:string|null};
const hash=async(v:string)=>b64(await digest('SHA-256',utf8(v)));
export function stripCredentials(v:unknown):unknown{if(typeof v==='string'&&/^[\[{]/.test(v.trim())){try{return JSON.stringify(stripCredentials(JSON.parse(v)));}catch{return v;}}if(Array.isArray(v))return v.map(stripCredentials);if(v&&typeof v==='object'){const o:Record<string,unknown>={};for(const [k,x] of Object.entries(v)){if(/token|cookie|password|ssecurity|authorization|userid|cuserid/i.test(k.replace(/[_-]/g,'')))continue;o[k]=stripCredentials(x);}return o;}return v;}
function db(env:PersistentEnv){if(!env.DB)throw new CollectorError('DATABASE_NOT_READY');return env.DB;}
async function log(d:Database,status:string,metric:string|null,date:string|null,count=0,error:string|null=null){await d.prepare('INSERT INTO sync_logs(at,status,metric,date_cn,record_count,error_code) VALUES(?,?,?,?,?,?)').bind(Date.now(),status,metric,date,count,error).run();}
const safeErrors=new Set(['AUTH_EXPIRED','LOGIN_REJECTED','INTERACTIVE_AUTH_REQUIRED','LOGIN_HTTP_ERROR','STS_HTTP_ERROR','SERVICE_TOKEN_MISSING','UPSTREAM_BUSINESS_ERROR','UPSTREAM_HTTP_ERROR','UPSTREAM_RATE_LIMITED','UPSTREAM_RETRY_DEFERRED','UPSTREAM_RETRY_EXHAUSTED','NETWORK_FAILURE','INVALID_CLOUD_RESPONSE','RESPONSE_TOO_LARGE','CURSOR_LOOP','INVALID_PAGE','INVALID_CURSOR','INVALID_HAS_MORE','CURSOR_MISSING','PAGE_RECORD_LIMIT','NATIVE_FILE_FETCH_FAILED']);
export const syncErrorCode=(e:unknown)=>e instanceof CollectorError&&['PERSIST_SYNC_DISABLED','DATABASE_NOT_READY','SECRETS_NOT_CONFIGURED','HOSTING_COST_REVIEW_REQUIRED','SYNC_BUSY','SYNC_LEASE_LOST','SYNC_STATE_INVALID','SECRETS_NOT_CONFIGURED'].includes(e.code)?e.code:safeError(e);
export const safeError=(e:unknown)=>e instanceof CollectorError&&safeErrors.has(e.code)?e.code:'SYNC_FAILED';
function cleaned(key:MetricKey,r:RawRecord){const p=value(r);if(key==='steps'&&(!Number.isSafeInteger(p.steps)||Number(p.steps)<0))throw 0;if(key==='calories'&&typeof p.calories!=='number')throw 0;if((key==='heart_rate'||key==='resting_heart_rate')&&(!(typeof p.bpm==='number')||p.bpm<=0||p.bpm>300))throw 0;if(key==='sleep'&&!(p.bedtime||p.device_bedtime||p.bed_timestamp)&&!p.duration)throw 0;return parseRecord(key,r).data;}
async function saveRecords(d:Database,key:MetricKey,records:RawRecord[],now:number){const statements:Statement[]=[];for(const offset of Array.from({length:Math.ceil(records.length/50)},(_,i)=>i*50)){const prepared=await Promise.all(records.slice(offset,offset+50).map(async r=>{const json=JSON.stringify(stripCredentials(r));const [sid,h]=await Promise.all([hash(r.sid??'unknown'),hash(json)]);return {r,json,sid,h,id:await hash(JSON.stringify([key,sid,r.key??key,r.time]))};}));for(const {r,json,sid,h,id} of prepared){let clean:string|null=null;try{clean=JSON.stringify(cleaned(key,r));}catch{}const date=dateCN(r.time);statements.push(d.prepare('INSERT INTO raw_versions(record_id,payload_hash,raw_json,synced_at) VALUES(?,?,?,?) ON CONFLICT(record_id,payload_hash) DO NOTHING').bind(id,h,json,now));statements.push(d.prepare(`INSERT INTO raw_records(record_id,metric,recorded_at,date_cn,source_hash,raw_json,clean_json,parse_status,synced_at) VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(record_id) DO UPDATE SET raw_json=excluded.raw_json,clean_json=excluded.clean_json,parse_status=excluded.parse_status,synced_at=excluded.synced_at`).bind(id,key,r.time,date,sid,json,clean,clean?'parsed':'schema_unverified',now));}}for(let i=0;i<statements.length;i+=50)await d.batch(statements.slice(i,i+50));}
async function summarize(d:Database,date:string,now:number){const r=await buildDaily({DB:d},date),s=r.summary;await d.prepare(`INSERT INTO daily_summary(date_cn,steps,steps_sample_sum,steps_record_count,step_semantics,resting_hr,sleep_minutes,active_kcal,exercise_minutes,synced_at) VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(date_cn) DO UPDATE SET steps=excluded.steps,steps_sample_sum=excluded.steps_sample_sum,steps_record_count=excluded.steps_record_count,step_semantics=excluded.step_semantics,resting_hr=excluded.resting_hr,sleep_minutes=excluded.sleep_minutes,active_kcal=excluded.active_kcal,exercise_minutes=excluded.exercise_minutes,synced_at=excluded.synced_at`).bind(date,s.steps,s.steps_sample_sum,s.steps_record_count,s.step_semantics,s.resting_hr,s.sleep_minutes,s.active_kcal,s.exercise_minutes,s.synced_at??now).run();}
// A live run can remain at yesterday's metrics for hours between calls. Recheck
// today's workout list on a separate cursor while keeping that run's place.
const sportIndex = keys.indexOf('sport');
const sportRecheckAfterMs = 30 * 60 * 1000;
type PageCheckpoint = Pick<Job,'current_date'|'metric_index'|'cursor'|'seen_json'|'complete'>;
async function staleSportCheckpoint(d:Database,live:Job,now:number,lease:string){
 const today=live.end_date;
 if(live.complete || (live.current_date===today && live.metric_index<=sportIndex) ||
    now-(live.run_started_at??now)<sportRecheckAfterMs)return null;
 const active=await d.prepare('SELECT * FROM live_sport_recheck WHERE id=1 AND run_id=? AND current_date=? AND complete=0')
  .bind(live.run_id,today).first<PageCheckpoint>();
 if(active)return active;
 const last=await d.prepare("SELECT MAX(at) AS at FROM sync_logs WHERE metric='sport' AND date_cn=? AND status='page_committed'").bind(today).first<{at:number|null}>();
 if(now-(last?.at??live.run_started_at??now)<sportRecheckAfterMs)return null;
 const claim=await d.prepare(`INSERT OR REPLACE INTO live_sport_recheck(id,run_id,current_date,metric_index,updated_at)
 SELECT 1,?,?,?,? WHERE EXISTS(SELECT 1 FROM sync_jobs WHERE id=1 AND lease_token=? AND lease_until>?)`)
  .bind(live.run_id,today,sportIndex,now,lease,Date.now()).run();
 if(!claim.meta.changes)throw new CollectorError('SYNC_LEASE_LOST');
 return {current_date:today,metric_index:sportIndex,cursor:null,seen_json:'[]',complete:0};
}
export interface SyncOptions {liveOnly?:boolean;refreshAfterMs?:number;maxPages?:number;budgetMs?:number;nativeDownload?:Fetcher;}
export async function runPersistentSync(env:PersistentEnv,transport:Fetcher=nativeFetcher(true),now=Date.now(),options:SyncOptions={}){
 if(env.PERSIST_SYNC_ENABLED!=='true')throw new CollectorError('PERSIST_SYNC_DISABLED');
 if(now>=Date.parse('2027-01-01T00:00:00+08:00'))throw new CollectorError('HOSTING_COST_REVIEW_REQUIRED');
 const d=db(env),today=dateCN(Math.floor(now/1000)),token=crypto.randomUUID();let live=await d.prepare('SELECT * FROM sync_jobs WHERE id=1').first<Job>();
 // Descending dates: today's partial data is always processed before yesterday.
 const pendingNative=live?(await nativeSyncState(env,live.start_date,live.end_date)).pending:0;
 if(!live||live.end_date<today||(live.complete&&!pendingNative&&now-live.updated_at>=(options.refreshAfterMs??20*60000))){
  const start=addDays(today,-1);await d.prepare(`INSERT INTO sync_jobs(id,start_date,end_date,metric_index,current_date,cursor,complete,lease_until,updated_at,run_id,run_started_at,run_error_code) VALUES(1,?,?,0,?,NULL,0,0,?,?,?,NULL) ON CONFLICT(id) DO UPDATE SET start_date=excluded.start_date,end_date=excluded.end_date,metric_index=0,current_date=excluded.current_date,cursor=NULL,seen_json='[]',complete=0,updated_at=excluded.updated_at,run_id=excluded.run_id,run_started_at=excluded.run_started_at,run_error_code=NULL,resting_hr_retry_after=NULL WHERE sync_jobs.lease_until<=?`).bind(start,today,today,now,crypto.randomUUID(),Date.now(),Date.now()).run();
 }
 const oldest=addDays(today,-364),histEnd=addDays(today,-2);if(!options.liveOnly)await d.prepare('INSERT OR IGNORE INTO sync_history(id,start_date,end_date,metric_index,current_date,updated_at) VALUES(1,?,?,0,?,?)').bind(oldest,histEnd,histEnd,now).run();
 const acquired=await d.prepare('UPDATE sync_jobs SET lease_token=?,lease_until=? WHERE id=1 AND lease_until<=?').bind(token,Date.now()+180000,Date.now()).run();if(!acquired.meta.changes)throw new CollectorError('SYNC_BUSY');
 let failureMetric:string|null=null,failureDate:string|null=null,failurePlan:'live'|'history'|null=null;let processed=0,pages=0,failures=0,quarantined=0;const touched=new Set<string>();try{
  live=(await d.prepare('SELECT * FROM sync_jobs WHERE id=1').first<Job>())!;
  // Both entry points stop on the same latch. Only triggerSync's explicit
  // recovery may clear it; merely reading or clicking ordinary sync must not.
  if(live.run_error_code)throw new CollectorError(live.run_error_code);
  failurePlan=options.liveOnly||!live.complete?'live':'history';
  if(!env.MI_USER_ID||!env.MI_PASS_TOKEN)throw new CollectorError('SECRETS_NOT_CONFIGURED');
  if(options.liveOnly&&live.complete&&!pendingNative)return {status:'already_current',liveThrough:live.end_date,liveComplete:true};
  if(!live.run_id){await d.prepare('UPDATE sync_jobs SET run_id=?,run_started_at=? WHERE id=1 AND run_id IS NULL AND lease_token=?').bind(crypto.randomUUID(),Date.now(),token).run();live=(await d.prepare('SELECT * FROM sync_jobs WHERE id=1').first<Job>())!;}
  const plan=failurePlan;
  const primary=plan==='live'?live:(await d.prepare('SELECT * FROM sync_history WHERE id=1').first<Job>())!;
  const sportRecheck=plan==='live'&&!pendingNative?await staleSportCheckpoint(d,live,now,token):null;
  const job=sportRecheck??primary;
  const table=sportRecheck?'live_sport_recheck':plan==='live'?'sync_jobs':'sync_history';
  const advancePage=()=>{if(sportRecheck)job.complete=1;else advance(primary);};
  if(job.complete&&!pendingNative)return {status:'already_current',liveThrough:live.end_date,historyComplete:plan==='history'};
  const adapter=new MiFitnessAdapter(transport,undefined,undefined,{retryStepHeaders:plan==='live'});await adapter.login(env.MI_USER_ID,env.MI_PASS_TOKEN,plan==='live');
  const started=Date.now(),budget=options.budgetMs??45000;
  // A short MCP batch gives pending files their own turn before more metric pages.
  const nativeOnly=pendingNative>0&&(!!job.complete||(options.liveOnly&&budget<nativeStartBudgetMs));
  if(!nativeOnly&&!sportRecheck&&!job.complete)await fetchActivityDetails(env,adapter,...(options.liveOnly?[live.start_date,live.end_date] as [string,string]:[] as []));
  let retryAfter=live.resting_hr_retry_after??null;
  let retryDeferred=false;
  while(!nativeOnly&&pages<(options.maxPages??12)&&!job.complete&&Date.now()-started<budget){const key=keys[job.metric_index];if(!key)throw new CollectorError('SYNC_STATE_INVALID');let page;
   const restingPage=table==='sync_jobs'&&key==='resting_heart_rate';
   const isRetry=restingPage&&retryAfter!==null;
   if(isRetry){
    const wait=Math.max(0,retryAfter!-Date.now());
    if(wait)await new Promise(resolve=>setTimeout(resolve,wait));
    await log(d,'retry_attempt_2',key,job.current_date);
   }
   try{
    failureMetric=key;failureDate=job.current_date;
    page=await adapter.page(key,job.current_date,job.current_date,job.cursor);
   }catch(e){
    const code=safeError(e);
    const detail=e instanceof CollectorError?e.request_failure:undefined;
    if(restingPage&&!isRetry&&code==='NETWORK_FAILURE'&&detail?.stage==='response_headers'&&detail.kind==='timeout'){
     retryAfter=Date.now()+500;
     const saved=await d.prepare('UPDATE sync_jobs SET resting_hr_retry_after=? WHERE id=1 AND lease_token=? AND lease_until>?').bind(retryAfter,token,Date.now()).run();
     if(!saved.meta.changes)throw new CollectorError('SYNC_LEASE_LOST');
     await log(d,'attempt_1_header_timeout',key,job.current_date,0,code);
     if(started+budget-retryAfter<detail.timeout_cap_ms){retryDeferred=true;break;}
     continue;
    }
    await log(d,'failed',key,job.current_date,0,code);await capability(d,key,'error',0,code);if(sportRecheck||['AUTH_EXPIRED','INTERACTIVE_AUTH_REQUIRED','UPSTREAM_HTTP_ERROR','UPSTREAM_RATE_LIMITED','UPSTREAM_BUSINESS_ERROR','INVALID_CLOUD_RESPONSE','RESPONSE_TOO_LARGE','UPSTREAM_RETRY_DEFERRED','NETWORK_FAILURE','UPSTREAM_RETRY_EXHAUSTED','PAGE_RECORD_LIMIT'].includes(code))throw e;failures++;advancePage();await checkpoint(d,job,token,table);pages++;continue;}
   const seen=JSON.parse(job.seen_json) as string[];if(page.hasMore&&(!page.nextKey||page.nextKey===job.cursor||seen.includes(page.nextKey)||seen.length>=100))throw new CollectorError('CURSOR_LOOP');
   await saveRecords(d,key,page.records,Date.now());if(page.rejected?.length)await saveRejectedRecords(d,key,job.current_date,job.current_date,page.rejected,Date.now());touched.add(job.current_date);processed+=page.records.length;pages++;await log(d,'page_committed',key,job.current_date,page.records.length);if(page.rejected?.length){quarantined+=page.rejected.length;await log(d,'page_quarantined',key,job.current_date,page.rejected.length,'SOURCE_RECORDS_QUARANTINED');}await capability(d,key,page.records.length?'data_returned':'no_records_in_range',page.records.length,null);
   if(page.hasMore){job.cursor=page.nextKey;job.seen_json=JSON.stringify([...seen,page.nextKey]);}else advancePage();await checkpoint(d,job,token,table);
   if(isRetry){retryAfter=null;await log(d,'retry_succeeded',key,failureDate);}
  }
  failureMetric=null;failureDate=null;
  for(const date of touched)await summarize(d,date,Date.now());
  const nativeDeadline=nativeOnly?Date.now()+nativeBatchBudgetMs:started+budget;
  const nativeFile=await fetchPendingNativeWorkout(env,adapter,token,live.start_date,live.end_date,nativeDeadline,options.nativeDownload);
  const nativeFiles=await nativeSyncState(env,live.start_date,live.end_date);
  const latest=await d.prepare('SELECT complete,end_date FROM sync_jobs WHERE id=1').first<{complete:number;end_date:string}>();const hist=await d.prepare('SELECT complete FROM sync_history WHERE id=1').first<{complete:number}>();
  const next=sportRecheck&&!sportRecheck.complete?sportRecheck:primary;
  return {retry_deferred:retryDeferred,sync_id:live.run_id,status:latest?.complete&&hist?.complete&&!nativeFiles.pending?'complete':'partial',plan,pages,recordsProcessed:processed,failedPages:failures,quarantinedRecords:quarantined,data_quality:quarantined?'partial_source_records_quarantined':'no_new_quarantined_records',sport_recheck:!!sportRecheck,startDate:primary.start_date,endDate:primary.end_date,liveThrough:latest?.end_date,liveComplete:!!latest?.complete,historyComplete:!!hist?.complete,native_file_batch:nativeFile,native_files:nativeFiles,nextMetric:next.complete?null:keys[next.metric_index],nextDate:next.complete?null:next.current_date,todayIsPartial:true};
 }catch(e){const code=syncErrorCode(e),at=Date.now();await log(d,'failed',null,null,0,code);if(failurePlan==='live'){await d.prepare('UPDATE sync_jobs SET run_error_code=?,updated_at=? WHERE id=1 AND lease_token=?').bind(code,at,token).run();try{await saveSyncFailure(d,live?.run_id??null,e,failureMetric,failureDate,at);}catch{await log(d,'diagnostic_unavailable',null,null,0,'SYNC_DIAGNOSTIC_SAVE_FAILED');}}throw e;}finally{await d.prepare('UPDATE sync_jobs SET lease_token=NULL,lease_until=0 WHERE id=1 AND lease_token=?').bind(token).run();}
}
function advance(j:Job){j.cursor=null;j.seen_json='[]';j.metric_index++;if(j.metric_index>=keys.length){j.metric_index=0;if(j.current_date>j.start_date)j.current_date=addDays(j.current_date,-1);else j.complete=1;}}
async function capability(d:Database,key:string,status:string,count:number,error:string|null){await d.prepare('INSERT INTO metric_capabilities(metric,last_checked,status,last_count,error_code) VALUES(?,?,?,?,?) ON CONFLICT(metric) DO UPDATE SET last_checked=excluded.last_checked,status=excluded.status,last_count=excluded.last_count,error_code=excluded.error_code').bind(key,Date.now(),status,count,error).run();}
async function checkpoint(d:Database,j:PageCheckpoint,token:string,table:'sync_jobs'|'sync_history'|'live_sport_recheck'='sync_jobs'){
 const r=await d.prepare(`UPDATE ${table} SET metric_index=?,current_date=?,cursor=?,seen_json=?,complete=?,updated_at=? ${table==='sync_jobs'?',resting_hr_retry_after=NULL':''} WHERE id=1 AND EXISTS(SELECT 1 FROM sync_jobs WHERE id=1 AND lease_token=? AND lease_until>?)`).bind(j.metric_index,j.current_date,j.cursor,j.seen_json,j.complete,Date.now(),token,Date.now()).run();if(!r.meta.changes)throw new CollectorError('SYNC_LEASE_LOST');
 await d.prepare('UPDATE sync_jobs SET lease_until=? WHERE id=1 AND lease_token=?').bind(Date.now()+180000,token).run();
}
export function validRange(start:unknown,end:unknown,max=90){if(typeof start!=='string'||typeof end!=='string')throw new CollectorError('DATE_PARAMETERS_REQUIRED');const r=dateRange(start,end);if(r.end-r.start>=max*86400)throw new CollectorError('QUERY_RANGE_TOO_LONG');return {start,end};}
export const metricInfo:Record<string,{label:string;unit:string|null;field:string|null}>={steps_daily_aggregate:{label:'云端日步数聚合',unit:'步（待对照）',field:'value'},steps:{label:'步数',unit:'步',field:'steps'},calories:{label:'活动消耗',unit:'kcal（采样值）',field:'active_kcal'},sleep:{label:'睡眠',unit:'分钟',field:'duration_minutes'},heart_rate:{label:'全天心率',unit:'bpm',field:'bpm'},resting_heart_rate:{label:'静息心率',unit:'bpm',field:'bpm'},sport:{label:'运动',unit:'分钟',field:'duration_minutes'},spo2:{label:'血氧',unit:'%',field:'spo2_pct'},stress:{label:'压力',unit:'源评分 0–100',field:'stress_score'},weight:{label:'体重/体成分',unit:null,field:'value'},abnormal_heart_beat:{label:'云端异常心跳事件',unit:'秒',field:'duration_seconds'},intensity:{label:'运动强度',unit:null,field:'value'},valid_stand:{label:'有效站立',unit:null,field:'value'},energy:{label:'能量',unit:null,field:'value'},goal:{label:'目标',unit:null,field:'value'},pai:{label:'PAI',unit:null,field:'value'},blood_pressure:{label:'血压记录',unit:null,field:'value'},blood_sugar:{label:'血糖记录',unit:null,field:'value'},headset:{label:'耳机相关记录',unit:null,field:'value'},vo2_max:{label:'最大摄氧量记录',unit:null,field:'value'},menstruation:{label:'生理周期记录',unit:null,field:'value'}};
function sportFields(raw:string){try{return projectHealth(value(JSON.parse(raw)),0);}catch{return null;}}
export async function queryRecords(env:PersistentEnv,metrics:string[],start:string,end:string,limit=2000,cursor?:string){validRange(start,end);if(!metrics.length||metrics.some(m=>!keys.includes(m as MetricKey)))throw new CollectorError('INVALID_METRIC');if(!Number.isInteger(limit)||limit<1||limit>2000)throw new CollectorError('INVALID_LIMIT');let afterTime=-1,afterId='';if(cursor!==undefined){try{const c=JSON.parse(atob(cursor));if(!Array.isArray(c)||c.length!==2||!Number.isSafeInteger(c[0])||typeof c[1]!=='string'||c[1].length>100)throw 0;afterTime=c[0];afterId=c[1];}catch{throw new CollectorError('INVALID_CURSOR');}}
 const r=await db(env).prepare(`SELECT record_id,metric,recorded_at,date_cn,source_hash,raw_json,clean_json,parse_status,synced_at FROM raw_records WHERE metric IN (${metrics.map(()=>'?').join(',')}) AND date_cn>=? AND date_cn<=? AND (recorded_at>? OR (recorded_at=? AND record_id>?)) ORDER BY recorded_at,record_id LIMIT ?`).bind(...metrics,start,end,afterTime,afterTime,afterId,limit+1).all<{record_id:string;metric:string;recorded_at:number;date_cn:string;source_hash:string;raw_json:string;clean_json:string|null;parse_status:string;synced_at:number}>();const rows=r.results.slice(0,limit),last=rows.at(-1),hrvEvidence=metrics.includes('sleep')?await readHRVEvidence(env,start,end):[];return {records:rows.map(x=>({record_ref:x.record_id,source_ref:x.source_hash,raw_record_tool:'get_raw_record',...(x.metric==='sleep'?{sleep_record_ref:x.record_id,hrv:attachHRVEvidence(sleepHRVFromRaw(x.raw_json),x.date_cn,x.record_id,hrvEvidence)}:{}),...(x.metric==='sport'?{record_ref:x.record_id,source_numeric_fields:sportFields(x.raw_json)}:{}),metric:x.metric,at:x.recorded_at,date:x.date_cn,data:(()=>{const data=normalizedData(x.metric,x.raw_json);if(x.metric==='sleep'&&data)data.hrv=attachHRVEvidence(sleepHRVFromRaw(x.raw_json),x.date_cn,x.record_id,hrvEvidence);return data;})(),field_metadata:fieldSemantics(x.metric,normalizedData(x.metric,x.raw_json)??{}),...(x.metric==='sport'?{source_field_metadata:fieldSemantics('sport',(sportFields(x.raw_json)??{}) as Record<string,unknown>,true)}:{}),status:x.parse_status,syncedAt:x.synced_at})),truncated:r.results.length>limit,next_cursor:r.results.length>limit&&last?btoa(JSON.stringify([last.recorded_at,last.record_id])):null,limit,data_contract:dataContract,source:'xiaomi_cloud',timezone:'Asia/Shanghai'};}
export async function hrvRecords(env:PersistentEnv,start:string,end:string,limit=2000,cursor?:string){
 const page=await queryRecords(env,['sleep'],start,end,limit,cursor);
 const records=page.records.map(r=>({sleep_record_ref:r.sleep_record_ref,date:r.date,recorded_at:r.at,start_at:r.data?.start_at??null,end_at:r.data?.end_at??null,syncedAt:r.syncedAt,...r.hrv!}));
 return {...page,records,supported:true,status:records.some(r=>r.source_fields_present)?'source_fields_available':'no_source_fields_in_page',reason:'SLEEP_SOURCE_HRV_PARTIAL_UNIT_VERIFICATION_ALGORITHM_UNVERIFIED',startDate:start,endDate:end,unit:null,algorithm:null,validated_hrv_metric:false,network_requests_performed:false};
}
export async function availableMetrics(env:PersistentEnv){const d=db(env),counts=(await d.prepare('SELECT metric,COUNT(*) AS records,SUM(CASE WHEN clean_json IS NOT NULL THEN 1 ELSE 0 END) AS parsed,MIN(date_cn) AS first_date,MAX(date_cn) AS latest_date,MAX(recorded_at) AS latest_record_at FROM raw_records GROUP BY metric').all<Record<string,unknown>>()).results,checks=(await d.prepare('SELECT * FROM metric_capabilities').all<Record<string,unknown>>()).results;
 return {metrics:keys.map(metric=>{const c=counts.find(x=>x.metric===metric),check=checks.find(x=>x.metric===metric);return {metric,...metricInfo[metric],records:c?.records??0,parsed:c?.parsed??0,first_date:c?.first_date??null,latest_date:c?.latest_date??null,latest_record_at:c?.latest_record_at??null,status:c?'data_available':check?.status??'not_tested',last_checked:check?.last_checked??null,last_test_status:check?.status??null,error_code:check?.error_code??null,hardware_support:'not_inferred_from_empty_results'};}),hrv:{status:'unverified',source:'sleep.value',reader:'get_hrv_trend',unit:null,algorithm:null,reason:'SLEEP_SOURCE_FIELDS_READABLE_PARTIAL_UNIT_VERIFICATION'},timezone:'Asia/Shanghai',scope:'documented_reference_channels_not_a_complete_vendor_catalogue'};}
export async function daily(env:PersistentEnv,date:string){validRange(date,date,1);return buildDaily(env,date);}
export async function syncStatus(env:PersistentEnv){const d=db(env);const job=await d.prepare('SELECT start_date,end_date,metric_index,"current_date",complete,updated_at,lease_until FROM sync_jobs WHERE id=1').first();const history=await d.prepare('SELECT start_date,end_date,metric_index,"current_date",complete,updated_at FROM sync_history WHERE id=1').first();const logs=(await d.prepare('SELECT at,status,metric,date_cn,record_count,error_code FROM sync_logs ORDER BY id DESC LIMIT 30').all()).results;const counts=(await d.prepare('SELECT metric,COUNT(*) AS records,MIN(date_cn) AS first_date,MAX(date_cn) AS latest_date,SUM(CASE WHEN clean_json IS NULL THEN 1 ELSE 0 END) AS unparsed FROM raw_records GROUP BY metric').all()).results;return {cached_reads_allowed:true,sync_failure_invalidates_cache:false,job,history,logs,counts,native_files:job?await nativeSyncState(env,String(job.start_date),String(job.end_date)):null,quarantine:{records:(await d.prepare('SELECT COUNT(*) AS n FROM ingestion_quarantine').first())?.n??0,latest:(await d.prepare('SELECT quarantine_id AS record_ref,metric,requested_start,requested_end,reason_code,last_seen_at FROM ingestion_quarantine ORDER BY last_seen_at DESC,quarantine_id LIMIT 10').all()).results,raw_tool:'get_raw_record',component:'ingestion_quarantine',latest_limit:10,source_time_not_invented:true,raw_preserved_with_privacy_redactions:true},rawVersions:(await d.prepare('SELECT COUNT(*) AS count FROM raw_versions').first())?.count??0,timezone:'Asia/Shanghai',today:dateCN(Math.floor(Date.now()/1000)),todayIncluded:true,todayIsPartial:true,automaticSyncEnabled:env.PERSIST_SYNC_ENABLED==='true',costReviewBefore:'2027-01-01',credentialsReturned:false};}
export async function weekly(env:PersistentEnv,date:string){validRange(date,date,1);const start=addDays(date,-6),summaries=(await db(env).prepare('SELECT * FROM daily_summary WHERE date_cn>=? AND date_cn<=? ORDER BY date_cn').bind(start,date).all()).results;return {startDate:start,endDate:date,days:summaries,stepsAggregation:'per_day_see_step_semantics',hrv:'unverified',timezone:'Asia/Shanghai'};}
// New read views retain the legacy single-metric/date response shapes by default.
const mcpReadErrors=new Set(['INVALID_METRIC_SELECTION','INVALID_COMPACT','INVALID_DAILY_QUERY']);
function compactRecords(page:Awaited<ReturnType<typeof queryRecords>>){
 const metadata_sets:Array<Record<string,unknown>>=[],known=new Map<string,string>();
 const records=page.records.map(row=>{
  const {field_metadata,source_field_metadata,raw_record_tool,...record}=row;
  const shared={metric:row.metric,field_metadata,...(source_field_metadata?{source_field_metadata}:{})},signature=JSON.stringify(shared);
  let ref=known.get(signature);if(!ref){ref='meta_'+metadata_sets.length;known.set(signature,ref);metadata_sets.push({metadata_ref:ref,...shared});}
  return {...record,metadata_ref:ref};
 });
 return {...page,records,compact:true,metadata_scope:'current_page',metadata_sets,raw_record_tool:'get_raw_record',network_requests_performed:false};
}
async function readMetricQuery(env:PersistentEnv,args:Record<string,unknown>){
 const multiple=args.metrics!==undefined;
 if(multiple=== (args.metric!==undefined))throw new CollectorError('INVALID_METRIC_SELECTION');
 let metrics:string[];
 if(multiple){
  if(!Array.isArray(args.metrics)||args.metrics.length<1||args.metrics.length>keys.length||args.metrics.some(x=>typeof x!=='string')||new Set(args.metrics).size!==args.metrics.length)throw new CollectorError('INVALID_METRIC_SELECTION');
  metrics=args.metrics as string[];
 }else{if(typeof args.metric!=='string')throw new CollectorError('INVALID_METRIC_SELECTION');metrics=[args.metric];}
 if(metrics.some(m=>!keys.includes(m as MetricKey)))throw new CollectorError('INVALID_METRIC');
 if(args.compact!==undefined&&typeof args.compact!=='boolean')throw new CollectorError('INVALID_COMPACT');
 if(args.cursor!==undefined&&typeof args.cursor!=='string')throw new CollectorError('INVALID_CURSOR');
 const range=validRange(args.start_date,args.end_date,multiple&&metrics.some(m=>m==='heart_rate'||m==='resting_heart_rate')?31:90);
 const limit=args.limit===undefined?(multiple?200:2000):typeof args.limit==='number'?args.limit:NaN;
 const page=await queryRecords(env,metrics,range.start,range.end,limit,args.cursor as string|undefined);
 return (args.compact??multiple)?compactRecords(page):page;
}
async function readDailyQuery(env:PersistentEnv,args:Record<string,unknown>){
 if(args.date!==undefined){
  if(typeof args.date!=='string'||args.start_date!==undefined||args.end_date!==undefined)throw new CollectorError('INVALID_DAILY_QUERY');
  return daily(env,args.date);
 }
 if(typeof args.start_date!=='string'||typeof args.end_date!=='string')throw new CollectorError('INVALID_DAILY_QUERY');
 const range=validRange(args.start_date,args.end_date,7),days=[];
 for(let date=range.start;date<=range.end;date=addDays(date,1)){
  const r=await daily(env,date);
  days.push({date:r.date,day_status:r.day_status,summary:r.summary,steps:r.metrics.steps,field_metadata:r.field_metadata,quality:r.quality,sync:r.sync,hrv:r.hrv});
 }
 return {start_date:range.start,end_date:range.end,days,max_days:7,view:'facts_from_current_cache',details_tools:['get_metric_records','get_hrv_trend'],data_contract:dataContract,source:'xiaomi_cloud_cache',timezone:'Asia/Shanghai',network_requests_performed:false};
}
const dates={start_date:{type:'string',description:'北京时间起始日期 YYYY-MM-DD'},end_date:{type:'string',description:'北京时间结束日期 YYYY-MM-DD，可包含今天'}},paging={cursor:{type:'string',maxLength:1024},limit:{type:'integer',minimum:1,maximum:2000}};
const definitions:Array<{name:string;props:Record<string,unknown>;description:string}>=[
 {name:'trigger_sync',props:{sync_id:{type:'string',description:'首调用省略；partial 时传回同一 sync_id 继续，禁止重开任务。'},retry_failed:{type:'boolean',description:'默认false。仅在用户明确要求恢复或重试失败任务时设为true，保留原断点；本次再失败立即停止，不得自动重复。'}},description:'写入工具：按用户明确同步请求刷新北京时间今天和昨天的全部已有指标，每次有限批次，并复用本次会话获取最多1条窗口内缺失的原生运动文件。已有文件及失败/空响应不自动重抓。partial 时在预算内以同一sync_id接续；已有缓存始终可读，不能因另一个日期或指标失败拒绝读取。running时查询get_sync_progress；busy且请求未启动时等待后重新trigger_sync，失败立即停止；用户明确要求恢复时按failure_recovery以同一ID和retry_failed=true恢复一次，不自动重试登录。两分钟内复用完成结果，保留独立历史回填断点。'},
 {name:'get_sync_progress',props:{sync_id:{type:'string',description:'可省略以查看当前实时同步；传回trigger_sync返回的ID。'}},description:'只读同步进度、分日指标成功/空结果/失败、原生运动文件状态、最新数据时间、失败诊断（若有）及显式恢复参数。该工具不执行同步；partial按预算接续，running等待，failed仅停止采集。按date_collection_status和字段质量读取已有缓存，不把全局失败当作缓存不可用。'},
 {name:'get_daily_summary',props:{date:{type:'string',description:'兼容单日完整数据；与start_date/end_date二选一。'},...dates},description:'只读每日事实数据，含已核验日步数口径、睡眠、心率、HRV字段、单位与缓存质量；不做健康评价。传date保留原单日响应，或成对传start_date/end_date读取最多7日精简数据供AI组织报告。无需先同步；刷新失败仍可读已有数据，按字段质量说明缺失，空结果不代表零。'},
 {name:'get_sleep_records',props:{...dates,...paging},description:'只读睡眠记录与分期，最多90天，支持游标。'},
 {name:'get_hrv_trend',props:{...dates,...paging},description:'分页读取缓存睡眠HRV原始字段，最多90天；五个汇总字段按所有者App对账为ms；其余字段单位及算法未验证，含零占位记录，不从心率推算。'},
 {name:'get_heart_rate',props:{...dates,...paging},description:'只读全天及静息心率，最多31天，每页最多2000条，使用next_cursor读取后续页。'},
 {name:'get_activity_records',props:{...dates,...paging},description:'只读运动记录，最多90天。'},
 {name:'get_weekly_report',props:{date:{type:'string'}},description:'截至指定日的七天结构化记录报告，未验证汇总明确标记。'},
 {name:'get_sync_status',props:{...dates,metric:{type:'string',enum:[...keys]}},description:'不传参数时兼容原有同步状态。可选成对传日期范围（最多31天）和metric，读取逐日缓存覆盖与最近同步结果；空页、失败、未检查分别标记，上传完整性保持unknown，不触发同步。'},
 {name:'get_raw_record',props:{record_ref:{type:'string'},offset:{type:'integer',minimum:0},limit:{type:'integer',minimum:256,maximum:16384},snapshot_hash:{type:'string',pattern:'^[a-f0-9]{64}$'},component:{type:'string',enum:['metric_record','activity_operational','ingestion_quarantine']}},description:'只读缓存原始JSON，保留未知字段、原值和长数组，移除凭据/身份/位置/URL。component默认metric_record；activity_operational读取完整运动附加响应，ingestion_quarantine读取隔离原文（引用见get_sync_status）。旧投影缓存缺原文会明确返回，不触发补采。通过明细record_ref读取；跟随next_offset并传同一snapshot_hash拼接raw_json_chunk，完成后解析JSON。RECORD_CHANGED_RESTART时从0重读，不触发云端采集。'},
 {name:'list_available_metrics',props:{},description:'列出21种参考项目数据渠道及本账号实际有数据/空结果/错误/尚未测试状态，HRV另行标记未验证。'},
 {name:'get_metric_records',props:{metrics:{type:'array',items:{type:'string',enum:[...keys]},minItems:1,maxItems:keys.length,uniqueItems:true,description:'推荐：一个或多个指标；心率和静息心率可一起读取。与metric二选一。'},metric:{type:'string',enum:[...keys],description:'兼容原单指标调用，与metrics二选一。'},...dates,...paging,compact:{type:'boolean',description:'metrics调用默认true，页级metadata_sets保留逐记录元数据差异；旧metric调用默认false保持原响应。'}},description:'按metrics分页读取缓存明细，支持多指标；默认每页200条，next_cursor翻页，包含心率时最多31天，否则90天。共同字段元数据在metadata_sets，记录通过metadata_ref引用；原文用record_ref读取。旧metric调用保留原结构、2000条默认页大小及原范围。不触发同步，未知单位不猜测。'},
 {name:'get_steps_records',props:{...dates,...paging},description:'读取步数、距离与消耗采样明细；单条不是当日累计。'},
 {name:'get_spo2_records',props:{...dates,...paging},description:'读取实际返回的血氧百分比记录，空结果不代表硬件不支持。'},
 {name:'get_stress_records',props:{...dates,...paging},description:'读取源压力评分记录，保留0分，不作医学诊断。'},
 {name:'get_activity_heart_rate_samples',props:{record_ref:{type:'string',maxLength:100},offset:{type:'integer',minimum:0,maximum:21600},limit:{type:'integer',minimum:1,maximum:2000}},description:'只读原生运动心率缓存；不可用时使用分钟采样。用next_offset分页获取完整曲线，返回时间戳和BPM，不联网。'},
 {name:'get_activity_heart_rate_analysis',props:{record_ref:{type:'string',maxLength:100}},description:'只读缓存运动心率分析：观察峰值/源峰值、采样间隔、固定BPM分布、源训练负荷可信度及运动后观察。无动作起止时间不推测组间恢复；不触发小米请求。'},
 {name:'get_activity_detail',props:{record_ref:{type:'string',maxLength:100},include_samples:{type:'boolean'},sample_limit:{type:'integer',minimum:1,maximum:2000}},description:'按运动记录record_ref读取单次运动详情与可选心率采样；series_source仅描述heart_rate_samples；原生native_heart_rate_samples来源见native_curve.series_source。完整曲线用get_activity_heart_rate_samples分页读取，不触发采集。'},
 {name:'get_steps_audit',props:{...dates},description:'最多31天，核对手机参考步数、云端日聚合及各来源计算口径，只读不修改数据。'},
 {name:'get_body_measurements',props:{...dates,...paging},description:'读取体重/体成分源数值；尚未核实的单位明确标注。'}
];
const commonTools=new Set(['trigger_sync','get_sync_progress','get_sync_status','list_available_metrics','get_metric_records','get_raw_record','get_daily_summary','get_hrv_trend','get_activity_detail','get_activity_heart_rate_samples']);
const compatibleMcpTools=definitions.map(x=>({name:x.name,description:x.description,annotations:{readOnlyHint:x.name!=='trigger_sync',destructiveHint:false,openWorldHint:x.name==='trigger_sync',...(x.name==='trigger_sync'?{idempotentHint:false}:{})},inputSchema:{type:'object',properties:x.props,required:['get_sync_status','get_daily_summary'].includes(x.name)?[]:x.name==='get_metric_records'?['start_date','end_date']:Object.keys(x.props).filter(k=>!['cursor','limit','include_samples','sample_limit','sync_id','retry_failed','offset','snapshot_hash','component'].includes(k)),additionalProperties:false,...(x.name==='get_metric_records'?{oneOf:[{required:['metric']},{required:['metrics']}]}:{}),...(x.name==='get_daily_summary'?{oneOf:[{required:['date'],not:{anyOf:[{required:['start_date']},{required:['end_date']}]}},{required:['start_date','end_date'],not:{required:['date']}}]}:{})}}));
// Discovery is intentionally small. Cached legacy names still use their original
// dispatcher and validation, rather than being redirected to changed responses.
export const mcpTools=compatibleMcpTools.filter(x=>commonTools.has(x.name));
export async function toolCall(env:PersistentEnv,name:string,args:Record<string,unknown>){const tool=compatibleMcpTools.find(t=>t.name===name);if(!tool)throw new CollectorError('UNKNOWN_TOOL');if(!args||typeof args!=='object'||Array.isArray(args)||Object.keys(args).some(k=>!Object.keys(tool.inputSchema.properties).includes(k)))throw new CollectorError('INVALID_ARGUMENTS');if(name==='get_raw_record'){if(typeof args.record_ref!=='string'||args.offset!==undefined&&typeof args.offset!=='number'||args.limit!==undefined&&typeof args.limit!=='number'||args.snapshot_hash!==undefined&&typeof args.snapshot_hash!=='string'||args.component!==undefined&&typeof args.component!=='string')throw new CollectorError('INVALID_ARGUMENTS');return rawRecord(env,args.record_ref,args.offset as number|undefined,args.limit as number|undefined,args.snapshot_hash as string|undefined,args.component as string|undefined);}if(name==='trigger_sync'||name==='get_sync_progress'){if((args.sync_id!==undefined&&typeof args.sync_id!=='string')||(args.retry_failed!==undefined&&typeof args.retry_failed!=='boolean'))throw new CollectorError('INVALID_ARGUMENTS');return name==='trigger_sync'?triggerSync(env,args.sync_id as string|undefined,undefined,undefined,args.retry_failed===true):getSyncProgress(env,args.sync_id as string|undefined);}if(name==='get_activity_heart_rate_samples'){if(typeof args.record_ref!=='string'||args.offset!==undefined&&typeof args.offset!=='number'||args.limit!==undefined&&typeof args.limit!=='number')throw new CollectorError('INVALID_ARGUMENTS');return activityHeartRateSamples(env,args.record_ref,args.offset as number|undefined,args.limit as number|undefined);}if(name==='get_activity_heart_rate_analysis'){if(typeof args.record_ref!=='string')throw new CollectorError('INVALID_ARGUMENTS');return activityHeartRateAnalysis(env,args.record_ref);}if(name==='get_activity_detail'){if(typeof args.record_ref!=='string'||(args.include_samples!==undefined&&typeof args.include_samples!=='boolean')||(args.sample_limit!==undefined&&typeof args.sample_limit!=='number'))throw new CollectorError('INVALID_ARGUMENTS');return activityDetail(env,args.record_ref,args.include_samples as boolean|undefined,args.sample_limit as number|undefined);}if(name==='get_steps_audit'){const r=validRange(args.start_date,args.end_date,31);return (await stepsAudit(env,r.start,r.end)).result;}if(name==='get_sync_status'){const status=await syncStatus(env);if(args.start_date===undefined&&args.end_date===undefined&&args.metric===undefined)return status;const r=validRange(args.start_date,args.end_date,31);if(args.metric!==undefined&&typeof args.metric!=='string')throw new CollectorError('INVALID_METRIC');return {...status,coverage:await dataCoverage(env,r.start,r.end,args.metric as string|undefined)};}if(name==='list_available_metrics')return availableMetrics(env);if(name==='get_daily_summary')return readDailyQuery(env,args);if(name==='get_weekly_report')return weekly(env,String(args.date??''));if(name==='get_metric_records')return readMetricQuery(env,args);const {start,end}=validRange(args.start_date,args.end_date,name==='get_heart_rate'?31:90);if(name==='get_hrv_trend'){if(args.cursor!==undefined&&typeof args.cursor!=='string')throw new CollectorError('INVALID_CURSOR');return hrvRecords(env,start,end,args.limit===undefined?2000:typeof args.limit==='number'?args.limit:NaN,args.cursor as string|undefined);}
 const map:Record<string,string[]>={get_sleep_records:['sleep'],get_heart_rate:['heart_rate','resting_heart_rate'],get_activity_records:['sport'],get_steps_records:['steps'],get_spo2_records:['spo2'],get_stress_records:['stress'],get_body_measurements:['weight']};const metrics=map[name];if(args.cursor!==undefined&&typeof args.cursor!=='string')throw new CollectorError('INVALID_CURSOR');return queryRecords(env,metrics,start,end,args.limit===undefined?2000:typeof args.limit==='number'?args.limit:NaN,args.cursor as string|undefined);}
export async function rpc(env:PersistentEnv,body:Record<string,unknown>){const id=body.id??null,params=body.params as Record<string,unknown>|undefined;try{if(body.method==='server/discover')return {jsonrpc:'2.0',id,result:{supportedVersions:['2026-07-28'],capabilities:{tools:{}}}};if(body.method==='initialize')return {jsonrpc:'2.0',id,result:{protocolVersion:'2026-07-28',capabilities:{tools:{}},serverInfo:{name:'xiaomi-personal-health',version:'2.0.0'}}};if(body.method==='tools/list')return {jsonrpc:'2.0',id,result:{tools:mcpTools}};if(body.method==='tools/call'){const result=await toolCall(env,String(params?.name??''),(params?.arguments??{}) as Record<string,unknown>);return {jsonrpc:'2.0',id,result:{content:[{type:'text',text:JSON.stringify(result)}],structuredContent:result,isError:false}};}if(body.method==='ping')return {jsonrpc:'2.0',id,result:{}};return {jsonrpc:'2.0',id,error:{code:-32601,message:'METHOD_NOT_FOUND'}};}catch(e){return {jsonrpc:'2.0',id,result:{isError:true,content:[{type:'text',text:JSON.stringify({error:e instanceof CollectorError&&(rawReadErrors.has(e.code)||mcpReadErrors.has(e.code))?e.code:'INVALID_QUERY_OR_DATABASE_UNAVAILABLE'})}]}};}}

// Operator-only bounded repair of a previously rejected high-frequency page.
export async function repairHeartPageLimit(env:PersistentEnv){const d=db(env);return d.prepare(`UPDATE sync_jobs SET metric_index=3,current_date=start_date,cursor=NULL,seen_json='[]',complete=0,updated_at=? WHERE id=1 AND complete=1 AND lease_until<=? AND EXISTS (SELECT 1 FROM sync_logs l WHERE l.metric='heart_rate' AND l.status='failed' AND l.error_code='INVALID_PAGE' AND NOT EXISTS(SELECT 1 FROM sync_logs n WHERE n.metric=l.metric AND n.date_cn=l.date_cn AND n.id>l.id))`).bind(Date.now(),Date.now()).run();}

export async function rebuildQuality(env:PersistentEnv,start:string,end:string){validRange(start,end,31);const d=db(env),token=crypto.randomUUID();const acquired=await d.prepare('UPDATE sync_jobs SET lease_token=?,lease_until=? WHERE id=1 AND lease_until<=?').bind(token,Date.now()+180000,Date.now()).run();if(!acquired.meta.changes)throw new CollectorError('SYNC_BUSY');
 const fingerprint=async()=>{const r=(await d.prepare("SELECT record_id,raw_json FROM raw_records WHERE metric<>'steps_daily_aggregate' ORDER BY record_id").all()).results;return {records:r.length,sha256:await hash(JSON.stringify(r))};};
 try{const before=await fingerprint(),versionsBefore=(await d.prepare('SELECT COUNT(*) AS n FROM raw_versions').first())?.n;const a=new MiFitnessAdapter(nativeFetcher(true),undefined,undefined,{totalWaitMs:1500,maxWaitMs:1000});await a.login(env.MI_USER_ID!,env.MI_PASS_TOKEN!);const page=await a.page('steps_daily_aggregate',start,end,null);if(page.hasMore)throw new CollectorError('REPORT_PAGE_NOT_COMPLETE');await saveRecords(d,'steps_daily_aggregate',page.records,Date.now());
 const rows=(await d.prepare("SELECT record_id,metric,raw_json FROM raw_records WHERE metric IN ('sleep','sport') AND date_cn>=? AND date_cn<=?").bind(start,end).all<{record_id:string;metric:MetricKey;raw_json:string}>()).results;const updates:Statement[]=[];for(const r of rows){try{const p=parseRecord(r.metric,JSON.parse(r.raw_json));updates.push(d.prepare("UPDATE raw_records SET clean_json=?,parse_status='parsed',date_cn=? WHERE record_id=?").bind(JSON.stringify(p.data),p.date,r.record_id));}catch{updates.push(d.prepare("UPDATE raw_records SET clean_json=NULL,parse_status='schema_unverified' WHERE record_id=?").bind(r.record_id));}}for(let i=0;i<updates.length;i+=50)await d.batch(updates.slice(i,i+50));
 const verified=await (await import('./step-audit.js')).verifySteps(env,start,end);const range=dateRange(start,end);for(let t=range.start;t<=range.end;t+=86400)await summarize(d,dateCN(t),Date.now());const after=await fingerprint();if(before.sha256!==after.sha256)throw new CollectorError('RAW_PRESERVATION_CHECK_FAILED');return {status:'complete',start_date:start,end_date:end,daily_reports_saved:page.records.length,normalized_records_rebuilt:rows.length,steps_verification:verified,raw_before:before,raw_after:after,raw_preserved:true,raw_versions_before:versionsBefore,raw_versions_after:(await d.prepare('SELECT COUNT(*) AS n FROM raw_versions').first())?.n,parser_version:'quality-v2'};
 }finally{await d.prepare('UPDATE sync_jobs SET lease_token=NULL,lease_until=0 WHERE id=1 AND lease_token=?').bind(token).run();}
}
