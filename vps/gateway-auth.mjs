// Transport authentication only. Never install this module as a public identity gateway.
const encoder=new TextEncoder();
const hex=bytes=>Array.from(new Uint8Array(bytes),b=>b.toString(16).padStart(2,'0')).join('');
const validText=s=>typeof s==='string'&&s.length>0&&s.length<=256&&!/[\r\n\0]/.test(s);
async function mac(key,text){if(!(key instanceof Uint8Array)||key.length!==32)throw Error('gateway_key_unavailable');const k=await crypto.subtle.importKey('raw',key,{name:'HMAC',hash:'SHA-256'},false,['sign']);return hex(await crypto.subtle.sign('HMAC',k,encoder.encode(text)));}
async function digest(body){return hex(await crypto.subtle.digest('SHA-256',body));}
export async function readGatewayBody(request){
 const reader=request.body?.getReader();if(!reader)return new Uint8Array();
 let timer;const deadline=new Promise((_,reject)=>{timer=setTimeout(()=>{void reader.cancel().catch(()=>{});reject(Error('gateway_body_timeout'));},5000);});
 try{return await Promise.race([deadline,(async()=>{let length=0,chunks=[];for(;;){const {value,done}=await reader.read();if(done)break;length+=value.length;if(length>16384){void reader.cancel().catch(()=>{});throw Error('request_too_large');}chunks.push(value);}const body=new Uint8Array(length);let offset=0;for(const c of chunks){body.set(c,offset);offset+=c.length;}return body;})()]);}finally{clearTimeout(timer);}
}

export const MCP_PATHS=Object.freeze(['/mcp','/dot-business/mcp']);
const canonical=(audience,path,time,nonce,owner,email,hash)=>JSON.stringify(['dot-vps-gateway:v2',audience,'POST',path,time,nonce,owner,email,hash]);
function allowedURL(url){const u=new URL(url);return u.protocol==='https:'&&MCP_PATHS.includes(u.pathname)&&!u.search&&!u.hash&&!u.username&&!u.password;}
// trustedIdentity MUST be obtained from authenticated Sites dispatch, never client input.
export async function signGatewayRequest({url,body,trustedIdentity,key,now=Date.now(),nonce=crypto.randomUUID()}){
 if(!allowedURL(url)||!validText(trustedIdentity?.id)||!validText(trustedIdentity?.email)||!Number.isSafeInteger(now)||!/^[a-zA-Z0-9_-]{16,80}$/.test(nonce))throw Error('invalid_gateway_request');
 const bytes=typeof body==='string'?encoder.encode(body):body;if(!(bytes instanceof Uint8Array)||bytes.length>16384)throw Error('invalid_gateway_body');
 const audience=new URL(url).origin,time=String(now),signature=await mac(key,canonical(audience,new URL(url).pathname,time,nonce,trustedIdentity.id,trustedIdentity.email,await digest(bytes)));
 return new Request(url,{method:'POST',redirect:'manual',headers:{'content-type':'application/json','x-dot-time':time,'x-dot-nonce':nonce,'x-dot-owner':trustedIdentity.id,'x-dot-email':trustedIdentity.email,'x-dot-signature':signature},body:bytes});
}
export function createNonceStore(DB){
 return {async claim(nonce,now){const result=await DB.prepare('INSERT OR IGNORE INTO vps_gateway_nonce(nonce,claimed_at) VALUES (?,?)').bind(nonce,now).run();return result.success&&result.meta.changes===1;}};
}
// Caller must provision durable nonce table before listening. Never fall back to memory.
export async function verifyGatewayRequest(request,{audience,ownerId,ownerEmail,key,nonces,mcpPath='/mcp',clock=Date.now,now=clock()}){
 if(!MCP_PATHS.includes(mcpPath)||!allowedURL(request.url)||new URL(request.url).pathname!==mcpPath||new URL(request.url).origin!==audience||request.method!=='POST'||request.headers.get('content-type')!=='application/json')throw Error('gateway_unauthorized');
 const h=request.headers,time=h.get('x-dot-time'),nonce=h.get('x-dot-nonce'),owner=h.get('x-dot-owner'),email=h.get('x-dot-email'),signature=h.get('x-dot-signature');
 if(!/^\d{13}$/.test(time??'')||Math.abs(now-Number(time))>30000||owner!==ownerId||email!==ownerEmail||!validText(owner)||!validText(email)||!/^[a-zA-Z0-9_-]{16,80}$/.test(nonce??'')||!/^[a-f0-9]{64}$/.test(signature??''))throw Error('gateway_unauthorized');
 const body=await readGatewayBody(request);
 if(!(key instanceof Uint8Array)||key.length!==32)throw Error('gateway_key_unavailable');
 const verificationKey=await crypto.subtle.importKey('raw',key,{name:'HMAC',hash:'SHA-256'},false,['verify']);
 const signatureBytes=Uint8Array.from(signature.match(/../g),pair=>parseInt(pair,16));
 if(!await crypto.subtle.verify('HMAC',verificationKey,signatureBytes,encoder.encode(canonical(audience,mcpPath,time,nonce,owner,email,await digest(body)))))throw Error('gateway_unauthorized');
 if(Math.abs(clock()-Number(time))>30000)throw Error('gateway_expired');
 if(!await nonces.claim(nonce,now))throw Error('gateway_replay');
 // Drop all external headers; only verified owner claims reach legacy policy code.
 return new Request(audience+'/mcp',{method:'POST',headers:{'content-type':'application/json','oai-authenticated-user-id':owner,'oai-authenticated-user-email':email},body});
}

// One fetch only, with an explicitly injected trusted transport; never follow redirects.
export async function forwardGatewayRequest(input,transport){
 if(typeof transport!=='function')throw Error('explicit_transport_required');
 const response=await transport(await signGatewayRequest(input));
 if(response.status>=300&&response.status<400)throw Error('gateway_redirect_rejected');
 return response;
}
