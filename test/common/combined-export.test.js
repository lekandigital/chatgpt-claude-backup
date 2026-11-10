const { test } = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');
const JSZip = require('../../claude/jszip.min.js');
const { createCollector } = require('../../common/combined-export.js');
const DOMParser = new JSDOM('').window.DOMParser;
const key = () => `test-${Date.now()}-${Math.random()}`;

test('combines every text/code/raw JSON character and fences embedded Markdown safely', async () => {
  const c = createCollector({ key: key() });
  const code = '```python\nprint("all text is kept")\n```\n' + 'x'.repeat(12000);
  await c.add('chat/conversation.json', new Blob(['{"thinking":"full thought"}'], { type: 'application/json' }));
  await c.add('chat/src/code.py', new Blob([code]));
  const text = await (await c.build({ title: 'Chat', basePath: 'chat' })).text();
  assert.ok(text.includes(code));
  assert.ok(text.includes('{"thinking":"full thought"}'));
  assert.ok(text.includes('## src/code.py'));
  assert.ok(text.includes('````\n```python'));
  assert.ok(!text.includes('## chat/src'));
  assert.deepEqual(await c.summary('chat'), { files: 2, included: 2, referenced: 0, errors: [] });
});

test('records images, binaries and direct-download references with relative paths', async () => {
  const c = createCollector({ key: key() });
  await c.add('chat/images/picture.png', new Blob([new Uint8Array([137, 80, 0])]));
  await c.add('chat/files/file.bin', new Blob([new Uint8Array([0, 1, 2])]));
  await c.reference('chat/outputs/large.pdf', 'Saved directly by Chrome; not available for text extraction.', { bytes: 99999999 });
  const text = await (await c.build({ basePath: 'chat' })).text();
  assert.ok(text.includes('## images/picture.png'));
  assert.ok(text.includes('Image. Original file'));
  assert.ok(text.includes('## files/file.bin'));
  assert.ok(text.includes('## outputs/large.pdf'));
  assert.equal((await c.summary()).referenced, 3);
});

test('DOCX includes body, table cells, header, footnote and embedded image references', async () => {
  const zip = new JSZip();
  const doc = body => `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}</w:body></w:document>`;
  zip.file('word/document.xml', doc('<w:p><w:r><w:t>Body proof</w:t><w:tab/><w:t>after tab</w:t></w:r></w:p><w:tbl><w:tr><w:tc><w:p><w:r><w:t>Table proof</w:t></w:r></w:p></w:tc></w:tr></w:tbl>'));
  zip.file('word/header1.xml', doc('<w:p><w:r><w:t>Header proof</w:t></w:r></w:p>'));
  zip.file('word/footnotes.xml', doc('<w:p><w:r><w:t>Footnote proof</w:t></w:r></w:p>'));
  zip.file('word/media/image1.png', new Uint8Array([1, 2, 3]));
  const c = createCollector({ key: key(), JSZip, DOMParser });
  await c.add('chat/uploads/report.docx', new Blob([await zip.generateAsync({ type: 'uint8array' })]));
  const text = await (await c.build({ basePath: 'chat' })).text();
  for (const expected of ['Body proof\tafter tab', 'Table proof', 'Header proof', 'Footnote proof', 'word/media/image1.png']) assert.ok(text.includes(expected), expected);
});

test('bad DOCX and encrypted/unreadable PDFs are visible extraction failures', async () => {
  const c = createCollector({ key: key(), JSZip, DOMParser, pdfjs: { getDocument() { return { promise: Promise.reject(new Error('Password required')), destroy: async () => {} }; } } });
  await c.add('chat/bad.docx', new Blob(['broken ZIP']));
  await c.add('chat/protected.pdf', new Blob(['%PDF']));
  const text = await (await c.build({ basePath: 'chat' })).text();
  assert.ok(text.includes('Text extraction failed:'));
  assert.ok(text.includes('Password required'));
  assert.equal((await c.summary()).errors.length, 2);
});

test('persistent collector key resumes, filters by folder, replaces versions and preserves an attachment named combined-export.md', async () => {
  const archiveKey = key();
  const first = createCollector({ key: archiveKey });
  await first.add('one/file.md', new Blob(['old']));
  await first.add('two/file.md', new Blob(['second chat']));
  const next = createCollector({ key: archiveKey });
  assert.ok(await next.hasPrefix('one'));
  assert.equal(await next.hasPrefix('on'), false);
  await next.resetPrefix('one');
  await next.add('one/file.md', new Blob(['new']));
  await next.add('one/combined-export.md', new Blob(['attachment with reserved-looking name']));
  const text = await (await next.build()).text();
  assert.ok(text.includes('new'));
  assert.ok(text.includes('second chat'));
  assert.ok(!text.includes('\nold\n'));
  assert.ok(text.includes('attachment with reserved-looking name'));
  await next.clear();
  assert.equal(await next.hasPrefix(), false);
});

