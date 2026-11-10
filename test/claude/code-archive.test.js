const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { JSDOM } = require('jsdom');

const ROOT = path.resolve(__dirname, '../..');
const SESSION = 'session_01ExampleMiXeDCaseTest';

function archiveEnv(pages) {
  const calls = [];
  const context = vm.createContext({
    codeOrgId: null,
    stopRequested: false,
    log() {},
    apiJson: async (url) => {
      calls.push(url);
      assert.ok(pages.length, `unexpected API request: ${url}`);
      const next = pages.shift();
      return typeof next === 'function' ? next(context) : next;
    },
  });
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'claude/code-archive.js'), 'utf8'), context);
  return { context, calls, get: (name) => vm.runInContext(name, context) };
}

function plain(value) { return JSON.parse(JSON.stringify(value)); }

describe('Claude Code event history pagination', () => {
  it('fetches every page in ascending order and sends opaque cursors unchanged', async () => {
    const env = archiveEnv([
      { data: [{ sequence_num: '1' }], next_cursor: 'cursor /+=?' },
      { data: [{ sequence_num: '2' }, { sequence_num: '3' }], next_cursor: null },
    ]);
    const events = await env.get('fetchCodeEvents')('org-one', SESSION);
    assert.deepEqual(plain(events), [{ sequence_num: '1' }, { sequence_num: '2' }, { sequence_num: '3' }]);
    assert.equal(env.calls.length, 2);
    assert.match(env.calls[0], /limit=500&sort_order=asc$/);
    assert.ok(env.calls[1].endsWith('&cursor=cursor%20%2F%2B%3D%3F'));
    assert.equal(env.context.codeOrgId, 'org-one');
  });

  it('fetches the supplemental worker stream with opaque cursors independently', async () => {
    const env = archiveEnv([
      { data: [{ type: 'attachment', uuid: 'sdk-meta' }], next_cursor: 'worker /+=?' },
      { data: [{ type: 'assistant', uuid: 'sdk-reply' }], next_cursor: null },
    ]);
    const events = await env.get('fetchCodeEvents')('org-one', SESSION, 'teleport-events');
    assert.equal(events.length, 2);
    assert.ok(env.calls.every(url => url.includes('/teleport-events?limit=500&sort_order=asc')));
    assert.ok(env.calls[1].endsWith('&cursor=worker%20%2F%2B%3D%3F'));
  });

  it('accepts a numeric zero cursor and stops on an empty cursor', async () => {
    const env = archiveEnv([{ data: [], next_cursor: 0 }, { data: [{ sequence_num: '1' }], next_cursor: '' }]);
    const events = await env.get('fetchCodeEvents')('org-one', SESSION);
    assert.equal(events.length, 1);
    assert.ok(env.calls[1].endsWith('&cursor=0'));
  });

  it('rejects a repeated cursor instead of saving an incomplete successful history', async () => {
    const env = archiveEnv([{ data: [], next_cursor: 'same' }, { data: [], next_cursor: 'same' }]);
    await assert.rejects(env.get('fetchCodeEvents')('org-one', SESSION), /repeated its pagination cursor/);
    assert.equal(env.calls.length, 2);
  });

  it('rejects an unexpected page shape, including after a valid first page', async () => {
    for (const pages of [[{ events: [] }], [{ data: [], next_cursor: 'next' }, { data: {} }]]) {
      const env = archiveEnv(pages);
      await assert.rejects(env.get('fetchCodeEvents')('org-one', SESSION), /unexpected shape/);
    }
  });

  it('honors Stop before any request and between history pages', async () => {
    const before = archiveEnv([]);
    before.context.stopRequested = true;
    await assert.rejects(before.get('fetchCodeEvents')('org-one', SESSION), /Stopped before the complete/);
    assert.equal(before.calls.length, 0);
    const between = archiveEnv([(ctx) => {
      ctx.stopRequested = true;
      return { data: [{ sequence_num: '1' }], next_cursor: 'next' };
    }]);
    await assert.rejects(between.get('fetchCodeEvents')('org-one', SESSION), /Stopped before the complete/);
    assert.equal(between.calls.length, 1);
  });
});

