import test from 'node:test';
import assert from 'node:assert/strict';
import {syncTelegram} from '../lib/poll-telegram.mjs';
import {b64,seal} from '../lib/vault.mjs';
const master=b64(new Uint8Array(32).fill(9)),user='owner',config={master,ownerEmail:'owner@example.test'};
const request=()=>new Request('https://fixture.invalid/mcp',{headers:{'oai-authenticated-user-id':user,'oai-authenticated-user-email':config.ownerEmail}});
const unpack=r=>JSON.parse(r.content[0].text);
async function fixture(pages){
 const credential=await seal(master,user,'123456789:FAKE_OFFLINE_TOKEN_0000000000');
 const f={time:100000,cursor:null,records:[],calls:[],lastBatchCount:null,release:null,leased:false};
 f.polls={acquire:async()=>{if(f.leased)return null;f.leased=true;return {fence:1,cursor:f.cursor,leaseUntil:160000};},commit:async(_u,_f,_n,records,next,batchSize)=>{f.records.push(...records);f.cursor=next??f.cursor;f.lastBatchCount=batchSize;return true;},release:async(_u,_f,success,pause)=>{f.release={success,pause};return true;}};
 f.transport=async(url,options)=>{const method=url.split('/').at(-1),body=JSON.parse(options.body);f.calls.push({method,body});if(method==='getWebhookInfo')return Response.json({ok:true,result:{url:''}});assert.equal(body.offset,f.cursor??undefined,'offset must reflect a previously durable commit');const page=pages.shift();if(page instanceof Error)throw page;return Response.json({ok:true,result:page});};
 f.run=async()=>unpack(await syncTelegram(request(),config,{get:async()=>credential},f.polls,f.transport,()=>f.time));return f;
}
const batch=(start,count)=>Array.from({length:count},(_,i)=>({update_id:start+i,business_message:{text:'fixture'}}));
test('nonempty short page is durably stored then a real empty page proves drained',async()=>{const f=await fixture([batch(1,1),[]]);assert.deepEqual(await f.run(),{state:'stored',receivedCount:1,backlogPossible:false});assert.equal(f.calls.length,3);assert.equal(f.lastBatchCount,0);assert.equal(f.cursor,2);assert.equal(f.records.length,1);});
test('three-page budget persists every page and leaves sender drain gate closed',async()=>{const f=await fixture([batch(1,10),batch(11,10),batch(21,10)]);assert.deepEqual(await f.run(),{state:'stored',receivedCount:30,backlogPossible:true});assert.equal(f.calls.length,4);assert.equal(f.cursor,31);assert.equal(f.lastBatchCount,10);assert.equal(f.records.length,30);});
test('error after durable first page pauses without retry or cursor rollback',async()=>{const f=await fixture([batch(1,2),new Error('private transport detail')]);assert.deepEqual(await f.run(),{state:'paused',reason:'telegram_transport_failed'});assert.equal(f.cursor,3);assert.equal(f.records.length,2);assert.equal(f.lastBatchCount,2);assert.equal(f.calls.length,3);assert.equal(f.release.success,null);assert.equal(f.release.pause,'telegram_transport_failed');});
test('commit failure prevents requesting the next page',async()=>{const f=await fixture([batch(1,1),[]]);f.polls.commit=async()=>false;assert.equal((await f.run()).reason,'storage_commit_failed');assert.equal(f.calls.length,2);assert.equal(f.cursor,null);});
test('time budget stops after durable nonempty page without claiming drained',async()=>{const f=await fixture([batch(1,1),[]]);const commit=f.polls.commit;f.polls.commit=async(...args)=>{const result=await commit(...args);f.time=140001;return result;};assert.deepEqual(await f.run(),{state:'stored',receivedCount:1,backlogPossible:true});assert.equal(f.calls.length,2);assert.equal(f.lastBatchCount,1);});
test('concurrent invocation cannot create another drain loop',async()=>{const f=await fixture([batch(1,1),[]]);const results=await Promise.all([f.run(),f.run()]);assert.equal(results.filter(r=>r.state==='stored').length,1);assert.equal(results.filter(r=>r.state==='not_acquired').length,1);assert.equal(f.calls.length,3);});
test('request covers all Business variants and the cursor advances even across discarded non-Business updates',async()=>{
 const f=await fixture([[{update_id:1,message:{text:'out-of-scope fixture'}}],[]]);
 assert.deepEqual(await f.run(),{state:'stored',receivedCount:0,backlogPossible:false});
 assert.equal(f.cursor,2);
 assert.deepEqual(f.records,[]);
 const pulls=f.calls.filter(({method})=>method==='getUpdates');
 assert.equal(pulls[1].body.offset,2);
 assert.deepEqual(pulls[0].body.allowed_updates,['business_connection','business_message','edited_business_message','deleted_business_messages']);
});
