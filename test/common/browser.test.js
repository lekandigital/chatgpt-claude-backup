const { test } = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const fs = require('node:fs/promises');
const path = require('node:path');
const { chromium } = require('playwright');

function pdfBytes(message) {
  const stream = `BT /F1 12 Tf 72 720 Td (${message}) Tj ET`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
  ];
  let text = '%PDF-1.4\n';
  const offsets = [0];
  objects.forEach((object, i) => { offsets.push(Buffer.byteLength(text)); text += `${i + 1} 0 obj\n${object}\nendobj\n`; });
  const xref = Buffer.byteLength(text);
  text += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets.slice(1)) text += `${String(offset).padStart(10, '0')} 00000 n \n`;
  text += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(text);
}

test('real MV3 extension: bundled PDF worker, DOCX and IndexedDB resume keep complete text', { timeout: 45000 }, async () => {
  const root = path.resolve(__dirname, '../..');
  const fixture = await fs.mkdtemp(path.join(os.tmpdir(), 'ccb-combined-extension-'));
  const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'ccb-combined-profile-'));
  let context;
  try {
    await fs.cp(path.join(root, 'common'), path.join(fixture, 'common'), { recursive: true });
    await fs.copyFile(path.join(root, 'claude/jszip.min.js'), path.join(fixture, 'jszip.min.js'));
    await fs.writeFile(path.join(fixture, 'manifest.json'), JSON.stringify({
      manifest_version: 3, name: 'Combined export fixture', version: '1.0.0',
      background: { service_worker: 'background.js' },
      content_security_policy: { extension_pages: "script-src 'self'; object-src 'none'; base-uri 'none'" },
    }));
    await fs.writeFile(path.join(fixture, 'background.js'), 'chrome.runtime.onInstalled.addListener(() => {});');
    await fs.writeFile(path.join(fixture, 'fixture.html'), '<!doctype html><title>Combined export fixture</title><script src="jszip.min.js"></script><script src="common/combined-export.js"></script>');
    context = await chromium.launchPersistentContext(profile, {
      channel: 'chromium', headless: true,
      args: [`--disable-extensions-except=${fixture}`, `--load-extension=${fixture}`],
      ...(process.env.CAD_CHROMIUM_EXECUTABLE ? { executablePath: process.env.CAD_CHROMIUM_EXECUTABLE } : {}),
    });
    const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
    const id = await worker.evaluate(() => chrome.runtime.id);
    const page = await context.newPage();
    await page.goto(`chrome-extension://${id}/fixture.html`);
    const first = await page.evaluate(async pdf => {
      const c = CcbCombinedExport.createCollector({ key: 'browser-proof' });
      await c.add('chat/raw.json', new Blob(['{"all":"raw data"}']));
      await c.add('chat/uploads/paper.pdf', new Blob([new Uint8Array(pdf)], { type: 'application/pdf' }));
      const zip = new JSZip();
      zip.file('word/document.xml', '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Browser DOCX proof</w:t></w:r></w:p></w:body></w:document>');
      await c.add('chat/uploads/report.docx', new Blob([await zip.generateAsync({ type: 'uint8array' })]));
      const workbook = new JSZip();
      workbook.file('xl/workbook.xml', '<workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Browser sheet" r:id="r1"/></sheets></workbook>');
      workbook.file('xl/_rels/workbook.xml.rels', '<Relationships><Relationship Id="r1" Target="worksheets/sheet1.xml"/></Relationships>');
      workbook.file('xl/worksheets/sheet1.xml', '<worksheet><sheetData><row><c r="A1" t="inlineStr"><is><t>Browser XLSX proof</t></is></c></row></sheetData></worksheet>');
      await c.add('chat/uploads/workbook.xlsx', new Blob([await workbook.generateAsync({ type: 'uint8array' })]));
      const presentation = new JSZip();
      presentation.file('ppt/presentation.xml', '<presentation/>');
      presentation.file('ppt/slides/slide1.xml', '<slide><p><r><t>Browser PPTX proof</t></r></p></slide>');
      presentation.file('ppt/notesSlides/notesSlide1.xml', '<notes><p><r><t>Browser speaker note proof</t></r></p></notes>');
      await c.add('chat/uploads/deck.pptx', new Blob([await presentation.generateAsync({ type: 'uint8array' })]));
      const document = new JSZip();
      document.file('content.xml', '<document><p>Browser ODT proof</p></document>');
      await c.add('chat/uploads/document.odt', new Blob([await document.generateAsync({ type: 'uint8array' })]));
      return { persistent: c.persistent, summary: await c.summary(), text: await (await c.build({ basePath: 'chat' })).text() };
    }, [...pdfBytes('Browser PDF extraction proof')]);
    assert.equal(first.persistent, true);
    assert.deepEqual(first.summary.errors, []);
    assert.ok(first.text.includes('Browser PDF extraction proof'), first.text);
    assert.ok(first.text.includes('Browser DOCX proof'));
    assert.ok(first.text.includes('{"all":"raw data"}'));
    for (const proof of ['Browser XLSX proof', 'Browser PPTX proof', 'Browser speaker note proof', 'Browser ODT proof']) assert.ok(first.text.includes(proof), proof);
    await page.reload();
    const resumed = await page.evaluate(async () => {
      const c = CcbCombinedExport.createCollector({ key: 'browser-proof' });
      return { has: await c.hasPrefix('chat'), text: await (await c.build()).text() };
    });
    assert.equal(resumed.has, true);
    assert.ok(resumed.text.includes('Browser PDF extraction proof'));
    assert.ok(resumed.text.includes('chat/uploads/report.docx'));
  } finally {
    if (context) await context.close();
    await fs.rm(fixture, { recursive: true, force: true });
    await fs.rm(profile, { recursive: true, force: true });
  }
});
