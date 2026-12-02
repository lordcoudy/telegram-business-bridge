import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, chmodSync, symlinkSync, rmSync, mkdirSync, existsSync, readFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfiguration } from '../vps/configuration.mjs';
function fixture() {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'vps-configuration-'));
  const credentials = Object.fromEntries(['master', 'gatewayKey', 'tlsKey', 'tlsCert'].map(k => [k, join(dir, k)]));
  const manifest = { ownerId: 'synthetic-owner', ownerEmail: 'owner@example.test', audience: 'https://vps.example.test', origin: 'https://fixture.chatgpt.site', databasePath: join(dir, 'data.sqlite'), credentials };
  const file = join(dir, 'configuration.json');
  const write = (path, value) => writeFileSync(path, value, { mode: 0o600 });
  write(credentials.master, Buffer.alloc(32, 3).toString('base64url') + '\n');
  write(credentials.gatewayKey, Buffer.alloc(32, 7));
  // Intentionally fake PEM fixtures. No key generation and no TLS listener.
  write(credentials.tlsKey, '-----BEGIN PRIVATE KEY-----\nU1lOVEhFVElD\n-----END PRIVATE KEY-----\n');
  write(credentials.tlsCert, '-----BEGIN CERTIFICATE-----\nU1lOVEhFVElD\n-----END CERTIFICATE-----\n');
  return { dir, credentials, manifest, file, write, save(value = manifest) { write(file, JSON.stringify(value)); }, close() { rmSync(dir, { recursive: true, force: true }); } };
}
function rejected(file) { assert.throws(() => loadConfiguration(file), error => error.message === 'invalid_local_configuration' && !error.cause); }

test('explicit loader returns inactive bounded configuration without creating database or logging', () => {
  const f = fixture(); try {
    f.save(); const result = loadConfiguration(f.file);
    assert.equal(result.activated, false); assert.equal(result.listenHost, '127.0.0.1'); assert.equal(result.port, 8443);
    assert.equal(result.runtimeConfig.master, Buffer.alloc(32, 3).toString('base64url'));
    assert.equal(Object.hasOwn(result.runtimeConfig, 'origin'), false);
    assert.equal(result.authentication.ownerId, f.manifest.ownerId);
    assert.deepEqual(result.authentication.key, new Uint8Array(32).fill(7));
    assert(Buffer.isBuffer(result.tls.key)); assert(Buffer.isBuffer(result.tls.cert));
    assert.equal(existsSync(f.manifest.databasePath), false);
    const manifest = { ...f.manifest };
    delete manifest.origin;
    f.save(manifest);
    assert.deepEqual(loadConfiguration(f.file), result);
    f.save({ ...manifest, activated: true, port: 9443, listenHost: '::1' });
    assert.equal(loadConfiguration(f.file).activated, true);
  } finally { f.close(); }
});

test('unknown or missing fields, nonboolean activation, null defaults and malformed URL are rejected', () => {
  const f = fixture(); try {
    const patches = [{ unknown: 'no' }, { activated: 'false' }, { activated: 1 }, { activated: null }, { port: 443 }, { port: 65536 }, { port: 8443.1 }, { port: '8443' }, { port: null }, { listenHost: 'localhost' }, { listenHost: null }, { ownerId: 'bad\nowner' }, { ownerEmail: 'owner@test\r\n' }, { audience: 'http://vps.example.test' }, { audience: 'https://vps.example.test/mcp' }, { audience: 'https://vps.example.test/' }, { audience: 'https://vps.example.test?secret=x' }, { audience: 'https://user:pass@vps.example.test' }, { origin: 'https://not-sites.example.test' }, { databasePath: 'relative.sqlite' }, { databasePath: f.credentials.master }, { credentials: { ...f.credentials, extra: '/tmp/no' } }];
    for (const patch of [...patches, { origin: null }]) { f.save({ ...f.manifest, ...patch }); rejected(f.file); }
    for (const key of ['ownerId', 'ownerEmail', 'audience', 'databasePath', 'credentials']) { const m = { ...f.manifest }; delete m[key]; f.save(m); rejected(f.file); }
  } finally { f.close(); }
});