describe('Claude Code session listing', () => {
  it('paginates, deduplicates session IDs and normalizes list entries', async () => {
    const env = archiveEnv([
      { data: [{ id: SESSION, title: 'Old title', created_at: '2026-11-01' }], next_cursor: 'page two' },
      { data: [{ id: SESSION, title: 'New title', last_event_at: '2026-11-10' }, { id: 'cse_other', title: 'Other' }, { title: 'No ID' }], next_cursor: null },
    ]);
    const sessions = plain(await env.get('listCodeSessions')('org-two'));
    assert.equal(sessions.length, 2);
    assert.equal(sessions[0].name, 'New title');
    assert.equal(sessions[0].uuid, SESSION);
    assert.equal(sessions[0].updated_at, '2026-11-10');
    assert.equal(sessions[0]._code, true);
    assert.ok(env.calls[1].endsWith('&cursor=page%20two'));
    assert.equal(env.context.codeOrgId, 'org-two');
  });

  it('rejects malformed lists and repeated cursors', async () => {
    const malformed = archiveEnv([{ data: {} }]);
    await assert.rejects(malformed.get('listCodeSessions')('org'), /unexpected shape/);
    const repeated = archiveEnv([{ data: [], next_cursor: 'same' }, { data: [], next_cursor: 'same' }]);
    await assert.rejects(repeated.get('listCodeSessions')('org'), /repeated its pagination cursor/);
    assert.equal(repeated.calls.length, 2);
  });

  it('passes a numeric zero list cursor and honors Stop between list pages', async () => {
    const zero = archiveEnv([{ data: [], next_cursor: 0 }, { data: [], next_cursor: null }]);
    await zero.get('listCodeSessions')('org');
    assert.ok(zero.calls[1].endsWith('&cursor=0'));
    const stopped = archiveEnv([(ctx) => {
      ctx.stopRequested = true;
      return { data: [], next_cursor: 'next' };
    }]);
    await assert.rejects(stopped.get('listCodeSessions')('org'), /Stopped before the Claude Code session list/);
    assert.equal(stopped.calls.length, 1);
  });

  it('normalizes detail responses wrapped in response_shape', () => {
    const env = archiveEnv([]);
    const result = plain(env.get('codeSummary')({ response_shape: { id: SESSION, title: 'Session', updated_at: '2026-11-10' } }));
    assert.equal(result.uuid, SESSION);
    assert.equal(result.name, 'Session');
    assert.equal(result.updated_at, '2026-11-10');
  });
});

async function popupEnv(url) {
  const html = fs.readFileSync(path.join(ROOT, 'popup/popup.html'), 'utf8');
  const dom = new JSDOM(html, { url: 'https://extension.example/popup/popup.html', runScripts: 'outside-only' });
  const created = [];
  dom.window.chrome = {
    runtime: { getManifest: () => ({ version: '3.1.0' }), getURL: (p) => `chrome-extension://test/${p}` },
    tabs: {
      query: async () => [{ id: 7, url, title: 'Test title' }],
      create: async (args) => { created.push(args); return { id: 8 }; },
    },
    storage: { local: { get: async () => ({}), set: async () => {} }, onChanged: { addListener() {} } },
  };
  dom.window.eval(fs.readFileSync(path.join(ROOT, 'popup/popup.js'), 'utf8'));
  await new Promise(setImmediate);
  return { dom, created };
}

describe('popup session routing', () => {
  for (const [label, source, archivePath, idName, id] of [
    ['Claude Code', `https://claude.ai/code/${SESSION}`, 'claude/archive.html', 'uuids', SESSION],
    ['Claude chat', 'https://claude.ai/chat/11111111-1111-4111-8111-111111111111', 'claude/archive.html', 'uuids', '11111111-1111-4111-8111-111111111111'],
    ['ChatGPT chat', 'https://chatgpt.com/c/22222222-2222-4222-8222-222222222222', 'chatgpt/archive/archive.html', 'ids', '22222222-2222-4222-8222-222222222222'],
  ]) {
    it(`${label} uses the existing single-backup workflow`, async () => {
      const { dom, created } = await popupEnv(source);
      try {
        const button = dom.window.document.getElementById('this-chat');
        assert.equal(button.disabled, false);
        assert.equal(button.textContent, 'Back up this chat');
        button.click();
        await new Promise(setImmediate);
        assert.equal(created.length, 1);
        const url = new URL(created[0].url);
        assert.equal(url.pathname, `/${archivePath}`);
        assert.equal(url.searchParams.get(idName), id);
        assert.equal(url.searchParams.get('auto'), '1');
        assert.equal(url.searchParams.get('force'), '1');
        assert.equal(created[0].active, false);
      } finally { dom.window.close(); }
    });
  }

  it('does not enable single export for Claude Code landing pages or unrelated hosts', async () => {
    for (const source of ['https://claude.ai/code', 'https://example.com/code/' + SESSION]) {
      const { dom, created } = await popupEnv(source);
      try {
        assert.equal(dom.window.document.getElementById('this-chat').disabled, true);
        assert.equal(created.length, 0);
      } finally { dom.window.close(); }
    }
  });
});
