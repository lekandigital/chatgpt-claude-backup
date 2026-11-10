# Combined backup files

Load `claude/jszip.min.js` and `common/combined-export.js` in the extension's archive page.
PDF.js, its worker, fonts and character maps are bundled locally in `common/lib/`.

```javascript
const combined = CcbCombinedExport.createCollector({ key: `claude:${rootDir}` });

// After a file was successfully saved:
await combined.add(relativePath, originalBlob);

// When Chrome downloaded a file directly and the archive page lacks its bytes:
await combined.reference(relativePath, 'Saved directly by Chrome; text extraction could not read these bytes.');

// A rewritten chat should discard its older extracted sections first.
await combined.resetPrefix(chatFolder);

// At the end of the run, after late account-file and project passes:
const chatDocument = await combined.build({ title: chatTitle, basePath: chatFolder });
const fullDocument = await combined.build({ title: 'Complete backup' });
```

`createCollector` returns an object synchronously; its operations are asynchronous.
`build` returns a Markdown `Blob`. Include the original paths in `add` and pass
`basePath` only when building a per-chat file, so headings become relative to that chat.
Do not feed the generated combined file or live `_status.json` back into the collector.
Attachments genuinely named `combined-export.md` are valid and are not excluded.

Sections persist in IndexedDB by collector key and path. Use a stable key for a named
full backup so resumed chats remain in its combined document. A previously completed
chat without stored sections needs fetching again; `hasPrefix(chatFolder)` detects it.
Use a fresh key for a new direct-to-Downloads run, and `clear()` after its combined
files are saved. Only extracted sections are retained; original attachment blobs are
released after extraction. `summary(basePath)` reports included/referenced counts and
extraction failures, which are also written in the document next to the file path.

The extractor preserves text and code without truncation, extracts DOCX text including
notes and headers, extracts PDF page text, and extracts XLSX stored cells/formulas, PPTX slides/notes and ODT text. Images and unsupported binaries retain
path references. Scanned or encrypted PDFs and broken DOCX files are identified in the
combined document. Original downloaded files remain authoritative for formatting,
embedded objects and binary contents.

Tests:

```bash
node --test test/common/combined-export.test.js
CAD_CHROMIUM_EXECUTABLE=/path/to/chromium node --test test/common/browser.test.js
```

The browser test loads an actual throwaway MV3 extension under the production CSP,
uses the bundled PDF worker, and verifies IndexedDB persistence after a page reload.
