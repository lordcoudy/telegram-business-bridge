import {verifyGatewayRequest} from './gateway-auth.mjs';
import {dispatchMcp} from './mcp-dispatch.mjs';
// This is a request handler, not a listener or poller. All write/network work is
// disabled by default; production activation requires the planned cutover.
export function createApplication({runtime,authentication,transport,activated=false}){
 if(typeof activated!=='boolean')throw Error('invalid_activation_flag');
 if(typeof transport!=='function')throw Error('explicit_transport_required');
 return async request=>{
  try {
   const verified=await verifyGatewayRequest(request,authentication);
   return await dispatchMcp(verified,runtime,transport,{activated});
  }catch{return Response.json({error:'request_rejected'},{status:403});}
 };
}
