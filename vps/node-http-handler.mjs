import {createServer as createHttpServer} from 'node:http';
import {createServer as createHttpsServer} from 'node:https';

// Shared HTTP framing. Authentication remains entirely in gateway-auth.
function createNodeHandler({application,audience,mcpPath='/mcp'}){
 if(!['/mcp','/dot-business/mcp'].includes(mcpPath))throw Error('invalid_mcp_path');
 const origin=new URL(audience);if(origin.protocol!=='https:'||origin.origin!==audience||typeof application!=='function')throw Error('invalid_http_configuration');
 return async(req,res)=>{
  try{
   if(req.method!=='POST'||req.url!==mcpPath){res.writeHead(404);res.end();return;}
   const length=req.headers['content-length'];if(length!==undefined&&(!/^\d+$/.test(length)||Number(length)>16384)){res.writeHead(413);res.end();return;}
   // Fixed public HTTPS origin, never Host, Forwarded, or X-Forwarded-*.
   const request=new Request(audience+mcpPath,{method:'POST',headers:req.headers,body:req,duplex:'half'});
   const response=await application(request);
   const bytes=new Uint8Array(await response.arrayBuffer());if(bytes.length>2*1024*1024){res.writeHead(502);res.end();return;}
   res.writeHead(response.status,{'content-type':'application/json','cache-control':'no-store','x-content-type-options':'nosniff'});res.end(bytes);
  }catch{if(!res.headersSent)res.writeHead(503);res.end();}
 };
}
export function createBridgeServer({transportMode,listenHost,port,tls,...options}){
 const handler=createNodeHandler(options);
 const limits={maxHeaderSize:8192};
 let server;
 if(transportMode==='loopback-http'){
  if(listenHost!=='127.0.0.1'||!Number.isInteger(port)||port<0||port>65535)throw Error('loopback_bind_required');
  server=createHttpServer(limits,(req,res)=>{
   if(req.socket.remoteAddress!=='127.0.0.1'){res.writeHead(403);res.end();return;}
   return handler(req,res);
  });
 }else if(transportMode==='https'){
  if(!tls?.key||!tls.cert)throw Error('tls_credentials_required');
  server=createHttpsServer({...limits,key:tls.key,cert:tls.cert,minVersion:'TLSv1.2'},handler);
 }else{
  throw Error('invalid_transport_mode');
 }
 return Object.assign(server,{headersTimeout:10000,requestTimeout:15000,keepAliveTimeout:5000,maxRequestsPerSocket:100});
}
