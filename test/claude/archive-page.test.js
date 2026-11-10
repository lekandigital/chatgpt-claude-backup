const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { JSDOM } = require('jsdom');

const ROOT = path.resolve(__dirname, '../..');
const CHAT = '11111111-1111-4111-8111-111111111111';
const CODE = 'session_01MiXeDCaseAbCdEFgH';
const ORG = '22222222-2222-4222-8222-222222222222';
const DATE = '2026-11-10T10:00:00.000Z';
const chatSummary = { uuid: CHAT, name: 'Normal chat', created_at: DATE, updated_at: DATE };
const codeSummary = { id: CODE, title: 'Cloud session', created_at: DATE, last_event_at: DATE };
const chat = { ...chatSummary, current_leaf_message_uuid: 'chat-assistant', chat_messages: [
  { uuid: 'chat-user', parent_message_uuid: '00000000-0000-4000-8000-000000000000', sender: 'human', created_at: DATE,
    content: [{ type: 'text', text: 'normal chat request' }] },
  { uuid: 'chat-assistant', parent_message_uuid: 'chat-user', sender: 'assistant', created_at: DATE,
    content: [{ type: 'thinking', thinking: 'normal chat thinking' }, { type: 'text', text: 'normal chat response' }] },
] };
const events = [
  { sequence_num: '1', event_id: 'event-one', payload: { type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'cloud session request' }] } } },
  { sequence_num: '2', event_id: 'event-two', payload: { type: 'assistant', message: { role: 'assistant', content: [
    { type: 'thinking', thinking: 'cloud stored thinking' },
    { type: 'tool_use', id: 'write-tool', name: 'Write', input: { file_path: '/home/claude/proof.py', content: 'print("cloud proof")\n' } },
  ] } } },
  { sequence_num: '3', event_id: 'event-three', payload: { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'cloud final response from page two' }] } } },
];

