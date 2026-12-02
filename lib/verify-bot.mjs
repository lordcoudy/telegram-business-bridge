import { open, isToken } from './vault.mjs';
import { telegramApi, telegramApiDiagnostic, toolResult } from './poll-telegram.mjs';

const failure=(error,stage,extra={})=>toolResult({error,stage,...extra},true);
// Deliberately one Telegram method. No updates, webhooks, messages or retry loop.
export async function verifyBotIdentity(user,config,store,transport) {
  if(typeof transport !== 'function')return failure('transport_not_configured','request_setup');
  let record;
  try {record=await store.get(user);}catch{return failure('storage_unavailable','storage');}
  if(!record)return failure('token_not_configured','storage');
  let token;
  try {token=await open(config.master,user,record);}catch{return failure('credential_decryption_failed','decryption');}
  if(!isToken(token))return failure('credential_format_invalid','decryption');
  let bot;
  try {
    bot=await telegramApi(token,'getMe',undefined,transport,{maxResponseBytes:8192});
  }catch(error){
    const diagnostic=telegramApiDiagnostic(error);
    if(!diagnostic)throw error;
    const { stage, httpStatus, timedOut }=diagnostic;
    if(stage==='request_setup')return failure('request_setup_failed',stage);
    if(stage==='transport')return failure(timedOut?'telegram_timeout':'telegram_transport_failed',stage);
    if(stage==='response')return failure('telegram_response_invalid',stage);
    if(error.message==='telegram_redirect_blocked')return failure(error.message,stage);
    return failure('telegram_http_error',stage,httpStatus===null?{}:{httpStatus});
  }
  if(bot?.is_bot!==true || !Number.isSafeInteger(bot.id) || bot.id<=0 || typeof bot.username!=='string' || !/^[A-Za-z0-9_]{5,32}$/.test(bot.username))return failure('telegram_response_invalid','response');
  return toolResult({botId:String(bot.id),username:bot.username});
}
