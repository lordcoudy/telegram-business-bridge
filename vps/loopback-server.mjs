import {createServer} from 'node:http';
import {createNodeHandler,limitServer} from './node-http-handler.mjs';
// Explicit opt-in internal hop from host-network Caddy only. Public TLS remains
// mandatory at Caddy; HMAC checks are unchanged and are required on every call.
export function createLoopbackServer(options){
 const handler=createNodeHandler(options);
 const server=limitServer(createServer({maxHeaderSize:8192},(req,res)=>{
  if(req.socket.remoteAddress!=='127.0.0.1'){res.writeHead(403);res.end();return;}
  return handler(req,res);
 }));
 const listen=server.listen.bind(server);
 server.listen=(port,host,callback)=>{
  if(host!=='127.0.0.1'||!Number.isInteger(port)||port<0||port>65535)throw Error('loopback_bind_required');
  return listen(port,'127.0.0.1',callback);
 };
 return server;
}
