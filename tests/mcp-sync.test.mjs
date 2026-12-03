import test from 'node:test';import assert from 'node:assert/strict';import {readFile} from 'node:fs/promises';import {Miniflare} from 'miniflare';import {triggerSync,getSyncProgress,rpc,toolCall} from '../worker/index.js';
let mf,db,env;let calls=0,logins=0;const now=Date.now();
const transport=async(url)=>{calls++;const host=new URL(url).hostname;if(host==='account.xiaomi.com'){logins++;return new Response('&&&START&&&'+JSON.stringify({code:0,userId:'synthetic-owner',passToken:'synthetic-session',ssecurity:btoa('0123456789012345'),location:'https://sts-hlth.io.mi.com/healthapp/sts'}));}if(host==='sts-hlth.io.mi.com')return new Response(null,{headers:{'Set-Cookie':'serviceToken=synthetic-only; Path=/; Secure'}});return Response.json({code:0,result:{data_list:[],sport_records:[],has_more:false}});};
test.before(async()=>{mf=new Miniflare({modules:true,scriptPath:new URL('../worker/index.js',import.meta.url).pathname,compatibilityDate:'2026-08-06',d1Databases:['DB'],outboundService:()=>{throw Error('REAL_NETWORK_FORBIDDEN');}});db=await mf.getD1Database('DB');for(const s of (await readFile(new URL('../db/schema.sql',import.meta.url),'utf8')).split(';').map(x=>x.trim()).filter(Boolean))await db.prepare(s).run();env={DB:db,PERSIST_SYNC_ENABLED:'true',MI_USER_ID:'synthetic-owner',MI_PASS_TOKEN:'synthetic-secret'};});test.beforeEach(async()=>{for(const t of ['sync_jobs','sync_history','sync_logs','raw_records','raw_versions','activity_details','daily_summary'])await db.prepare('DELETE FROM '+t).run();calls=0;logins=0;});test.after(()=>mf.dispose());
test('bounded incremental trigger resumes same ID, completes 42 metric-days, preserves history checkpoint and reuses fresh result',async()=>{await db.prepare("INSERT INTO sync_history(id,start_date,end_date,metric_index,current_date,cursor,updated_at) VALUES(1,'2025-01-01','2026-01-01',3,'2025-12-01','synthetic-history-cursor',123)").run();const before=await db.prepare('SELECT * FROM sync_history').first();let r=await triggerSync(env,undefined,transport,now);assert.equal(r.status,'partial',JSON.stringify(r));assert.equal(r.progress.completed_metric_days,8);const id=r.sync_id;assert.match(id,/^[0-9a-f-]{36}$/);let loops=1;while(!r.complete&&loops++<8){r=await triggerSync(env,id,transport,now);assert.equal(r.sync_id,id);}assert.equal(r.status,'completed');assert.equal(r.progress.completed_metric_days,42);assert.equal(r.successful_metrics.length,42);assert.equal(r.failed_metrics.length,0);assert.equal(r.scope.history_included,false);assert.equal(r.timestamp_units.latest_data_at,'unix_second');assert.equal(r.timestamp_units.updated_at,'unix_millisecond');assert.equal(r.data_analysis_allowed,true);assert.deepEqual(await db.prepare('SELECT * FROM sync_history').first(),before);const n=calls;assert.equal((await triggerSync(env,undefined,transport,now)).reused_recent_result,true);assert.equal((await triggerSync(env,id,transport,now+600000)).status,'completed');assert.equal(calls,n);const read=await getSyncProgress(env,id);assert.equal(read.complete,true);assert.equal(calls,n);});
test('concurrent trigger coalesces before any login, and read-only progress never advances checkpoints',async()=>{const r=await triggerSync(env,undefined,transport,now);await db.prepare('UPDATE sync_jobs SET lease_until=? WHERE id=1').bind(Date.now()+60000).run();const n=calls,before=await db.prepare('SELECT metric_index FROM sync_jobs').first();const busy=await triggerSync(env,r.sync_id,transport,now);assert.equal(busy.status,'running');assert.equal(busy.sync_id,r.sync_id);await getSyncProgress(env,r.sync_id);assert.equal(calls,n);assert.deepEqual(await db.prepare('SELECT metric_index FROM sync_jobs').first(),before);});
test('auth failure returns fixed code, stops before health access, does not auto-retry, explicit retry resumes same cursor',async()=>{let rejects=0;const reject=async()=>{rejects++;return new Response('&&&START&&&'+JSON.stringify({code:70016}));};const bad=await triggerSync(env,undefined,reject,now);assert.equal(bad.status,'failed');assert.equal(bad.complete,false);assert.equal(bad.error_code,'LOGIN_REJECTED');assert.equal(rejects,1);await triggerSync(env,bad.sync_id,reject,now);assert.equal(rejects,1);const good=await triggerSync(env,bad.sync_id,transport,now,true);assert.equal(good.status,'partial');assert.equal(good.sync_id,bad.sync_id);assert.equal(good.progress.completed_metric_days,8);});
test('historical lease reports unstarted busy request, requiring retry of trigger rather than accepting old completion',async()=>{let r=await triggerSync(env,undefined,transport,now);for(let i=0;!r.complete&&i<8;i++)r=await triggerSync(env,r.sync_id,transport,now);assert.equal(r.status,'completed',JSON.stringify(r));await db.prepare('UPDATE sync_jobs SET lease_until=? WHERE id=1').bind(now+60000).run();const n=calls,busy=await triggerSync(env,undefined,transport,now);assert.equal(busy.status,'busy');assert.equal(busy.requested_sync_started,false);assert.equal(busy.next_action,'wait_then_retry_trigger_sync_without_id');assert.equal(busy.complete,false);assert.equal(calls,n);});
test('stale IDs and invalid fields cannot start a new task; only trigger is marked as a write tool',async()=>{const r=await triggerSync(env,undefined,transport,now),n=calls;const p=await triggerSync(env,'00000000-0000-4000-8000-000000000000',transport,now);assert.equal(p.status,'superseded');assert.equal(calls,n);await assert.rejects(toolCall(env,'trigger_sync',{sync_id:12}));await assert.rejects(toolCall(env,'trigger_sync',{retry_failed:'true'}));await assert.rejects(toolCall(env,'get_sync_progress',{retry_failed:true}));const list=(await rpc(env,{method:'tools/list',id:1})).result.tools;assert.equal(list.length,10);assert.deepEqual(list.filter(x=>!x.annotations.readOnlyHint).map(x=>x.name),['trigger_sync']);assert.equal(list.find(x=>x.name==='trigger_sync').annotations.destructiveHint,false);assert.equal(r.today_is_partial,true);});
test('completed empty sync reports completion age independently and does not assert upstream missing upload',async()=>{let r=await triggerSync(env,undefined,transport,now);for(let i=0;!r.complete&&i<8;i++)r=await triggerSync(env,r.sync_id,transport,now);const p=await getSyncProgress(env,r.sync_id,now+3600000);assert.equal(p.task_completed_at,p.updated_at);assert(p.task_age_seconds>=3500);assert(p.successful_metrics.every(m=>m.status==='no_records'&&m.empty_result_reason==='EMPTY_RESPONSE_UPLOAD_STATE_UNKNOWN'&&m.upload_state==='unknown'));assert.equal(p.latest_data_at,null);assert.equal(p.upstream_upload_complete,'unknown');});

