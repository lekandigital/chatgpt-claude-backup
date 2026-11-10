import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { webcrypto } from 'node:crypto';
import { JSDOM } from 'jsdom';
import { until } from './helpers.mjs';

const read = file => fs.readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8');
const IDS = ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222'];
const STAMP = 1794304800;
function conversation(id, index) {
  const node = (key, parent, children, role, content, metadata = {}) => ({ id: key, parent, children,
    message: { id: `message-${key}`, author: { role }, content, metadata, recipient: 'all', create_time: STAMP } });
  return { id, title: `Fixture chat ${index}`, create_time: STAMP, update_time: STAMP,
    current_node: 'answer', mapping: {
      root: { id: 'root', parent: null, children: ['question'] },
      question: node('question', 'root', ['thought'], 'user', { content_type: 'text', parts: [`question ${index}`] },
        { attachments: [{ id: `file-Fixture${index}Attachment`, name: `source-${index}.txt`, size: 18, mime_type: 'text/plain' }] }),
      thought: node('thought', 'question', ['answer'], 'assistant', { content_type: 'thoughts', thoughts: [{ summary: `summary ${index}`, content: `stored thinking ${index}` }] }),
      answer: node('answer', 'thought', [], 'assistant', { content_type: 'text', parts: [`final answer ${index}`] }),
    } };
}
const conversations = IDS.map(conversation);
const summaries = conversations.map(conv => ({ id: conv.id, title: conv.title, create_time: conv.create_time, update_time: conv.update_time }));

async function fixture() {
  const dom = new JSDOM(read('chatgpt/archive/archive.html'), { url: 'https://extension.example/chatgpt/archive/archive.html', runScripts: 'outside-only' });
  const { window } = dom;
  const context = dom.getInternalVMContext();
  const storage = {}, requests = [], unknown = [], downloads = [], blobURLs = new Map();
  let sequence = 0;
  Object.assign(window, { Blob, TextDecoder, TextEncoder, Uint8Array, ArrayBuffer });
  Object.defineProperty(window, 'crypto', { value: webcrypto });
  window.URL.createObjectURL = blob => { const id = `blob:fixture-${++sequence}`; blobURLs.set(id, blob); return id; };
  window.URL.revokeObjectURL = id => blobURLs.delete(id);
  window.console = { log() {}, warn() {}, error() {} };
  window.Worker = class {
    postMessage({ id, ms }) { if (ms <= 2000) setImmediate(() => this.onmessage?.({ data: id })); }
    terminate() {}
  };
  window.fetch = async () => new Response('', { status: 404 });
  const api = {
    json: async route => {
      requests.push(route);
      let value;
      if (route.startsWith('/backend-api/conversations?')) {
        const params = new URL(route, 'https://chatgpt.com').searchParams;
        value = { items: params.get('offset') === '0' && !params.has('is_archived') && !params.has('is_starred') ? summaries : [] };
      } else if (route.startsWith('/backend-api/gizmos/snorlax/sidebar?')) value = { items: [], cursor: null };
      else if (route.startsWith('/backend-api/conversation/')) value = conversations.find(c => route === `/backend-api/conversation/${c.id}`);
      else if (route.startsWith('/backend-api/my/recent/image_gen?')) value = { items: [], cursor: null };
      else if (['/backend-api/memories?include_memory_entries=true', '/backend-api/user_system_messages', '/backend-api/me', '/backend-api/settings/user', '/backend-api/shared_conversations?offset=0&limit=100&order=created'].includes(route)) value = { fixture: 'account data' };
      if (value === undefined) { unknown.push(route); return { ok: false, code: 'HTTP_404' }; }
      return { ok: true, value };
    },
    scanFiles: async () => ({ ok: true, value: { files: [] } }),
    file: async spec => {
      requests.push(`FILE ${spec.id}`);
      const index = IDS.indexOf(spec.conversationId);
      const bytes = Buffer.from(`attachment text ${index}\n`);
      return { ok: true, value: { handle: `handle-${index}`, filename: `source-${index}.txt`, size: bytes.length, mime: 'text/plain', verified: true } };
    },
    chunk: async handle => ({ ok: true, value: Buffer.from(`attachment text ${handle.slice(-1)}\n`).toString('base64') }),
    release: async () => ({ ok: true }),
  };
  window[Symbol.for('chatgpt-attachment-downloader-archive-v1')] = api;
  window.chrome = {
    runtime: { getURL: p => `chrome-extension://fixture/${p}` },
    tabs: {
      getCurrent: async () => ({ id: 10 }),
      create: async ({ url }) => ({ id: 20, url, status: 'complete' }),
      get: async id => ({ id, url: 'https://chatgpt.com/', status: 'complete' }),
      update: async (id, props) => ({ id, ...props }), remove: async () => {},
    },
    scripting: { executeScript: async ({ func, args }) => [{ result: await func(...args) }] },
    downloads: {
      download: async ({ url, filename }) => {
        const blob = blobURLs.get(url);
        assert.ok(blob instanceof Blob);
        const id = downloads.length + 1;
        downloads.push({ id, filename: `/home/test/Downloads/${filename}`, relative: filename, blob, state: 'complete', fileSize: blob.size });
        return id;
      },
      search: async ({ id }) => [downloads[id - 1]], erase: async () => [], cancel: async () => {},
      onChanged: { addListener() {}, removeListener() {} },
    },
    storage: { local: {
      get: async key => ({ [key]: storage[key] }),
      set: async values => Object.assign(storage, JSON.parse(JSON.stringify(values))),
    } },
  };
  for (const file of ['claude/jszip.min.js', 'common/combined-export.js', 'chatgpt/archive/archive.js']) {
    vm.runInContext(read(file), context, { filename: file });
  }
  await new Promise(setImmediate);
  return { dom, window, storage, requests, unknown, downloads,
    async run({ selected = null, named = '' } = {}) {
      const document = window.document;
      document.getElementById('root').value = named;
      if (selected) document.getElementById('ids').value = selected.join('\n');
      document.getElementById(selected ? 'run-some' : 'run-all').click();
      await until(() => ['done', 'error', 'stopped'].includes(storage['backup-status:chatgpt']?.phase) && !document.getElementById('run-all').disabled, 'archive page did not complete');
      return storage['backup-status:chatgpt'];
    },
    async files() { return new Map(await Promise.all(downloads.map(async row => [row.relative, await row.blob.text()]))); },
  };
}

