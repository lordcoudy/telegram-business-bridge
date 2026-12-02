import test from 'node:test';
import assert from 'node:assert/strict';
import { b64, seal } from '../lib/vault.mjs';
import { dispatchMcp } from '../vps/mcp-dispatch.mjs';

const ownerId = 'fixture-owner';
const master = b64(new Uint8Array(32).fill(4));
const validBot = { id: 123456789, is_bot: true, username: 'fixture_test_bot' };
const success = () => Response.json({ ok: true, result: validBot });

async function verify(transport, { confirm = true, user = ownerId } = {}) {
  const credential = await seal(master, ownerId, '123456789:FAKE_OFFLINE_TOKEN_0000000000');
  const runtime = { config: { master }, store: { get: async () => credential } };
  const payload = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: {
    name: 'verify_bot_identity', arguments: { confirm },
  } };
  const body = new TextEncoder().encode(JSON.stringify(payload));
  const response = await dispatchMcp({ ownerId: user, body }, runtime, transport, { activated: true });
  const rpc = await response.json();
  if (rpc.error) return rpc.error;
  return { ...JSON.parse(rpc.result.content[0].text), isError: rpc.result.isError };
}

test('bot identity verification makes one manual-redirect getMe POST without a payload', async () => {
  let calls = 0;
  const result = await verify(async (url, options) => {
    calls++;
    assert.equal(new URL(url).pathname.split('/').at(-1), 'getMe');
    assert.equal(options.method, 'POST');
    assert.equal(options.redirect, 'manual');
    assert.equal(options.body, undefined);
    return success();
  });
  assert.equal(calls, 1);
  assert.deepEqual(result, { botId: '123456789', username: validBot.username, isError: false });
});

test('bot identity verification retains safe failure stages and its 8 KiB response limit', async () => {
  const cases = [
    [() => new Response(null, { status: 302 }), { error: 'telegram_redirect_blocked', stage: 'http' }],
    [() => new Response(null, { status: 409 }), { error: 'telegram_http_error', stage: 'http', httpStatus: 409 }],
    [() => { throw new DOMException('private detail', 'AbortError'); }, { error: 'telegram_timeout', stage: 'transport' }],
    [() => Response.json({ ok: true, result: validBot, data: 'x'.repeat(8192) }), { error: 'telegram_response_invalid', stage: 'response' }],
    [() => Response.json({ ok: true, result: { ...validBot, is_bot: false } }), { error: 'telegram_response_invalid', stage: 'response' }],
  ];
  for (const [transport, expected] of cases) {
    assert.deepEqual(await verify(transport), { ...expected, isError: true });
  }
});

test('bot identity verification requires a verified owner and explicit tool confirmation', async () => {
  const unavailable = () => assert.fail('unauthorized request reached Telegram');
  assert.equal((await verify(unavailable, { confirm: false })).code, -32602);
  assert.equal((await verify(unavailable, { user: null })).code, -32001);
});