test('symlinks, public modes, directories and symlink parents are rejected without leaking paths', () => {
  const f = fixture(); try {
    f.save(); chmodSync(f.credentials.master, 0o644); rejected(f.file); chmodSync(f.credentials.master, 0o600);
    chmodSync(f.file, 0o640); rejected(f.file); chmodSync(f.file, 0o600);
    const real = join(f.dir, 'real-master'); f.write(real, readFileSync(f.credentials.master));
    rmSync(f.credentials.master); symlinkSync(real, f.credentials.master); rejected(f.file); rmSync(f.credentials.master); f.write(f.credentials.master, readFileSync(real));
    const parent = join(f.dir, 'subdir'); mkdirSync(parent); const parentLink = join(f.dir, 'parent-link'); symlinkSync(parent, parentLink);
    f.save({ ...f.manifest, databasePath: join(parentLink, 'db.sqlite') }); rejected(f.file);
    f.save({ ...f.manifest, credentials: { ...f.credentials, tlsKey: parent } }); rejected(f.file);
    f.save(); symlinkSync(real, f.manifest.databasePath); rejected(f.file); rmSync(f.manifest.databasePath);
    chmodSync(parent, 0o777); f.save({ ...f.manifest, databasePath: join(parent, 'db.sqlite') }); rejected(f.file);
  } finally { f.close(); }
});

test('bounded canonical keys and PEM shapes reject malformed secrets with generic error only', () => {
  const f = fixture(); try {
    f.save(); const goodMaster = readFileSync(f.credentials.master), goodGateway = readFileSync(f.credentials.gatewayKey), goodKey = readFileSync(f.credentials.tlsKey);
    for (const value of ['CANARY_PRIVATE_CONTENT', Buffer.alloc(32, 3).toString('base64'), 'A'.repeat(129)]) { f.write(f.credentials.master, value); rejected(f.file); }
    f.write(f.credentials.master, goodMaster);
    for (const value of [Buffer.alloc(31), Buffer.alloc(33), Buffer.alloc(32, 3)]) { f.write(f.credentials.gatewayKey, value); rejected(f.file); }
    f.write(f.credentials.gatewayKey, goodGateway);
    for (const value of ['CANARY_SECRET_KEY', '-----BEGIN RSA PRIVATE KEY-----\nAAAA\n-----END EC PRIVATE KEY-----\n', Buffer.alloc(65537, 65)]) { f.write(f.credentials.tlsKey, value); rejected(f.file); }
    f.write(f.credentials.tlsKey, goodKey); f.write(f.credentials.tlsCert, Buffer.alloc(262145, 65)); rejected(f.file);
    f.write(f.file, '{"CANARY_MALFORMED_JSON":'); rejected(f.file);
  } finally { f.close(); }
});

test('missing and relative manifest paths produce only generic errors', () => {
  rejected('/tmp/definitely-not-a-real-vps-manifest.json');
  // A relative explicit path is never resolved using ambient current directory.
  rejected('configuration.json');
});

test('explicit loopback HTTP requires only protected master/gateway, keeps external HTTPS and configured MCP path', () => {
  const f = fixture(); try {
    const credentials = { master: f.credentials.master, gatewayKey: f.credentials.gatewayKey };
    const manifest = { ...f.manifest, credentials, transportMode: 'loopback-http', mcpPath: '/dot-business/mcp' };
    // Removing TLS fixtures proves the mode does not read or require them.
    rmSync(f.credentials.tlsKey); rmSync(f.credentials.tlsCert);
    f.save(manifest); const configuration = loadConfiguration(f.file);
    assert.equal(configuration.transportMode, 'loopback-http'); assert.equal(configuration.tls, undefined);
    assert.equal(configuration.listenHost, '127.0.0.1'); assert.equal(configuration.activated, false);
    assert.equal(configuration.authentication.audience, 'https://vps.example.test');
    assert.equal(configuration.authentication.mcpPath, '/dot-business/mcp');
    for (const host of ['0.0.0.0', '::', '::1', '127.0.0.2', 'localhost', '[::1]', '127.1', null]) { f.save({ ...manifest, listenHost: host }); rejected(f.file); }
    for (const patch of [{ audience: 'http://vps.example.test' }, { credentials: f.credentials }, { credentials: { master: credentials.master } }, { mcpPath: '/unapproved' }, { transportMode: 'http' }, { transportMode: null }, { transportMode: false }]) { f.save({ ...manifest, ...patch }); rejected(f.file); }
    f.save(manifest); chmodSync(credentials.gatewayKey, 0o644); rejected(f.file);
  } finally { f.close(); }
});

test('HTTPS remains default and still requires all four protected credential files', () => {
  const f = fixture(); try {
    f.save(); assert.equal(loadConfiguration(f.file).transportMode, 'https');
    f.save({ ...f.manifest, transportMode: 'https' }); assert(Buffer.isBuffer(loadConfiguration(f.file).tls.key));
    f.save({ ...f.manifest, credentials: { master: f.credentials.master, gatewayKey: f.credentials.gatewayKey } }); rejected(f.file);
  } finally { f.close(); }
});
