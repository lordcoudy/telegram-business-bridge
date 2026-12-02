const responseHeaders = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
};

const error = (code, status) => Response.json({ error: code }, { status, headers: responseHeaders });
const isJson = message => message.headers.get('content-type')?.split(';')[0].trim().toLowerCase() === 'application/json';
const validIdentity = value => typeof value === 'string' && /^[\x21-\x7e]{1,256}$/.test(value);
const validEmail = value => validIdentity(value) && /^[^@,]+@[^@,]+$/.test(value);
const rpcMethods = new Set(['server/discover', 'initialize', 'notifications/initialized', 'ping', 'tools/list', 'tools/call']);
const vpsPaths = new Set(['/mcp', '/dot-business/mcp']);
const encoder = new TextEncoder();
const hex = buffer => Array.from(new Uint8Array(buffer), byte => byte.toString(16).padStart(2, '0')).join('');

function gatewayConfig(env) {
  const { TELEGRAM_GATEWAY_OWNER_ID: id, BRIDGE_OWNER_EMAIL: email, TELEGRAM_GATEWAY_URL: url, TELEGRAM_GATEWAY_KEY: secret } = env;
  if (env.TELEGRAM_GATEWAY_MODE !== undefined || !validIdentity(id) || !validEmail(email)) throw Error('invalid_owner');

  const destination = new URL(url);
  if (destination.protocol !== 'https:' || !vpsPaths.has(destination.pathname) || url !== destination.origin + destination.pathname) {
    throw Error('invalid_destination');
  }

  if (typeof secret !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(secret)) throw Error('invalid_key');
  const base64 = secret.replaceAll('-', '+').replaceAll('_', '/') + '=';
  const rawKey = atob(base64);
  if (rawKey.length !== 32 || btoa(rawKey) !== base64) throw Error('invalid_key');

  return { destination, id, email, key: Uint8Array.from(rawKey, byte => byte.charCodeAt(0)) };
}

async function readBody(request) {
  const reader = request.body?.getReader();
  if (!reader) return new Uint8Array();

  const chunks = [];
  let size = 0;
  let timeout;
  const deadline = new Promise((_, reject) => {
    timeout = setTimeout(() => {
      void reader.cancel().catch(() => {});
      reject(Error('body_timeout'));
    }, 5000);
  });

  const read = async () => {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 16384) {
        void reader.cancel().catch(() => {});
        throw Error('body_too_large');
      }
      chunks.push(value);
    }
  };

  try {
    await Promise.race([read(), deadline]);
  } finally {
    clearTimeout(timeout);
  }

  const body = new Uint8Array(size);
  let offset = 0;
  for (const value of chunks) {
    body.set(value, offset);
    offset += value.byteLength;
  }
  return body;
}

async function signRequest({ destination, id, email, key }, body) {
  const time = String(Date.now());
  const nonce = crypto.randomUUID();
  const hash = hex(await crypto.subtle.digest('SHA-256', body));
  const canonical = JSON.stringify(['dot-vps-gateway:v2', destination.origin, 'POST', destination.pathname, time, nonce, id, email, hash]);
  const signingKey = await crypto.subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const signature = hex(await crypto.subtle.sign('HMAC', signingKey, encoder.encode(canonical)));

  return new Request(destination, {
    method: 'POST',
    redirect: 'manual',
    headers: {
      'Content-Type': 'application/json',
      'x-dot-time': time,
      'x-dot-nonce': nonce,
      'x-dot-owner': id,
      'x-dot-email': email,
      'x-dot-signature': signature,
    },
    body,
  });
}

// The private Sites dispatcher supplies the two authenticated identity headers.
export async function routeFreshGateway(request, env, transport) {
  const url = new URL(request.url);
  const id = request.headers.get('oai-authenticated-user-id');
  const email = request.headers.get('oai-authenticated-user-email');
  const origin = request.headers.get('origin');

  if (env?.TELEGRAM_GATEWAY_MODE === 'identify-owner') {
    if (request.method !== 'GET' || url.href !== `${url.origin}/identity`) return error('not_found', 404);
    if (!validIdentity(id) || !validEmail(env.BRIDGE_OWNER_EMAIL) || email !== env.BRIDGE_OWNER_EMAIL) return error('access_denied', 403);
    return Response.json({ ownerId: id }, { headers: responseHeaders });
  }

  if (request.method !== 'POST' || url.href !== `${url.origin}/mcp`) return error('not_found', 404);
  if (!id || !email || !isJson(request) || (origin !== null && origin !== url.origin)) return error('access_denied', 403);

  let config;
  try {
    config = gatewayConfig(env);
  } catch {
    return error('gateway_configuration_unavailable', 503);
  }
  if (id !== config.id || email !== config.email) return error('access_denied', 403);

  let body;
  try {
    body = await readBody(request);
  } catch {
    return error('invalid_body', 413);
  }

  try {
    const rpc = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body));
    if (rpc?.jsonrpc !== '2.0' || !rpcMethods.has(rpc.method)) return error('invalid_rpc', 400);
  } catch {
    return error('invalid_rpc', 400);
  }

  try {
    const upstream = await transport(await signRequest(config, body));
    if ((upstream.status >= 300 && upstream.status < 400) || !isJson(upstream)) {
      return error('gateway_outcome_unknown_do_not_retry', 503);
    }
    return new Response(upstream.body, {
      status: upstream.status,
      headers: { ...responseHeaders, 'Content-Type': 'application/json' },
    });
  } catch {
    return error('gateway_outcome_unknown_do_not_retry', 503);
  }
}

export default {
  fetch(request, env) {
    return routeFreshGateway(request, env, fetch);
  },
};