async function archivePage({ sessionEvents = events, workerEvents = [], codeListFailure = false } = {}) {
  const dom = new JSDOM(fs.readFileSync(path.join(ROOT, 'claude/archive.html'), 'utf8'), {
    url: 'https://extension.example/claude/archive.html', runScripts: 'outside-only',
  });
  const { window } = dom;
  const context = dom.getInternalVMContext();
  const urls = new Map(), downloads = new Map(), storage = {}, requests = [], unknown = [];
  const listeners = new Set();
  let blobId = 0, downloadId = 0;
  Object.assign(window, { Blob, TextDecoder, TextEncoder, Uint8Array, ArrayBuffer });
  window.console = { log() {}, warn() {}, error() {} };
  window.URL.createObjectURL = (blob) => { const id = `blob:fixture-${++blobId}`; urls.set(id, blob); return id; };
  window.URL.revokeObjectURL = (id) => urls.delete(id);
  window.Worker = class {
    postMessage({ id, ms }) {
      // API pacing/tab polls are immediate in this fixture. Leave timeout and
      // heartbeat watchdogs dormant so they cannot race completed operations.
      if (ms <= 1000) setImmediate(() => this.onmessage?.({ data: id }));
    }
    terminate() {}
  };
  window.fetch = async (input, options) => {
    const url = String(input);
    requests.push({ url, options });
    if (url.includes('archive-hints.json')) return new Response('', { status: 404 });
    let body;
    if (url === '/api/organizations') body = [{ uuid: ORG, name: 'Fixture account', capabilities: ['chat'] }];
    else if (url.startsWith(`/api/organizations/${ORG}/chat_conversations_v2?`)) body = { data: [chatSummary], has_more: false };
    else if (url === `/api/organizations/${ORG}/chat_conversations`) body = [chatSummary];
    else if (url.startsWith(`/api/organizations/${ORG}/chat_conversations/${CHAT}?`)) body = chat;
    else if (url.startsWith(`/api/organizations/${ORG}/account/files?`)) body = { files: [], next_cursor: null };
    else if (url.startsWith('/v1/code/sessions?')) {
      if (codeListFailure) return new Response('{"error":"fixture session listing denied"}', { status: 403 });
      body = { data: [codeSummary], next_cursor: null };
    }
    else if (url === `/v1/code/sessions/${CODE}`) body = { response_shape: codeSummary };
    else if (url.startsWith(`/v1/code/sessions/${CODE}/events?`)) {
      const cursor = new URL(url, 'https://claude.ai').searchParams.get('cursor');
      body = cursor === null ? { data: sessionEvents.slice(0, 2), next_cursor: 'after-page-one' } : { data: sessionEvents.slice(2), next_cursor: null };
    } else if (url.startsWith(`/v1/code/sessions/${CODE}/teleport-events?`)) {
      const cursor = new URL(url, 'https://claude.ai').searchParams.get('cursor');
      body = !workerEvents.length ? { data: [], next_cursor: null } : cursor === null
        ? { data: workerEvents.slice(0, 2), next_cursor: 'worker cursor /+=?' }
        : { data: workerEvents.slice(2), next_cursor: null };
    } else { unknown.push(url); return new Response('{"error":"unexpected fixture request"}', { status: 404 }); }
    return new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
  };
  window.chrome = {
    runtime: { getURL: (p) => `chrome-extension://fixture/${p}` },
    tabs: {
      getCurrent: async () => ({ id: 10 }),
      create: async ({ url }) => ({ id: 20, url, status: 'complete' }),
      get: async (id) => ({ id, url: 'https://claude.ai/recents', status: 'complete' }),
      update: async (id, props) => ({ id, ...props }),
      remove: async () => {},
    },
    scripting: { executeScript: async ({ func, args }) => [{ result: await func(...args) }] },
    downloads: {
      download: async ({ url, filename }) => {
        const blob = urls.get(url);
        assert.ok(blob instanceof Blob, 'archive should download the actual generated Blob');
        const id = ++downloadId;
        downloads.set(id, { id, filename: `/home/test/Downloads/${filename}`, relative: filename, blob, state: 'complete', danger: 'safe' });
        return id;
      },
      search: async ({ id }) => [downloads.get(id)],
      erase: async () => [], cancel: async () => {},
      onChanged: { addListener: (fn) => listeners.add(fn), removeListener: (fn) => listeners.delete(fn) },
    },
    storage: { local: {
      get: async (key) => ({ [key]: storage[key] }),
      set: async (values) => Object.assign(storage, JSON.parse(JSON.stringify(values))),
    } },
  };
  for (const file of ['claude/lib/export-core.js', 'claude/lib/code-export.js', 'claude/code-archive.js', 'claude/jszip.min.js', 'common/combined-export.js', 'claude/archive.js']) {
    vm.runInContext(fs.readFileSync(path.join(ROOT, file), 'utf8'), context, { filename: file });
  }
  await new Promise(setImmediate);
  return {
    window, dom, requests, storage, unknown,
    get: (expr) => vm.runInContext(expr, context),
    async files() { return new Map(await Promise.all([...downloads.values()].map(async (entry) => [entry.relative, await entry.blob.text()]))); },
  };
}

function findPath(files, suffix) {
  const paths = [...files.keys()].filter(p => p.endsWith(suffix));
  assert.equal(paths.length, 1, `expected one ${suffix}, got ${paths.join(', ')}`);
  return paths[0];
}

