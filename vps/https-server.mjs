import {createServer} from 'node:https';
import {createNodeHandler,limitServer} from './node-http-handler.mjs';
// Factory only; importing starts nothing. Caller explicitly supplies TLS files.
export function createHttpsServer({key,cert,...options}){
 if(!key||!cert)throw Error('tls_credentials_required');
 return limitServer(createServer({key,cert,minVersion:'TLSv1.2',maxHeaderSize:8192},createNodeHandler(options)));
}
