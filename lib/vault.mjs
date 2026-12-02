const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });
const PURPOSE = 'dot-telegram-vault:v1';
export const b64 = bytes => btoa(String.fromCharCode(...new Uint8Array(bytes))).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
export function unb64(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+$/.test(value)) throw Error('invalid_encoding');
  return Uint8Array.from(atob(value.replaceAll('-', '+').replaceAll('_', '/')), c => c.charCodeAt(0));
}
async function key(master, usage) {
  const raw = unb64(master);
  if (raw.length !== 32) throw Error('key_unavailable');
  const source = await crypto.subtle.importKey('raw', raw, 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: encoder.encode(PURPOSE), info: encoder.encode(usage) }, source, usage === 'encryption' ? { name: 'AES-GCM', length: 256 } : { name: 'HMAC', hash: 'SHA-256', length: 256 }, false, usage === 'encryption' ? ['encrypt','decrypt'] : ['sign','verify']);
}
export async function keyReady(master) { await key(master, 'encryption'); return true; }
export async function seal(master, user, token) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt({ name:'AES-GCM', iv, additionalData:encoder.encode(JSON.stringify([PURPOSE,user])), tagLength:128 }, await key(master,'encryption'), encoder.encode(token));
  return { version:1, iv:b64(iv), ciphertext:b64(ciphertext) };
}
export async function open(master, user, record) {
  if (record?.version !== 1 || unb64(record.iv).length !== 12) throw Error('invalid_record');
  const plaintext = await crypto.subtle.decrypt({ name:'AES-GCM', iv:unb64(record.iv), additionalData:encoder.encode(JSON.stringify([PURPOSE,user])), tagLength:128 }, await key(master,'encryption'), unb64(record.ciphertext));
  return decoder.decode(plaintext);
}
export async function readBoundedJson(request,limit=2048) {
  if ((request.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase() !== 'application/json') throw Error('invalid_body');
  const length = request.headers.get('content-length');
  if (length && (!/^\d+$/.test(length) || Number(length)>limit)) throw Error('invalid_body');
  if (!request.body) throw Error('invalid_body');
  const reader = request.body.getReader(); const parts=[]; let size=0;
  try { while(true) { const {value,done}=await reader.read(); if(done)break; size+=value.byteLength; if(size>limit) { await reader.cancel(); throw Error('invalid_body'); } parts.push(value); } }
  finally { reader.releaseLock(); }
  const bytes=new Uint8Array(size);let offset=0;for(const part of parts){bytes.set(part,offset);offset+=part.length;}
  return JSON.parse(decoder.decode(bytes));
}
export function owner(request,config) {
  const user=request.headers.get('oai-authenticated-user-id');
  const email=request.headers.get('oai-authenticated-user-email');
  if (!user || user.length>256 || !config.ownerEmail || email !== config.ownerEmail) return null;
  return user;
}
export const isToken = value => typeof value === 'string' && value.length >= 20 && value.length <= 256 && /^\d{5,20}:[A-Za-z0-9_-]{16,200}$/.test(value);
export const safeHeaders = { 'Cache-Control':'no-store, max-age=0', 'X-Content-Type-Options':'nosniff', 'Referrer-Policy':'no-referrer', 'X-Frame-Options':'DENY' };
export async function credentialStatus(user,config,store) {
  await keyReady(config.master);
  const record=await store.get(user);
  if (!record) return {storageReady:true,configured:false};
  if (!isToken(await open(config.master,user,record))) throw Error('invalid_record');
  return {storageReady:true,configured:true};
}
