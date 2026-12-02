import { copyFile, mkdir, rm } from 'node:fs/promises';

const dist = new URL('./dist/', import.meta.url);
const server = new URL('server/', dist);
const metadata = new URL('.openai/', dist);

await rm(dist, { recursive: true, force: true });
await Promise.all([mkdir(server, { recursive: true }), mkdir(metadata, { recursive: true })]);
await Promise.all([
  copyFile(new URL('./worker/index.mjs', import.meta.url), new URL('index.js', server)),
  copyFile(new URL('./.openai/hosting.json', import.meta.url), new URL('hosting.json', metadata)),
]);
