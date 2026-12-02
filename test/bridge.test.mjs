import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

import { serve } from '../vps/bootstrap.mjs';
import { loadConfiguration } from '../vps/configuration.mjs';
import { signGatewayRequest } from '../vps/gateway-auth.mjs';
import { routeFreshGateway } from '../sites/worker/index.mjs';

const exec = promisify(execFile);
const ownerId = 'site-owner-fixture';
const ownerEmail = 'owner@example.test';
const audience = 'https://bridge.example.test';
const connectionId = 'fixture-business-connection';
const ownerUserId = 100001;
const chatId = 100002;

async function fixture(t, { laterChange = false, uncertain = false } = {}) {
  const directory = await mkdtemp(join(await realpath(tmpdir()), 'bridge-install-'));
  t.after(() => rm(directory, { force: true, recursive: true }));
  const configPath = join(directory, 'configuration.json');
  const tokenPath = join(directory, 'token.txt');
  const manifest = {
    ownerId, ownerEmail, audience, origin: 'https://fresh-fixture.chatgpt.site',
    databasePath: join(directory, 'bridge.sqlite'),
    credentials: { master: join(directory, 'storage.key'), gatewayKey: join(directory, 'gateway.key') },
    listenHost: '127.0.0.1', transportMode: 'loopback-http', activated: false,
    telegram: { ownerUserId, connectionId, replyChatIds: [chatId] },
  };
  const key = Buffer.alloc(32, 7);
  const mode = { mode: 0o600 };
  await Promise.all([
    writeFile(configPath, JSON.stringify(manifest), mode),
    writeFile(tokenPath, '123456789:FIXTURE_TOKEN_FOR_LOCAL_TEST', mode),
    writeFile(manifest.credentials.master, Buffer.alloc(32, 9).toString('base64url'), mode),
    writeFile(manifest.credentials.gatewayKey, key, mode),
  ]);
  const { stdout } = await exec(process.execPath, ['vps/init-state.mjs', configPath, tokenPath]);
  assert.equal(JSON.parse(stdout).initialized, true);
  await writeFile(configPath, JSON.stringify({ ...manifest, activated: true }), mode);
  const calls = [];
  let updatesDelivered = false;
  const transport = async (url, options) => {
    const method = new URL(url).pathname.split('/').at(-1);
    calls.push({ method, body: options.body && JSON.parse(options.body) });
    let result;
    if (method === 'getWebhookInfo') result = { url: '' };
    else if (method === 'getUpdates') {
      result = [];
      if (!updatesDelivered) {
        const message = {
          business_connection_id: connectionId, message_id: 17,
          date: Math.ceil(Date.now() / 1000), chat: { id: chatId, type: 'private' },
          from: { id: chatId, is_bot: false }, text: 'Fixture incoming message',
        };
        result.push({ update_id: 41, business_message: message });
        if (laterChange) result.push({ update_id: 42, edited_business_message: { ...message, text: 'Edited fixture' } });
        updatesDelivered = true;
      }
    } else if (method === 'getBusinessConnection') {
      result = { id: connectionId, user: { id: ownerUserId, is_bot: false }, is_enabled: true, rights: { can_reply: true } };
    } else if (method === 'sendMessage') {
      if (uncertain) throw Error('Synthetic transport failure');
      result = { message_id: 18, chat: { id: chatId } };
    } else {
      assert.fail('Unexpected Telegram method');
    }
    return Response.json({ ok: true, result });
  };
  const server = await serve({ ...loadConfiguration(configPath), port: 0 }, { transport });
  t.after(() => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  const local = `http://127.0.0.1:${server.address().port}/mcp`;
  const signed = async (method, params) => signGatewayRequest({
    url: audience + '/mcp', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    trustedIdentity: { id: ownerId, email: ownerEmail }, key,
  });
  const rpc = async (method, params) => {
    const request = new Request(manifest.origin + '/mcp', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'oai-authenticated-user-id': ownerId,
        'oai-authenticated-user-email': ownerEmail,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    const response = await routeFreshGateway(request, {
      TELEGRAM_GATEWAY_OWNER_ID: ownerId,
      BRIDGE_OWNER_EMAIL: ownerEmail,
      TELEGRAM_GATEWAY_URL: audience + '/mcp',
      TELEGRAM_GATEWAY_KEY: key.toString('base64url'),
    }, async signedRequest => fetch(local, {
      method: 'POST', headers: signedRequest.headers, body: await signedRequest.arrayBuffer(),
    }));
    assert.equal(response.status, 200);
    return response.json();
  };
  const call = async (name, args = {}) => {
    const response = await rpc('tools/call', { name, arguments: args });
    return response.error ?? { ...JSON.parse(response.result.content[0].text), isError: response.result.isError };
  };
  return { local, call, rpc, calls, signed };
}

async function receive(f) {
  assert.equal((await f.call('control_telegram_receiver', { action: 'resume', confirm: true })).updated, true);
  assert.equal((await f.call('control_telegram_sender', { action: 'resume', confirm: true })).enabled, true);
  const received = await f.call('sync_telegram_inbox', { confirm: true });
  assert.equal(received.state, 'stored');
  assert.equal(received.backlogPossible, false);
  const inbox = await f.call('read_telegram_inbox', { afterSeq: 0, limit: 10 });
  return inbox.items[0].seq;
}

function approval(target) {
  return { inboxSeq: target.inboxSeq, expectedMessageId: target.messageId, expectedThroughSeq: target.throughSeq, text: 'Fixture reply', confirm: true };
}

test('fresh SQLite, authenticated MCP discovery, opt-in receiving, approved reply and local acknowledgement', async t => {
  const f = await fixture(t);
  assert.equal((await f.rpc('server/discover')).result.supportedVersions[0], '2026-07-28');
  assert.equal((await f.rpc('initialize')).result.serverInfo.name, 'telegram-business-bridge');
  const initial = await f.call('telegram_bridge_status');
  assert.equal(initial.configured, true);
  assert.equal(initial.receiver.enabled, false);
  assert.equal(initial.sender.enabled, false);
  assert.equal(f.calls.length, 0);

  const unsigned = await fetch(f.local, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.equal(unsigned.status, 403);

  const signedRequest = await f.signed('tools/list');
  const bytes = await signedRequest.arrayBuffer();
  const makeRequest = () => fetch(f.local, { method: 'POST', headers: signedRequest.headers, body: bytes });
  const catalogue = await (await makeRequest()).json();
  assert(catalogue.result.tools.some(tool => tool.name === 'send_telegram_reply'));
  assert.equal((await makeRequest()).status, 403);

  const inboxSeq = await receive(f);
  const target = await f.call('read_telegram_reply_target', { inboxSeq });
  assert.equal(target.chatId, chatId);
  assert.deepEqual(await f.call('send_telegram_reply', { ...approval(target), confirm: false }), { code: -32602, message: 'Invalid tool or arguments' });
  assert.equal((await f.call('send_telegram_reply', { ...approval(target), expectedThroughSeq: target.throughSeq + 1 })).error, 'approval_target_changed');
  const concurrent = await Promise.all([f.call('send_telegram_reply', approval(target)), f.call('send_telegram_reply', approval(target))]);
  assert.equal(concurrent.filter(result => result.state === 'sent').length, 1);
  const outgoing = f.calls.filter(call => call.method === 'sendMessage');
  assert.equal(outgoing.length, 1);
  assert.deepEqual(outgoing[0].body.reply_parameters, { message_id: 17, allow_sending_without_reply: false });
  assert.equal(outgoing[0].body.chat_id, chatId);
  assert.equal((await f.call('send_telegram_reply', approval(target))).error, 'reply_already_sent');
  assert.deepEqual((await f.call('ack_telegram_inbox_items', { seqs: [inboxSeq], confirm: true })).processedSeqs, [inboxSeq]);
});

test('an edit invalidates a target before any Business verification or send', async t => {
  const f = await fixture(t, { laterChange: true });
  const inboxSeq = await receive(f);
  assert.equal((await f.call('read_telegram_reply_target', { inboxSeq })).error, 'context_has_changed');
  assert.equal((await f.call('send_telegram_reply', { inboxSeq, expectedThroughSeq: 2, expectedMessageId: 17, text: 'Fixture', confirm: true })).error, 'context_has_changed');
  assert.equal(f.calls.some(call => ['getBusinessConnection', 'sendMessage'].includes(call.method)), false);
});

test('uncertain transmission is durable and cannot be repeated', async t => {
  const f = await fixture(t, { uncertain: true });
  const inboxSeq = await receive(f);
  const target = await f.call('read_telegram_reply_target', { inboxSeq });
  assert.equal((await f.call('send_telegram_reply', approval(target))).error, 'send_outcome_uncertain');
  assert.equal((await f.call('send_telegram_reply', approval(target))).error, 'prior_send_uncertain');
  assert.equal(f.calls.filter(call => call.method === 'sendMessage').length, 1);
});
