/* ChatGPT + Claude Backup: complete readable contents of the files saved by a run.
 * No network requests: PDF code, workers and font maps are bundled with the extension.
 * Each extracted section is persisted separately, so resuming a large archive does not
 * require keeping all attachment bytes in memory or re-reading the Downloads folder.
 */
(function (root, factory) {
  const api = factory(root);
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.CcbCombinedExport = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function (root) {
  'use strict';
  const DATABASE = 'ccb-combined-export-v1';
  const IMAGE = /\.(?:png|jpe?g|gif|webp|avif|bmp|tiff?|ico|heic|heif|svg)$/i;
  const ARCHIVE = /\.(?:zip|gz|bz2|xz|7z|rar|tar|tgz|doc|xls|ppt|xlsx|pptx|odt|ods|odp)$/i;
  const MEMORY = new Map();
  let databasePromise;
  let pdfPromise;

  function cleanPath(value) {
    const path = String(value || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    if (!path || path.split('/').some(part => part === '..' || part === '.')) throw new Error('Combined export requires a relative file path');
    return path;
  }
  function under(path, base) { return !base || path === base || path.startsWith(base + '/'); }
  function inline(value) { return String(value).replace(/[\r\n]/g, ' ').replace(/`/g, '\\`'); }
  function fenced(text) {
    const body = String(text);
    let longest = 2;
    for (const match of body.matchAll(/`+/g)) longest = Math.max(longest, match[0].length);
    const ticks = '`'.repeat(longest + 1);
    return new Blob([ticks, '\n', body, body.endsWith('\n') ? '' : '\n', ticks, '\n'], { type: 'text/markdown;charset=utf-8' });
  }
  function requestValue(request) {
    return new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error || new Error('Combined export storage request failed'));
    });
  }
  function transactionDone(tx) {
    return new Promise((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = tx.onabort = () => reject(tx.error || new Error('Combined export storage transaction failed'));
    });
  }
  function database() {
    if (!databasePromise) databasePromise = new Promise((resolve, reject) => {
      const request = root.indexedDB.open(DATABASE, 1);
      request.onupgradeneeded = () => {
        for (const name of ['sections', 'units']) {
          const store = request.result.createObjectStore(name, { keyPath: ['key', 'path'] });
          store.createIndex('key', 'key');
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => { databasePromise = null; reject(request.error || new Error('Could not open combined export storage')); };
      request.onblocked = () => { databasePromise = null; reject(new Error('Combined export storage upgrade is blocked by another backup tab')); };
    });
    return databasePromise;
  }
  async function records(key, storeName = 'sections') {
    if (!root.indexedDB) return [...(MEMORY.get(storeName + ':' + key)?.values() || [])];
    const db = await database();
    const tx = db.transaction(storeName, 'readonly');
    return requestValue(tx.objectStore(storeName).index('key').getAll(key));
  }
  async function put(record, storeName = 'sections') {
    if (!root.indexedDB) {
      const key = storeName + ':' + record.key;
      if (!MEMORY.has(key)) MEMORY.set(key, new Map());
      MEMORY.get(key).set(record.path, record);
      return;
    }
    const db = await database();
    const tx = db.transaction(storeName, 'readwrite');
    const done = transactionDone(tx);
    tx.objectStore(storeName).put(record);
    await done;
  }
  async function remove(key, paths, storeName = 'sections') {
    if (!root.indexedDB) {
      const store = MEMORY.get(storeName + ':' + key);
      for (const path of paths) store?.delete(path);
      return;
    }
    const db = await database();
    const tx = db.transaction(storeName, 'readwrite');
    const done = transactionDone(tx);
    for (const path of paths) tx.objectStore(storeName).delete([key, path]);
    await done;
  }

  function moduleURL(path) { return root.chrome?.runtime?.getURL ? root.chrome.runtime.getURL('common/lib/' + path) : './lib/' + path; }
  async function pdfLibrary(options) {
    if (options.pdfjs) return options.pdfjs;
    if (!pdfPromise) pdfPromise = import(moduleURL('pdf.mjs')).then(lib => {
      if (root.chrome?.runtime?.getURL) lib.GlobalWorkerOptions.workerSrc = moduleURL('pdf.worker.mjs');
      return lib;
    }).catch(error => { pdfPromise = null; throw error; });
    return pdfPromise;
  }
  async function pdfText(blob, options) {
    const lib = await pdfLibrary(options);
    const task = lib.getDocument({
      data: new Uint8Array(await blob.arrayBuffer()),
      isEvalSupported: false, useWasm: false, useSystemFonts: false, disableFontFace: true,
      ...(root.chrome?.runtime?.getURL ? { cMapUrl: moduleURL('cmaps/'), cMapPacked: true, standardFontDataUrl: moduleURL('standard_fonts/') } : {}),
    });
    let pdf;
    try {
      pdf = await task.promise;
      const parts = [];
      for (let number = 1; number <= pdf.numPages; number++) {
        const page = await pdf.getPage(number);
        const content = await page.getTextContent({ includeMarkedContent: false, disableNormalization: false });
        let line = '';
        const lines = [];
        for (const item of content.items) {
          if (typeof item.str !== 'string') continue;
          line += item.str;
          if (item.hasEOL) { lines.push(line); line = ''; }
          else if (item.str && !/\s$/.test(item.str)) line += ' ';
        }
        if (line) lines.push(line.trimEnd());
        parts.push(`### PDF page ${number}\n\n${lines.join('\n')}`);
        page.cleanup();
      }
      const text = parts.join('\n\n');
      const hasText = parts.some(p => p.replace(/^### PDF page \d+\s*/, '').trim());
      return { text, note: hasText ? 'Extracted PDF text. Page layout and embedded images remain in the original file.' : 'No extractable PDF text. The original may be scanned; OCR is not available in this export.', status: hasText ? 'included' : 'referenced' };
    } finally {
      if (pdf) await pdf.destroy(); else await task.destroy();
    }
  }
  async function docxText(blob, options) {
    const JSZip = options.JSZip || root.JSZip;
    const Parser = options.DOMParser || root.DOMParser;
    if (!JSZip || !Parser) throw new Error('DOCX text extractor is unavailable (JSZip or DOMParser not loaded)');
    const zip = await JSZip.loadAsync(await blob.arrayBuffer());
    if (!zip.file('word/document.xml')) throw new Error('DOCX is missing word/document.xml');
    const names = Object.keys(zip.files).filter(n => /^word\/.+\.xml$/i.test(n) && !zip.files[n].dir && !/^word\/(?:styles|settings|fontTable|numbering|webSettings|theme\/)/.test(n));
    names.sort((a, b) => a === 'word/document.xml' ? -1 : b === 'word/document.xml' ? 1 : a.localeCompare(b));
    const parts = [];
    for (const name of names) {
      const doc = new Parser().parseFromString(await zip.file(name).async('string'), 'application/xml');
      if (doc.getElementsByTagName('parsererror').length) throw new Error('Invalid DOCX XML: ' + name);
      const paragraphs = Array.from(doc.getElementsByTagNameNS('*', 'p'));
      const lines = paragraphs.map(p => Array.from(p.getElementsByTagName('*')).map(node => {
        if (node.localName === 't' || node.localName === 'delText') return node.textContent || '';
        if (node.localName === 'tab') return '\t';
        if (node.localName === 'br' || node.localName === 'cr') return '\n';
        return '';
      }).join('')).filter(line => line.length);
      if (lines.length) parts.push(`### DOCX part: ${name}\n\n${lines.join('\n')}`);
    }
    const embedded = Object.keys(zip.files).filter(n => /^word\/(?:media|embeddings)\//.test(n) && !zip.files[n].dir);
    if (embedded.length) parts.push('### Embedded files inside the original DOCX\n\n' + embedded.map(n => '- `' + inline(n) + '`').join('\n'));
    return { text: parts.join('\n\n'), note: 'Extracted DOCX text, including headers, footers, notes and comments when present. Formatting and embedded objects remain in the original file.', status: 'included' };
  }
  async function officeArchive(blob, options, format) {
    const JSZip = options.JSZip || root.JSZip;
    const Parser = options.DOMParser || root.DOMParser;
    if (!JSZip || !Parser) throw new Error(format + ' text extractor is unavailable (JSZip or DOMParser not loaded)');
    const zip = await JSZip.loadAsync(await blob.arrayBuffer());
    const xml = async name => {
      const file = zip.file(name);
      if (!file) throw new Error(format + ' is missing ' + name);
      const doc = new Parser().parseFromString(await file.async('string'), 'application/xml');
      if (doc.getElementsByTagName('parsererror').length) throw new Error('Invalid ' + format + ' XML: ' + name);
      return doc;
    };
    const elements = (node, name) => Array.from(node.getElementsByTagNameNS('*', name));
    const textRuns = node => elements(node, 't').map(t => t.textContent || '').join('');
    const parts = [];
    let mediaPattern;
    if (format === 'XLSX') {
      const workbook = await xml('xl/workbook.xml');
      const relations = zip.file('xl/_rels/workbook.xml.rels') ? await xml('xl/_rels/workbook.xml.rels') : null;
      const targets = new Map((relations ? elements(relations, 'Relationship') : []).map(r => [r.getAttribute('Id'), r.getAttribute('Target')]));
      const shared = zip.file('xl/sharedStrings.xml') ? elements(await xml('xl/sharedStrings.xml'), 'si').map(textRuns) : [];
      for (const sheet of elements(workbook, 'sheet')) {
        const id = sheet.getAttributeNS('http://schemas.openxmlformats.org/officeDocument/2006/relationships', 'id') || sheet.getAttribute('r:id');
        const target = targets.get(id);
        if (!target) throw new Error('XLSX sheet relationship is missing: ' + (sheet.getAttribute('name') || id));
        // Resolve package-relative relationship targets without trusting traversal above the ZIP root.
        const segments = (target.startsWith('/') ? target.slice(1) : 'xl/' + target).split('/');
        const normalized = [];
        for (const segment of segments) {
          if (segment === '..') { if (!normalized.length) throw new Error('XLSX sheet target escapes its archive'); normalized.pop(); }
          else if (segment && segment !== '.') normalized.push(segment);
        }
        const name = normalized.join('/');
        const doc = await xml(name);
        const lines = [];
        for (const cell of elements(doc, 'c')) {
          const type = cell.getAttribute('t');
          const raw = elements(cell, 'v')[0]?.textContent ?? '';
          const formula = elements(cell, 'f')[0]?.textContent;
          let value = type === 'inlineStr' ? textRuns(cell) : raw;
          if (type === 's') {
            const index = Number(raw);
            if (!Number.isInteger(index) || index < 0 || index >= shared.length) throw new Error('XLSX shared string index is invalid at ' + cell.getAttribute('r'));
            value = shared[index];
          } else if (type === 'b' && raw !== '') value = raw === '1' ? 'TRUE' : 'FALSE';
          if (value !== '' || formula != null) lines.push(`${cell.getAttribute('r') || '(cell)'}: ${formula != null ? '=' + formula + (value !== '' ? ' [cached value: ' + value + ']' : '') : value}`);
        }
        parts.push(`### Sheet: ${sheet.getAttribute('name') || name}\n\n${lines.join('\n') || '(No stored cell values)'}`);
        const hyperlinks = elements(doc, 'hyperlink').map(link => `${link.getAttribute('ref') || ''}: ${link.getAttribute('location') || link.getAttribute('r:id') || ''}`).filter(Boolean);
        if (hyperlinks.length) parts.push('Hyperlinks (internal targets or relationship IDs):\n' + hyperlinks.join('\n'));
      }
      const defined = elements(workbook, 'definedName').map(n => `${n.getAttribute('name')}: ${n.textContent || ''}`);
      if (defined.length) parts.push('### Defined names\n\n' + defined.join('\n'));
      const comments = Object.keys(zip.files).filter(n => /^xl\/(?:comments|threadedComments\/).+\.xml$/i.test(n) && !zip.files[n].dir);
      for (const name of comments.sort()) {
        const doc = await xml(name);
        const lines = elements(doc, 'comment').map(c => `${c.getAttribute('ref') || ''}: ${textRuns(c) || c.textContent || ''}`);
        if (lines.length) parts.push(`### Comments: ${name}\n\n${lines.join('\n')}`);
      }
      mediaPattern = /^xl\/(?:media|embeddings)\//;
    } else if (format === 'PPTX') {
      if (!zip.file('ppt/presentation.xml')) throw new Error('PPTX is missing ppt/presentation.xml');
      const names = Object.keys(zip.files).filter(n => /^ppt\/(?:slides\/slide\d+|notesSlides\/notesSlide\d+|comments\/comment\d+)\.xml$/i.test(n) && !zip.files[n].dir).sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
      for (const name of names) {
        const doc = await xml(name);
        const lines = elements(doc, 'p').map(p => Array.from(p.getElementsByTagName('*')).map(n => n.localName === 't' ? n.textContent || '' : n.localName === 'br' ? '\n' : '').join('')).filter(Boolean);
        // Presentation comments use <p:text> instead of DrawingML paragraphs.
        for (const comment of elements(doc, 'text')) if (comment.textContent) lines.push(comment.textContent);
        if (lines.length) parts.push(`### ${name.includes('/notesSlides/') ? 'Speaker notes' : name.includes('/comments/') ? 'Comments' : 'Slide'}: ${name}\n\n${lines.join('\n')}`);
      }
      mediaPattern = /^ppt\/(?:media|embeddings)\//;
    } else {
      const names = ['content.xml', ...(zip.file('styles.xml') ? ['styles.xml'] : [])];
      function odtText(node) {
        if (node.nodeType === 3) return node.nodeValue || '';
        if (node.nodeType !== 1) return '';
        if (node.localName === 'tab') return '\t';
        if (node.localName === 'line-break') return '\n';
        if (node.localName === 's') {
          const count = Number(node.getAttribute('text:c') || 1);
          return ' '.repeat(Number.isSafeInteger(count) && count > 0 && count <= 1000000 ? count : 1);
        }
        return Array.from(node.childNodes).map(odtText).join('');
      }
      for (const name of names) {
        const doc = await xml(name);
        const paragraphs = Array.from(doc.getElementsByTagName('*')).filter(node => node.localName === 'p' || node.localName === 'h');
        const lines = paragraphs.map(odtText).filter(Boolean);
        if (lines.length) parts.push(`### ODT part: ${name}\n\n${lines.join('\n')}`);
      }
      mediaPattern = /^(?:Pictures\/|Object(?:Replacements)?[ /])/;
    }
    const embedded = Object.keys(zip.files).filter(name => mediaPattern.test(name) && !zip.files[name].dir);
    if (embedded.length) parts.push(`### Embedded files inside the original ${format}\n\n` + embedded.sort().map(name => '- `' + inline(name) + '`').join('\n'));
    return { text: parts.join('\n\n'), note: `Extracted ${format} text and stored values. Formatting, calculated results not stored in the file, and embedded objects remain in the original.`, status: 'included' };
  }
  function decodeText(bytes) {
    if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le', { fatal: true }).decode(bytes);
    if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder('utf-16be', { fatal: true }).decode(bytes);
    if (bytes.includes(0)) return null;
    try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { return null; }
  }
  async function extract(path, blob, options) {
    if (IMAGE.test(path) || /^image\//i.test(blob.type || '')) return { note: 'Image. Original file is saved at this relative path.', status: 'referenced' };
    if (/\.docx$/i.test(path) || /wordprocessingml\.document/i.test(blob.type || '')) return docxText(blob, options);
    if (/\.xlsx$/i.test(path) || /spreadsheetml\.sheet/i.test(blob.type || '')) return officeArchive(blob, options, 'XLSX');
    if (/\.pptx$/i.test(path) || /presentationml\.presentation/i.test(blob.type || '')) return officeArchive(blob, options, 'PPTX');
    if (/\.odt$/i.test(path) || /opendocument\.text/i.test(blob.type || '')) return officeArchive(blob, options, 'ODT');
    if (/\.pdf$/i.test(path) || /^application\/pdf\b/i.test(blob.type || '')) return pdfText(blob, options);
    if (ARCHIVE.test(path)) return { note: 'Archive or binary document. Its original bytes are saved at this relative path; text extraction is not supported for this format.', status: 'referenced' };
    const text = decodeText(new Uint8Array(await blob.arrayBuffer()));
    return text === null ? { note: 'Binary or unsupported text encoding. Original file is saved at this relative path.', status: 'referenced' } : { text, note: 'Complete text content.', status: 'included' };
  }
  function createCollector(options = {}) {
    const key = String(options.key || 'transient-' + Date.now() + '-' + Math.random());
    let queue = Promise.resolve();
    const serial = work => {
      // Keep ordering deterministic, but a rejected operation must not poison all later writes.
      const result = queue.then(work);
      queue = result.catch(() => {});
      return result;
    };
    async function reference(path, note, metadata = {}) {
      path = cleanPath(path);
      await put({ key, path, note: String(note || 'Original file is saved at this relative path.'), status: metadata.status || 'referenced', bytes: metadata.bytes ?? null, content: null });
    }
    return {
      key,
      persistent: Boolean(root.indexedDB),
      add(path, blob) {
        return serial(async () => {
          path = cleanPath(path);
          let result;
          try {
            result = await extract(path, blob, options);
          } catch (error) {
            result = { note: `Text extraction failed: ${String(error?.message || error)}. Original file is saved at this relative path.`, status: 'error' };
          }
          await put({ key, path, bytes: blob.size, note: result.note, status: result.status, content: typeof result.text === 'string' ? fenced(result.text) : null });
          return { path, status: result.status, note: result.note };
        });
      },
      reference(path, note, metadata) { return serial(() => reference(path, note, metadata)); },
      async hasPrefix(basePath = '') {
        await queue;
        const base = basePath ? cleanPath(basePath) : '';
        return (await records(key)).some(record => under(record.path, base));
      },
      resetPrefix(basePath = '') {
        return serial(async () => {
          const base = basePath ? cleanPath(basePath) : '';
          const matches = (await records(key)).filter(record => under(record.path, base));
          await remove(key, matches.map(record => record.path));
        });
      },
      clear() { return this.resetPrefix(''); },
      async build({ title = 'Combined export', basePath = '' } = {}) {
        await queue;
        const base = basePath ? cleanPath(basePath) : '';
        const rows = (await records(key)).filter(record => under(record.path, base)).sort((a, b) => a.path.localeCompare(b.path, 'en'));
        const counts = { included: 0, referenced: 0, errors: 0 };
        const parts = [`# ${inline(title)}\n\nContents of the files saved by this backup. Each heading is a path relative to this folder. Original files retain their formatting and binary contents.\n\n`];
        for (const row of rows) {
          const relative = base ? row.path.slice(base.length + 1) || row.path.split('/').pop() : row.path;
          parts.push('\n---\n\n## ' + inline(relative) + '\n\n' + row.note + '\n\n');
          if (row.content) parts.push(row.content);
          if (row.status === 'error') counts.errors++; else if (row.status === 'included') counts.included++; else counts.referenced++;
        }
        parts.push(`\n---\n\nFiles: ${counts.included} included, ${counts.referenced} referenced, ${counts.errors} extraction errors.\n`);
        return new Blob(parts, { type: 'text/markdown;charset=utf-8' });
      },
      async summary(basePath = '') {
        await queue;
        const base = basePath ? cleanPath(basePath) : '';
        const rows = (await records(key)).filter(record => under(record.path, base));
        return { files: rows.length, included: rows.filter(r => r.status === 'included').length, referenced: rows.filter(r => r.status === 'referenced').length, errors: rows.filter(r => r.status === 'error').map(r => ({ path: r.path, error: r.note })) };
      },
    };
  }
  async function storeUnit(key, id, blob) { await put({ key: String(key), path: String(id), blob }, 'units'); }
  async function loadUnits(key) { return (await records(String(key), 'units')).sort((a, b) => a.path.localeCompare(b.path)).map(row => ({ id: row.path, blob: row.blob })); }
  return { createCollector, storeUnit, loadUnits };
});
