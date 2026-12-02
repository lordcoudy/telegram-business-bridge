import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import test from 'node:test';
import { routeFreshGateway } from '../worker/index.mjs';

const site = 'https://site.example.test';
const vps = 'https://bridge.example.test';
const ownerId = 'fixture-site-owner';
const ownerEmail = 'owner@example.test';
const key = Buffer.alloc(32, 5);
const identity = {
  'oai-authenticated-user-id': ownerId,
  'oai-authenticated-user-email': ownerEmail,
};
const env = {
  TELEGRAM_GATEWAY_OWNER_ID: ownerId,
  BRIDGE_OWNER_EMAIL: ownerEmail,
  TELEGRAM_GATEWAY_URL: `${vps}/mcp`,
  TELEGRAM_GATEWAY_KEY: key.toString('base64url'),
};
const discover = '{ "jsonrpc": "2.0", "id": 1, "method": "server/discover" }';
const request = (body = discover, headers = identity, suffix = '/mcp') => new Request(site + suffix, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', ...headers },
  body,
});

test('rejects public requests and mismatched platform identity without forwarding', async () => {
  let calls = 0;
  const transport = async () => { calls += 1; };
  for (const headers of [
    {},
    { 'x-dot-owner': ownerId, 'x-dot-email': ownerEmail },
    { ...identity, 'oai-authenticated-user-id': 'other-owner' },
    { ...identity, 'oai-authenticated-user-email': 'other@example.test' },
    { ...identity, Origin: 'https://other.example.test' },
    { ...identity, 'Content-Type': 'text/plain' },
  ]) {
    const response = await routeFreshGateway(request(discover, headers), env, transport);
    assert.equal(response.status, 403);
    assert.deepEqual(await response.json(), { error: 'access_denied' });
  }
  assert.equal((await routeFreshGateway(new Request(site + '/mcp'), env, transport)).status, 404);
  assert.equal((await routeFreshGateway(request(discover, identity, '/mcp?'), env, transport)).status, 404);
  assert.equal(calls, 0);
});

test('fails closed on missing owner, wrong mode, noncanonical key or unpinned destination', async () => {
  let calls = 0;
  const transport = async () => { calls += 1; };
  for (const override of [
    { TELEGRAM_GATEWAY_OWNER_ID: undefined },
    { BRIDGE_OWNER_EMAIL: 'invalid' },
    { TELEGRAM_GATEWAY_KEY: undefined },
    { TELEGRAM_GATEWAY_KEY: env.TELEGRAM_GATEWAY_KEY.slice(0, -1) + 'R' },
    { TELEGRAM_GATEWAY_URL: undefined },
    { TELEGRAM_GATEWAY_URL: 'http://bridge.example.test/mcp' },
    { TELEGRAM_GATEWAY_URL: 'https://user@bridge.example.test/mcp' },
    { TELEGRAM_GATEWAY_URL: `${vps}/other` },
    { TELEGRAM_GATEWAY_URL: `${vps}/mcp?` },
    { TELEGRAM_GATEWAY_URL: `${vps}/mcp#fragment` },
    { TELEGRAM_GATEWAY_MODE: 'unexpected' },
  ]) {
    const response = await routeFreshGateway(request(), { ...env, ...override }, transport);
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), { error: 'gateway_configuration_unavailable' });
  }
  assert.equal(calls, 0);
});

test('setup identifies only the authenticated configured owner and disables MCP', async () => {
  const setupEnv = { ...env, TELEGRAM_GATEWAY_MODE: 'identify-owner' };
  let calls = 0;
  const transport = async () => { calls += 1; };
  const response = await routeFreshGateway(new Request(site + '/identity', { headers: identity }), setupEnv, transport);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  assert.deepEqual(await response.json(), { ownerId });
  assert.equal((await routeFreshGateway(new Request(site + '/identity'), setupEnv, transport)).status, 403);
  assert.equal((await routeFreshGateway(new Request(site + '/identity', { headers: { ...identity, 'oai-authenticated-user-email': 'other@example.test' } }), setupEnv, transport)).status, 403);
  assert.equal((await routeFreshGateway(request(), setupEnv, transport)).status, 404);
  assert.equal((await routeFreshGateway(new Request(site + '/identity', { headers: identity }), env, transport)).status, 404);
  assert.equal(calls, 0);
});

test('signs the exact RPC body with the configured identity for either VPS path', async () => {
  for (const path of ['/mcp', '/dot-business/mcp']) {
    let calls = 0;
    const response = await routeFreshGateway(request(discover, {
      ...identity, Authorization: 'Bearer fixture', Cookie: 'fixture=1', 'x-dot-owner': 'untrusted-owner',
    }), { ...env, TELEGRAM_GATEWAY_URL: vps + path }, async outgoing => {
      calls += 1;
      assert.equal(outgoing.url, vps + path);
      assert.equal(outgoing.redirect, 'manual');
      assert.equal(outgoing.headers.get('Authorization'), null);
      assert.equal(outgoing.headers.get('Cookie'), null);
      assert.equal(outgoing.headers.get('x-dot-owner'), ownerId);
      assert.equal(outgoing.headers.get('x-dot-email'), ownerEmail);
      const time = outgoing.headers.get('x-dot-time');
      const nonce = outgoing.headers.get('x-dot-nonce');
      assert.ok(Math.abs(Date.now() - Number(time)) < 30000);
      assert.match(nonce, /^[a-zA-Z0-9_-]{16,80}$/);
      const body = await outgoing.text();
      assert.equal(body, discover);
      const hash = createHash('sha256').update(body).digest('hex');
      const canonical = JSON.stringify(['dot-vps-gateway:v2', vps, 'POST', path, time, nonce, ownerId, ownerEmail, hash]);
      assert.equal(outgoing.headers.get('x-dot-signature'), createHmac('sha256', key).update(canonical).digest('hex'));
      return Response.json({ jsonrpc: '2.0', id: 1, result: { supportedVersions: ['2026-07-28'], capabilities: { tools: {} } } });
    });
    assert.equal(response.status, 200);
    assert.equal(calls, 1);
  }
});

test('returns the VPS tool catalog verbatim and limits response headers', async () => {
  const payload = '{ "jsonrpc": "2.0", "id": 1, "result": { "tools": [{ "name": "telegram_bridge_status", "inputSchema": { "type": "object" } }] } }';
  const response = await routeFreshGateway(request('{ "jsonrpc": "2.0", "id": 1, "method": "tools/list" }'), env, async () => new Response(payload, {
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public', 'Set-Cookie': 'fixture=1' },
  }));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  assert.equal(response.headers.get('Set-Cookie'), null);
  assert.equal(await response.text(), payload);
});

test('rejects invalid RPCs without transport and never retries an ambiguous response', async () => {
  let calls = 0;
  const transport = async () => { calls += 1; return Response.redirect('https://other.example.test/mcp'); };
  for (const body of ['null', 'not json', '{"jsonrpc":"2.0","method":"unknown"}']) {
    assert.equal((await routeFreshGateway(request(body), env, transport)).status, 400);
  }
  assert.equal((await routeFreshGateway(request('x'.repeat(16385)), env, transport)).status, 413);
  assert.equal(calls, 0);
  const response = await routeFreshGateway(request(), env, transport);
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { error: 'gateway_outcome_unknown_do_not_retry' });
  assert.equal(calls, 1);
});
