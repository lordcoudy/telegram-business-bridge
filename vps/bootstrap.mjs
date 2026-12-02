import {lstat} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {openSqlite} from './sqlite.mjs';
import {makeVpsRuntime} from './runtime.mjs';
import {createNonceStore} from './gateway-auth.mjs';
import {createApplication} from './application.mjs';
import {createHttpsServer} from './https-server.mjs';
import {createLoopbackServer} from './loopback-server.mjs';
import {syncTelegram} from '../lib/poll-telegram.mjs';

export async function openRuntime(configuration){
 const info=await lstat(configuration.databasePath);if(!info.isFile())throw Error('database_missing');
 const DB=openSqlite(configuration.databasePath);
 try{
  // Startup only opens state initialized for this release.
  await DB.prepare('SELECT nonce FROM vps_gateway_nonce LIMIT 0').all();
  await DB.prepare('SELECT user_id FROM telegram_poll_state LIMIT 0').all();
  const baseline = await DB.prepare('SELECT 1 AS present FROM vps_schema_migrations WHERE name=?').bind('0000_bridge.sql').first();
  if (!baseline) throw Error('incompatible_database');
  return {DB,runtime:makeVpsRuntime({DB,config:configuration.runtimeConfig})};
 }catch(error){DB.close();throw error;}
}
export async function receiveOnce(configuration,{transport}={}){
 if(configuration.activated!==true)throw Error('migration_not_activated');
 if(typeof transport!=='function')throw Error('explicit_transport_required');
 const {DB,runtime}=await openRuntime(configuration);
 try{
  const request=new Request(configuration.authentication.audience+'/mcp',{method:'POST',headers:{'content-type':'application/json','oai-authenticated-user-id':configuration.authentication.ownerId,'oai-authenticated-user-email':configuration.authentication.ownerEmail},body:'{}'});
  const result=await syncTelegram(request,runtime.config,runtime.store,runtime.polls,transport);
  const state=await runtime.polls.status(configuration.authentication.ownerId);
  let payload;try{payload=JSON.parse(result.content?.find(item=>item.type==='text')?.text);}catch{}
  const outcome=['stored','not_acquired','paused'].includes(payload?.state)?payload.state:'error';
  return {ok:outcome==='stored'&&result.isError!==true,outcome,skipped:outcome==='not_acquired',lastSuccess:state.lastSuccess,lastBatchCount:state.lastBatchCount,pausedReason:state.pausedReason};
 }finally{DB.close();}
}
export async function serve(configuration,{transport}={}){
 if(typeof transport!=='function')throw Error('explicit_transport_required');
 const {DB,runtime}=await openRuntime(configuration);
 const application=createApplication({runtime,authentication:{...configuration.authentication,nonces:createNonceStore(DB)},transport,activated:configuration.activated});
 let server;
 try{
  if(!['https','loopback-http'].includes(configuration.transportMode??'https'))throw Error('invalid_transport_mode');
  if(configuration.transportMode==='loopback-http'&&configuration.listenHost!=='127.0.0.1')throw Error('loopback_bind_required');
  const factory=configuration.transportMode==='loopback-http'?createLoopbackServer:createHttpsServer;
  server=factory({...configuration.tls,application,audience:configuration.authentication.audience,mcpPath:configuration.authentication.mcpPath});
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(configuration.port,configuration.listenHost,resolve);});
  server.once('close',()=>DB.close());
  return server;
 }catch(error){server?.close();DB.close();throw error;}
}
async function main(){
 const [mode,configPath,...extra]=process.argv.slice(2);if(extra.length||!['serve','receive-once'].includes(mode)||!configPath)throw Error('usage');
 const {loadConfiguration}=await import('./configuration.mjs');
 const configuration=await loadConfiguration(configPath);
 if(mode==='receive-once'){const summary=await receiveOnce(configuration,{transport:fetch});process.stdout.write(JSON.stringify(summary)+'\n');if(!summary.ok&&!summary.skipped)process.exitCode=1;return;}
 const server=await serve(configuration,{transport:fetch});
 let stopping=false;const stop=()=>{if(stopping)return;stopping=true;server.close();};
 process.on('SIGTERM',stop);process.on('SIGINT',stop);
 process.stdout.write('telegram_vps_https_ready\n');
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href)main().catch(()=>{process.stderr.write('telegram_vps_start_failed\n');process.exitCode=1;});
