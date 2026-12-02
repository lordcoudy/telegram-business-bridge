// Transport authentication only. Never install this module as a public identity gateway.
const encoder=new TextEncoder();
const hex=bytes=>Array.from(new Uint8Array(bytes),b=>b.toString(16).padStart(2,'0')).join('');
const validText=s=>typeof s==='string'&&s.length>0&&s.length<=256&&!/[\r\n\0]/.test(s);
async function digest(body){return hex(await crypto.subtle.digest('SHA-256',body));}
async function readGatewayBody(request){
 const reader=request.body?.getReader();if(!reader)return new Uint8Array();
 let timer;const deadline=new Promise((_,reject)=>{timer=setTimeout(()=>{void reader.cancel().catch(()=>{});reject(Error('gateway_body_timeout'));},5000);});
 try{return await Promise.race([deadline,(async()=>{let length=0,chunks=[];for(;;){const {value,done}=await reader.read();if(done)break;length+=value.length;if(length>16384){void reader.cancel().catch(()=>{});throw Error('request_too_large');}chunks.push(value);}const body=new Uint8Array(length);let offset=0;for(const c of chunks){body.set(c,offset);offset+=c.length;}return body;})()]);}finally{clearTimeout(timer);}
}

const MCP_PATHS=['/mcp','/dot-business/mcp'];
const canonical=(audience,path,time,nonce,owner,email,hash)=>JSON.stringify(['dot-vps-gateway:v2',audience,'POST',path,time,nonce,owner,email,hash]);
export function createNonceStore(DB){
 return {async claim(nonce,now){const result=await DB.prepare('INSERT OR IGNORE INTO vps_gateway_nonce(nonce,claimed_at) VALUES (?,?)').bind(nonce,now).run();return result.meta.changes===1;}};
}
// Caller must provision durable nonce table before listening. Never fall back to memory.
export async function verifyGatewayRequest(request,{audience,ownerId,ownerEmail,key,nonces,mcpPath='/mcp',clock=Date.now,now=clock()}){
 const url=new URL(request.url);
 if(!MCP_PATHS.includes(mcpPath)||url.protocol!=='https:'||url.origin!==audience||url.href!==audience+mcpPath||request.method!=='POST'||request.headers.get('content-type')!=='application/json')throw Error('gateway_unauthorized');
 const h=request.headers,time=h.get('x-dot-time'),nonce=h.get('x-dot-nonce'),owner=h.get('x-dot-owner'),email=h.get('x-dot-email'),signature=h.get('x-dot-signature');
 if(!/^\d{13}$/.test(time??'')||Math.abs(now-Number(time))>30000||owner!==ownerId||email!==ownerEmail||!validText(owner)||!validText(email)||!/^[a-zA-Z0-9_-]{16,80}$/.test(nonce??'')||!/^[a-f0-9]{64}$/.test(signature??''))throw Error('gateway_unauthorized');
 const body=await readGatewayBody(request);
 if(!(key instanceof Uint8Array)||key.length!==32)throw Error('gateway_key_unavailable');
 const verificationKey=await crypto.subtle.importKey('raw',key,{name:'HMAC',hash:'SHA-256'},false,['verify']);
 const signatureBytes=Uint8Array.from(signature.match(/../g),pair=>parseInt(pair,16));
 if(!await crypto.subtle.verify('HMAC',verificationKey,signatureBytes,encoder.encode(canonical(audience,mcpPath,time,nonce,owner,email,await digest(body)))))throw Error('gateway_unauthorized');
 if(Math.abs(clock()-Number(time))>30000)throw Error('gateway_expired');
 if(!await nonces.claim(nonce,now))throw Error('gateway_replay');
 return {ownerId,body};
}