describe('built ChatGPT archive page combining integration', () => {
  it('combines a full archive and keeps unchanged chat content on a named-root rerun', async () => {
    const env = await fixture();
    try {
      const first = await env.run({ named: 'Named ChatGPT backup' });
      assert.equal(first.phase, 'done');
      assert.equal(first.archived, 2);
      assert.equal(first.failed, 0);
      const files = await env.files();
      const root = 'Named ChatGPT backup';
      const aggregate = files.get(`${root}/combined-export.md`);
      assert.ok(aggregate);
      assert.doesNotMatch(aggregate, /^## .*combined-report\.json$/m);
      for (const index of [0, 1]) {
        const manifestPath = [...files.keys()].find(p => p.endsWith('/manifest.json') && p.includes(`Fixture chat ${index}`));
        assert.ok(manifestPath);
        const folder = manifestPath.slice(0, -'/manifest.json'.length);
        const manifest = JSON.parse(files.get(manifestPath));
        assert.equal(manifest.stats.thinking, 1);
        assert.equal(manifest.stats.uploads, 1);
        assert.equal(manifest.stats.failed, 0);
        for (const suffix of ['conversation.json', 'transcript.md', 'thinking.md', 'combined-report.json', 'combined-export.md']) assert.ok(files.has(`${folder}/${suffix}`), suffix);
        assert.match(files.get(`${folder}/combined-export.md`), new RegExp(`final answer ${index}`));
        assert.match(aggregate, new RegExp(`stored thinking ${index}`));
        assert.match(aggregate, new RegExp(`attachment text ${index}`));
      }
      const reads = env.requests.filter(route => /^\/backend-api\/conversation\//.test(route)).length;
      const afterFirst = env.downloads.length;
      const second = await env.run({ named: root });
      assert.equal(second.phase, 'done');
      assert.equal(second.archived, 0);
      assert.equal(second.skipped, 2);
      assert.equal(env.requests.filter(route => /^\/backend-api\/conversation\//.test(route)).length, reads, 'unchanged chats are not fetched again');
      assert.equal(env.downloads.slice(afterFirst).filter(row => row.relative.endsWith('/conversation.json')).length, 0);
      const rerendered = (await env.files()).get(`${root}/combined-export.md`);
      assert.match(rerendered, /final answer 0/);
      assert.match(rerendered, /final answer 1/);
      assert.match(rerendered, /attachment text 0/);
      assert.deepEqual(env.unknown, []);
    } finally { env.dom.window.close(); }
  });

  it('saves selected fresh exports in one chat folder without root status or resume state', async () => {
    const env = await fixture();
    try {
      const status = await env.run({ selected: [IDS[0]] });
      assert.equal(status.phase, 'done');
      assert.equal(status.archived, 1);
      const files = await env.files();
      const prefixes = new Set([...files.keys()].map(p => p.split('/')[0]));
      assert.equal(prefixes.size, 1);
      assert.match([...prefixes][0], /^2026-11-10 Fixture chat 0/);
      assert.ok([...files.keys()].some(p => p.endsWith('/combined-export.md')));
      assert.ok(![...files.keys()].some(p => /(?:^|\/)_(?:status|index|conversations)\./.test(p)));
      assert.equal(env.storage['cga:archive-state'], undefined);
      assert.match([...files].find(([p]) => p.endsWith('/combined-export.md'))[1], /attachment text 0/);
      assert.deepEqual(env.unknown, []);
    } finally { env.dom.window.close(); }
  });
});
