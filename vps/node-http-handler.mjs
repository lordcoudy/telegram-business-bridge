// Shared HTTP framing. Authentication remains entirely in gateway-auth.
export function createNodeHandler({application,audience,mcpPath='/mcp'}){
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
export function limitServer(server){server.headersTimeout=10000;server.requestTimeout=15000;server.keepAliveTimeout=5000;server.maxRequestsPerSocket=100;return server;}
