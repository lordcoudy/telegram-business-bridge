import { owner,open,isToken,readBoundedJson } from './vault.mjs';
const result=(value,isError=false)=>({content:[{type:'text',text:JSON.stringify(value)}],isError});
const failure=(error,stage,extra={})=>result({error,stage,...extra},true);
async function discard(response){try{await response.body?.cancel();}catch{/* Never expose stream errors. */}}
// Deliberately one Telegram method. No updates, webhooks, messages or retry loop.
export async function verifyBotIdentity(request,confirmation,config,store,transport) {
  if(confirmation !== true)return failure('explicit_confirmation_required','authorization');
  const user=owner(request,config);
  if(!user)return failure('access_denied','authorization');
  if(typeof transport !== 'function')return failure('transport_not_configured','request_setup');
  let record;
  try {record=await store.get(user);}catch{return failure('storage_unavailable','storage');}
  if(!record)return failure('token_not_configured','storage');
  let token;
  try {token=await open(config.master,user,record);}catch{return failure('credential_decryption_failed','decryption');}
  if(!isToken(token))return failure('credential_format_invalid','decryption');
  const endpoint=`https://api.telegram.org/bot${token}/getMe`;
  let options;
  try {
    // Workers supports manual/follow, not the browser's redirect:error mode.
    // manual plus explicit 3xx rejection preserves the no-redirect boundary.
    options={method:'POST',redirect:'manual',signal:AbortSignal.timeout(10000),headers:{'Accept':'application/json'},cache:'no-store'};
  }catch{return failure('request_setup_failed','request_setup');}
  let response;
  try {response=await transport(endpoint,options);}catch(error){return failure(error?.name==='TimeoutError'||error?.name==='AbortError'?'telegram_timeout':'telegram_transport_failed','transport');}
  if((response.status>=300 && response.status<400) || response.redirected || (response.url && response.url!==endpoint)){
    await discard(response);return failure('telegram_redirect_blocked','http');
  }
  if(!response.ok){
    const code=Number.isInteger(response.status)&&response.status>=100&&response.status<=599?response.status:null;
    await discard(response);return failure('telegram_http_error','http',code?{httpStatus:code}:{});
  }
  let payload;
  try {payload=await readBoundedJson(response,8192);}catch{await discard(response);return failure('telegram_response_invalid','response');}
  const bot=payload?.result;
  if(payload?.ok!==true || bot?.is_bot!==true || !Number.isSafeInteger(bot.id) || bot.id<=0 || typeof bot.username!=='string' || !/^[A-Za-z0-9_]{5,32}$/.test(bot.username))return failure('telegram_response_invalid','response');
  return result({botId:String(bot.id),username:bot.username});
}