for(const [name,mode,expected] of [
  ['same','same',false], ['different','different',true], ['account rejected','reject',null],
  ['STS failed','sts',null], ['missing returned value','missing',null],
  ['invalid returned value','invalid',null], ['log sink unavailable','sink',true],
]){
  test('trigger_sync passToken observation: '+name,async(t)=>{
    const messages=[];
    t.mock.method(console,'info',(...args)=>{
      messages.push(args);
      if(mode==='sink'&&args[0]==='{"passToken_changed":true}')throw Error('fixture-log-sink');
    });
    const upstream=async(url,init)=>{
      const host=new URL(url).hostname;
      if(host==='account.xiaomi.com'){
        const payload={code:mode==='reject'?70016:0,userId:'fixture-owner',
          passToken:mode==='same'?env.MI_PASS_TOKEN:'fixture-returned',
          location:'https://sts-hlth.io.mi.com/healthapp/sts',ssecurity:btoa('0123456789012345')};
        if(mode==='missing')delete payload.passToken;
        if(mode==='invalid')payload.passToken='invalid cookie';
        return new Response('&&&START&&&'+JSON.stringify(payload));
      }
      if(host==='sts-hlth.io.mi.com'&&mode==='sts')return new Response(null,{status:403});
      if(!['sts-hlth.io.mi.com','hlth.io.mi.com'].includes(host))throw Error('UNEXPECTED_HOST');
      return transport(url,init);
    };
    t.mock.method(globalThis,'fetch',upstream);
    const reply=await rpc(env,{id:1,method:'tools/call',params:{name:'trigger_sync',arguments:{}}});
    const result=reply.result.structuredContent;
    assert.equal(result.status,expected===null?'failed':'partial');
    const observed=messages.filter(([line])=>JSON.parse(line).event!=='xiaomi_cloud_request');
    assert.deepEqual(observed,expected===null?[]:[[JSON.stringify({passToken_changed:expected})]]);
    const output=JSON.stringify(messages);
    for(const secret of [env.MI_PASS_TOKEN,env.MI_USER_ID,'fixture-returned','fixture-owner',
      'invalid cookie','synthetic-only',btoa('0123456789012345')]){
      assert.equal(output.includes(secret),false,'synthetic credential found in log');
    }
  });
}
