import { constants, openSync, closeSync, fstatSync, lstatSync, readSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import { isIP } from 'node:net';

// Explicit invocation only: no environment lookup, file read or secret generation
// occurs at module import. Returned bytes are sensitive; callers must not log them.
const rootFields = ['ownerId', 'ownerEmail', 'audience', 'origin', 'databasePath', 'credentials', 'listenHost', 'port', 'activated', 'mcpPath', 'transportMode', 'telegram'];
const requiredFields = ['ownerId', 'ownerEmail', 'audience', 'databasePath', 'credentials'];
const credentialFields = ['master', 'gatewayKey', 'tlsKey', 'tlsCert'];
const fail = () => { throw Error('invalid_local_configuration'); };
function object(value) { return value !== null && typeof value === 'object' && !Array.isArray(value); }
function path(value) {
  if (typeof value !== 'string' || value.length > 4096 || /[\0\r\n]/.test(value) || !isAbsolute(value) || resolve(value) !== value) fail();
  return value;
}
function noSymlinkParents(filename) {
  for (let dir = dirname(filename); ; dir = dirname(dir)) {
    const stat = lstatSync(dir);
    if (!stat.isDirectory() || stat.isSymbolicLink()) fail();
    const uid = typeof process.geteuid === 'function' ? process.geteuid() : stat.uid;
    if (stat.uid !== 0 && stat.uid !== uid) fail();
    // Permit a root-owned sticky /tmp ancestor, not ordinary shared-write dirs.
    if ((stat.mode & 0o022) && !(stat.uid === 0 && (stat.mode & 0o1000))) fail();
    if (dirname(dir) === dir) break;
  }
}
function privateRegular(stat) {
  // Require owner-readable 0400/0600, no executable/group/other permission bits.
  if (!stat.isFile() || ![0o400, 0o600].includes(stat.mode & 0o7777) || (typeof process.geteuid === 'function' && stat.uid !== process.geteuid())) fail();
}
export function readProtected(filename, maximum) {
  path(filename); noSymlinkParents(filename);
  // Keep FIFOs from blocking before fstat can reject them.
  const fd = openSync(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let buffer;
  try {
    try {
      const before = fstatSync(fd);
      privateRegular(before);
      if (before.size <= 0 || before.size > maximum) fail();
      buffer = Buffer.alloc(before.size + 1);
      let total = 0;
      while (total < buffer.length) {
        const n = readSync(fd, buffer, total, buffer.length - total, null);
        if (n === 0) break;
        total += n;
      }
      const after = fstatSync(fd);
      const byPath = lstatSync(filename);
      privateRegular(after);
      privateRegular(byPath);
      if (total !== before.size || after.size !== before.size || after.mtimeMs !== before.mtimeMs ||
        after.ctimeMs !== before.ctimeMs || byPath.ino !== before.ino || byPath.dev !== before.dev ||
        byPath.mtimeMs !== after.mtimeMs || byPath.ctimeMs !== after.ctimeMs) fail();
      return buffer.subarray(0, total);
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    buffer?.fill(0);
    throw error;
  }
}
function origin(value, sites = false) {
  if (typeof value !== 'string' || value.length > 2048) fail();
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.origin !== value || url.username || url.password || url.search || url.hash || (sites && !url.hostname.endsWith('.chatgpt.site'))) fail();
  return value;
}
function database(filename) {
  path(filename); noSymlinkParents(filename);
  try { privateRegular(lstatSync(filename)); }
  catch (error) { if (error?.code !== 'ENOENT') throw error; }
  return filename;
}
function telegramSettings(settings) {
  if (settings === undefined) return null;
  const fields = ['ownerUserId', 'connectionId', 'replyChatIds'];
  const validId = id => Number.isSafeInteger(id) && id > 0;
  if (!object(settings) || Object.keys(settings).length !== fields.length || fields.some(field => !Object.hasOwn(settings, field))) fail();
  const { ownerUserId, connectionId, replyChatIds } = settings;
  if (!validId(ownerUserId) || typeof connectionId !== 'string' || !/^[\x21-\x7e]{1,256}$/.test(connectionId)) fail();
  if (!Array.isArray(replyChatIds) || replyChatIds.length > 100 || replyChatIds.some(id => !validId(id) || id === ownerUserId) || new Set(replyChatIds).size !== replyChatIds.length) fail();
  return Object.freeze({ ownerUserId, connectionId, replyChatIds: Object.freeze(replyChatIds) });
}
export function loadConfiguration(manifestPath) {
  try {
    const manifest = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(readProtected(manifestPath, 16384)));
    if (!object(manifest) || Object.keys(manifest).some(k => !rootFields.includes(k)) || requiredFields.some(k => !Object.hasOwn(manifest, k))) fail();
    if (typeof manifest.ownerId !== 'string' || !/^[\x21-\x7e]{1,256}$/.test(manifest.ownerId)) fail();
    if (typeof manifest.ownerEmail !== 'string' || manifest.ownerEmail.length > 254 || !/^[^\s@\x00-\x20\x7f-\uffff]+@[^\s@\x00-\x20\x7f-\uffff]+\.[^\s@\x00-\x20\x7f-\uffff]+$/.test(manifest.ownerEmail)) fail();
    const audience = origin(manifest.audience);
    if (Object.hasOwn(manifest, 'origin')) origin(manifest.origin, true);
    const mcpPath=manifest.mcpPath??'/mcp';
    if(!['/mcp','/dot-business/mcp'].includes(mcpPath)||manifest.mcpPath===null)fail();
    const transportMode = manifest.transportMode ?? 'https';
    if (!['https', 'loopback-http'].includes(transportMode) || manifest.transportMode === null) fail();
    const fields = transportMode === 'https' ? credentialFields : ['master', 'gatewayKey'];
    if (!object(manifest.credentials) || Object.keys(manifest.credentials).sort().join(',') !== [...fields].sort().join(',')) fail();
    const paths = fields.map(k => path(manifest.credentials[k]));
    const databasePath = database(manifest.databasePath);
    if (new Set([...paths, databasePath, manifestPath]).size !== fields.length + 2) fail();
    const listenHost = manifest.listenHost ?? '127.0.0.1';
    if (transportMode === 'loopback-http' && listenHost !== '127.0.0.1') fail();
    const port = manifest.port ?? 8443, activated = manifest.activated ?? false;
    if (typeof listenHost !== 'string' || !isIP(listenHost) || !Number.isInteger(port) || port < 1024 || port > 65535 || typeof activated !== 'boolean') fail();
    // Explicit null is not a default and must not mask a configuration mistake.
    if (['listenHost', 'port', 'activated'].some(k => Object.hasOwn(manifest, k) && manifest[k] === null)) fail();
    const masterBytes = readProtected(paths[0], 128);
    const master = new TextDecoder('utf-8', { fatal: true }).decode(masterBytes).replace(/\n$/, '');
    if (!/^[A-Za-z0-9_-]{43}$/.test(master) || Buffer.from(master, 'base64url').length !== 32 || Buffer.from(master, 'base64url').toString('base64url') !== master) fail();
    const gatewayKey = readProtected(paths[1], 32);
    if (gatewayKey.length !== 32 || Buffer.from(master, 'base64url').equals(gatewayKey)) fail();
    let tls;
    if (transportMode === 'https') {
      const tlsKey = readProtected(paths[2], 65536), tlsCert = readProtected(paths[3], 262144);
      // Structural PEM check only. createHttpsServer must validate actual key/cert
      // material and matching public keys before listening. Encrypted keys unsupported.
      if (tlsKey.some(b => b > 127) || tlsCert.some(b => b > 127)) fail();
      if (!/^-----BEGIN ((?:RSA |EC )?PRIVATE KEY)-----\r?\n[A-Za-z0-9+/=\r\n]+-----END \1-----\r?\n?$/.test(tlsKey.toString('ascii'))) fail();
      if (!/^(?:-----BEGIN CERTIFICATE-----\r?\n[A-Za-z0-9+/=\r\n]+-----END CERTIFICATE-----\r?\n?)+$/.test(tlsCert.toString('ascii'))) fail();
      tls = { key: Buffer.from(tlsKey), cert: Buffer.from(tlsCert) };
    }
    return {
      runtimeConfig: Object.freeze({ master, ownerEmail: manifest.ownerEmail, telegram: telegramSettings(manifest.telegram) }),
      authentication: { key: new Uint8Array(gatewayKey), audience, ownerId: manifest.ownerId, ownerEmail: manifest.ownerEmail, mcpPath },
      tls, transportMode,
      databasePath, listenHost, port, activated,
    };
  } catch { throw Error('invalid_local_configuration'); }
}