test('preserves UTF-16 text with a BOM and records unsupported encodings explicitly', async () => {
  const c = createCollector({ key: key() });
  await c.add('chat/unicode.txt', new Blob([Buffer.concat([Buffer.from([255, 254]), Buffer.from('Hello 世界', 'utf16le')])]));
  await c.add('chat/unsupported.txt', new Blob([new Uint8Array([0xff, 0x80, 0x70])]));
  const text = await (await c.build()).text();
  assert.ok(text.includes('Hello 世界'));
  assert.ok(text.includes('unsupported text encoding'));
});

test('XLSX resolves shared strings, inline values, formula caches, booleans and embedded media', async () => {
  const zip = new JSZip();
  zip.file('xl/workbook.xml', '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Budget" sheetId="1" r:id="rId1"/></sheets><definedNames><definedName name="Total">Budget!$A$1</definedName></definedNames></workbook>');
  zip.file('xl/_rels/workbook.xml.rels', '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>');
  zip.file('xl/sharedStrings.xml', '<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><si><r><t>Shared </t></r><r><t>label</t></r></si></sst>');
  zip.file('xl/worksheets/sheet1.xml', '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1"><v>12.5</v></c><c r="C1"><f>B1*2</f><v>25</v></c><c r="D1" t="inlineStr"><is><t>Inline proof</t></is></c><c r="E1" t="b"><v>1</v></c></row></sheetData></worksheet>');
  zip.file('xl/comments1.xml', '<comments><commentList><comment ref="A1"><text><t>Cell comment</t></text></comment></commentList></comments>');
  zip.file('xl/media/image1.png', new Uint8Array([1, 2, 3]));
  const c = createCollector({ key: key(), JSZip, DOMParser });
  await c.add('chat/budget.xlsx', new Blob([await zip.generateAsync({ type: 'uint8array' })]));
  const text = await (await c.build()).text();
  for (const value of ['Sheet: Budget', 'A1: Shared label', 'B1: 12.5', 'C1: =B1*2 [cached value: 25]', 'D1: Inline proof', 'E1: TRUE', 'Cell comment', 'xl/media/image1.png', 'Total: Budget!$A$1']) assert.ok(text.includes(value), value);
  assert.deepEqual((await c.summary()).errors, []);
});

test('PPTX combines slide text, speaker notes, comments and embedded image paths', async () => {
  const zip = new JSZip();
  zip.file('ppt/presentation.xml', '<p:presentation xmlns:p="urn:p"/>');
  const slide = text => `<p:sld xmlns:p="urn:p" xmlns:a="urn:a"><p:cSld><a:p><a:r><a:t>${text}</a:t></a:r></a:p></p:cSld></p:sld>`;
  zip.file('ppt/slides/slide1.xml', slide('Slide proof'));
  zip.file('ppt/notesSlides/notesSlide1.xml', slide('Speaker notes proof'));
  zip.file('ppt/comments/comment1.xml', '<p:cmLst xmlns:p="urn:p"><p:cm><p:text>Presentation comment proof</p:text></p:cm></p:cmLst>');
  zip.file('ppt/media/image1.png', new Uint8Array([1, 2, 3]));
  const c = createCollector({ key: key(), JSZip, DOMParser });
  await c.add('chat/deck.pptx', new Blob([await zip.generateAsync({ type: 'uint8array' })]));
  const text = await (await c.build()).text();
  for (const value of ['Slide proof', 'Speaker notes proof', 'Presentation comment proof', 'ppt/media/image1.png']) assert.ok(text.includes(value), value);
  assert.deepEqual((await c.summary()).errors, []);
});

test('ODT extracts headings, text, explicit spaces, tabs, header text and image archive paths', async () => {
  const zip = new JSZip();
  zip.file('content.xml', '<office:document-content xmlns:office="urn:office" xmlns:text="urn:text"><office:body><office:text><text:h>ODT heading</text:h><text:p>Before<text:s text:c="3"/>after<text:tab/>tab</text:p></office:text></office:body></office:document-content>');
  zip.file('styles.xml', '<office:document-styles xmlns:office="urn:office" xmlns:text="urn:text"><text:p>ODT header proof</text:p></office:document-styles>');
  zip.file('Pictures/image1.png', new Uint8Array([1, 2, 3]));
  const c = createCollector({ key: key(), JSZip, DOMParser });
  await c.add('chat/report.odt', new Blob([await zip.generateAsync({ type: 'uint8array' })]));
  const text = await (await c.build()).text();
  for (const value of ['ODT heading', 'Before   after\ttab', 'ODT header proof', 'Pictures/image1.png']) assert.ok(text.includes(value), value);
  assert.deepEqual((await c.summary()).errors, []);
});