describe('Claude archive page with real orchestration and download pipeline', () => {
  it('backs up normal chats and Code sessions, all event pages and aggregate combined files', async () => {
    const env = await archivePage();
    try {
      await env.get('run')({ force: true, includeProjects: false });
      const files = await env.files();
      const status = env.get('status');
      assert.equal(status.phase, 'done');
      assert.equal(status.archived, 2);
      assert.equal(status.failed, 0);
      assert.equal(status.errors.length, 0);
      assert.deepEqual(env.unknown, []);
      const manifests = [...files].filter(([p]) => p.endsWith('/manifest.json')).map(([p, text]) => ({ path: p, ...JSON.parse(text) }));
      assert.equal(manifests.length, 2);
      const normal = manifests.find(m => m.uuid === CHAT), code = manifests.find(m => m.uuid === CODE);
      assert.ok(normal && code);
      assert.equal(normal.stats.thinking, 1);
      assert.equal(code.stats.events, 3);
      assert.equal(code.stats.thinking, 1);
      const codeFolder = code.path.slice(0, -'/manifest.json'.length);
      assert.match(files.get(`${codeFolder}/transcript.md`), /cloud final response from page two/);
      assert.match(files.get(`${codeFolder}/thinking.md`), /cloud stored thinking/);
      assert.ok([...files].some(([p, text]) => p.startsWith(`${codeFolder}/created-files/`) && text === 'print("cloud proof")\n'));
      const aggregate = files.get('Claude Backup/combined-export.md');
      assert.ok(aggregate, 'full backup needs a root combined file');
      assert.match(aggregate, /normal chat response/);
      assert.match(aggregate, /cloud final response from page two/);
      assert.match(aggregate, /cloud stored thinking/);
      assert.match(aggregate, /print\("cloud proof"\)/);
      assert.doesNotMatch(aggregate, /^## .*combined-report\.json$/m, 'generated reports must not become source content');
      for (const manifest of manifests) {
        const folder = manifest.path.slice(0, -'/manifest.json'.length);
        assert.ok(files.has(`${folder}/combined-export.md`));
        assert.ok(files.has(`${folder}/combined-report.json`));
      }
      assert.ok(files.has('Claude Backup/_index.json'));
      assert.ok(files.has('Claude Backup/_status.json'));
      const codeReads = env.requests.filter(r => r.url.startsWith('/v1/code/'));
      assert.equal(codeReads.filter(r => r.url.includes('/events?')).length, 2);
      assert.ok(codeReads.every(r => r.options.headers['x-organization-uuid'] === ORG));
    } finally { env.dom.window.close(); }
  });

  it('saves a single Code session straight into Downloads without root bookkeeping', async () => {
    const env = await archivePage();
    try {
      await env.get('run')({ uuids: [CODE], includeProjects: false });
      const files = await env.files();
      assert.equal(env.get('status.phase'), 'done');
      assert.equal(env.get('status.archived'), 1);
      const path = findPath(files, '/session.json');
      assert.ok(path.startsWith('2026-11-10 Cloud session ['));
      assert.ok(!path.startsWith('Claude Backup/'));
      assert.ok([...files.keys()].every(p => p.startsWith(path.split('/')[0] + '/')));
      assert.ok(![...files.keys()].some(p => /(?:^|\/)_(?:status|index|conversations)\./.test(p)));
      assert.equal(env.storage.fullArchiveState, undefined, 'single fresh exports do not alter resume state');
      assert.equal([...files.keys()].filter(p => p.endsWith('/combined-export.md')).length, 1);
      assert.match(files.get(findPath(files, '/combined-export.md')), /cloud final response from page two/);
      assert.deepEqual(env.unknown, []);
    } finally { env.dom.window.close(); }
  });

  it('uses the actual sanitized attachment filename in transcripts and labels embedded bytes correctly', async () => {
    const text = 'embedded text attachment proof\n';
    const sessionEvents = JSON.parse(JSON.stringify(events));
    sessionEvents[0].payload.message.content.push({ type: 'document', title: 'report?.txt',
      source: { type: 'base64', media_type: 'text/plain', data: Buffer.from(text).toString('base64') } });
    const env = await archivePage({ sessionEvents });
    try {
      await env.get('run')({ uuids: [CODE], includeProjects: false });
      const files = await env.files();
      assert.equal(env.get('status.phase'), 'done');
      const manifestPath = findPath(files, '/manifest.json');
      const folder = manifestPath.slice(0, -'/manifest.json'.length);
      const manifest = JSON.parse(files.get(manifestPath));
      const attachment = manifest.files.find(file => file.kind === 'attachment');
      assert.ok(attachment?.ok);
      assert.equal(attachment.path, 'uploads/001 report_.txt');
      assert.equal(attachment.variant, 'embedded-event-bytes');
      assert.equal(files.get(`${folder}/${attachment.path}`), text);
      const transcript = files.get(`${folder}/transcript.md`);
      assert.match(transcript, /^Saved document: uploads\/001 report_\.txt$/m);
      assert.doesNotMatch(transcript, /^Saved document: .*report\?\.txt$/m);
      assert.match(files.get(`${folder}/combined-export.md`), /embedded text attachment proof/);
      assert.deepEqual(env.unknown, []);
    } finally { env.dom.window.close(); }
  });

  it('archives supplemental paginated worker history without treating SDK metadata as a missing attachment', async () => {
    const workerEvents = [
      { type: 'attachment', uuid: 'worker-meta', attachment: { type: 'plan_mode_reference', planFilePath: '/home/claude/plan.md' } },
      { type: 'user', uuid: 'worker-user', message: { role: 'user', content: [{ type: 'text', text: 'worker initial request' }] } },
      { type: 'assistant', uuid: 'worker-assistant', message: { role: 'assistant', content: [
        { type: 'thinking', thinking: 'unique supplemental worker thinking from page two' },
        { type: 'tool_use', id: 'worker-write', name: 'Write', input: { file_path: '/home/claude/worker-proof.py', content: 'print("supplemental worker code")\n' } },
        { type: 'text', text: 'worker completion from page two' },
      ] } },
    ];
    const env = await archivePage({ workerEvents });
    try {
      await env.get('run')({ uuids: [CODE], includeProjects: false });
      assert.equal(env.get('status.phase'), 'done');
      const files = await env.files();
      const manifestPath = findPath(files, '/manifest.json');
      const folder = manifestPath.slice(0, -'/manifest.json'.length);
      const manifest = JSON.parse(files.get(manifestPath));
      assert.equal(manifest.stats.events, 3, 'primary event history stays intact');
      assert.equal(manifest.stats.workerEvents, 3);
      assert.equal(manifest.stats.workerThinking, 1);
      assert.equal(manifest.stats.failed, 0, 'SDK metadata envelopes are not file download failures');
      assert.equal(manifest.files.filter(file => file.kind === 'attachment').length, 0);
      assert.equal(JSON.parse(files.get(`${folder}/worker-events.json`)).events.length, 3);
      assert.match(files.get(`${folder}/worker-thinking.md`), /unique supplemental worker thinking from page two/);
      assert.match(files.get(`${folder}/worker-transcript.md`), /worker completion from page two/);
      const source = [...files].find(([p]) => p.startsWith(`${folder}/worker/created-files/`) && p.endsWith('worker-proof.py'));
      assert.ok(source, 'worker-created files use their own relative namespace');
      assert.equal(source[1], 'print("supplemental worker code")\n');
      const combined = files.get(`${folder}/combined-export.md`);
      assert.match(combined, /unique supplemental worker thinking from page two/);
      assert.match(combined, /print\("supplemental worker code"\)/);
      assert.match(combined, /cloud final response from page two/);
      const workerReads = env.requests.filter(r => r.url.includes('/teleport-events?'));
      assert.equal(workerReads.length, 2);
      assert.ok(workerReads[1].url.endsWith('&cursor=worker%20cursor%20%2F%2B%3D%3F'));
      assert.deepEqual(env.unknown, []);
    } finally { env.dom.window.close(); }
  });

  it('marks a full backup as failed when the Code session list cannot be fetched', async () => {
    const env = await archivePage({ codeListFailure: true });
    try {
      await env.get('run')({ force: true, includeProjects: false });
      const status = env.get('status');
      assert.equal(status.phase, 'error');
      assert.ok(status.errors.some(error => error.fatal && /Claude Code session list failed; backup is incomplete/.test(error.error)));
      const files = await env.files();
      assert.equal(JSON.parse(files.get('Claude Backup/_status.json')).phase, 'error');
      assert.ok(!files.has('Claude Backup/combined-export.md'));
      assert.deepEqual(env.unknown, []);
    } finally { env.dom.window.close(); }
  });

  it('loads both kinds into the picker and preserves mixed-case Code IDs when selected', async () => {
    const env = await archivePage();
    try {
      await env.get('loadPicker')();
      const boxes = [...env.window.document.querySelectorAll('#chat-list input[type=checkbox]')];
      assert.equal(boxes.length, 2);
      const code = boxes.find(box => box.dataset.id === CODE);
      assert.ok(code);
      code.checked = true;
      code.dispatchEvent(new env.window.Event('change', { bubbles: true }));
      assert.equal(env.window.document.getElementById('uuids').value, `https://claude.ai/code/${CODE}`);
      assert.deepEqual(Array.from(env.get('pickedIds')()), [CODE]);
      env.get('renderPicker')();
      assert.equal(env.window.document.querySelector(`#chat-list input[data-id="${CODE}"]`).checked, true);
      assert.deepEqual(env.unknown, []);
    } finally { env.dom.window.close(); }
  });
});
