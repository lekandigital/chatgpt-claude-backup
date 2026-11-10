const { test } = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const fs = require("node:fs");
const { orderEvents, renderSession } = require("../../claude/lib/code-export.js");
const session = { id: "session_fixture", title: "Fixture session" };
const event = (sequence_num, content, extra = {}) => ({ sequence_num, event_id: `e${sequence_num}`, payload: { type: "assistant", message: { role: "assistant", content } }, ...extra });
const tool = (id, name, input) => ({ type: "tool_use", id, name, input });

test("orders huge sequence strings exactly, dedupes envelope IDs or sequences only", () => {
  const a = event("9007199254740993", [{ type: "text", text: "later" }]);
  const b = event("9007199254740992", [{ type: "text", text: "earlier" }]);
  const noId = { payload: { type: "system", subtype: "init" } };
  const ordered = orderEvents([a, b, { ...a, event_id: "different" }, { ...b, sequence_num: "88" }, noId, noId]);
  assert.deepEqual(ordered, [b, a, noId, noId]);
});

test("renders complete tool results, thinking, summaries and unfamiliar payloads without clipping", () => {
  const huge = "tool-output-".repeat(1600);
  const data = [
    event("1", [{ type: "thinking", thinking: "full thought" }, { type: "text", text: "answer" }]),
    event("2", [{ type: "tool_result", tool_use_id: "t", content: huge }], { payload: { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: huge }] } } }),
    event("3", [{ type: "thinking", summaries: [{ summary: "summary text" }] }, { type: "redacted_thinking", data: "opaque" }]),
    { sequence_num: "4", event_id: "strange", payload: { type: "new-event", new_field: { retain: "sentinel" } } },
  ];
  const out = renderSession(session, data);
  assert.ok(out.transcript.includes(huge));
  assert.ok(out.transcript.includes("full thought"));
  assert.ok(out.thinking.includes("[Thinking summary only]"));
  assert.ok(out.thinking.includes("summary text"));
  assert.ok(out.thinking.includes("redacted or omitted"));
  assert.ok(out.transcript.includes('"retain": "sentinel"'));
  assert.ok(out.combined.includes('"data": "opaque"'));
  assert.ok(out.combined.includes(huge));
  assert.equal(out.stats.thinking, 3);
});

test("replays Write, Edit and str_replace and records missing or ambiguous edits", () => {
  const data = [event("1", [
    tool("a", "Write", { file_path: "/src/main.js", content: "let x = 1;\n" }),
    tool("b", "Edit", { file_path: "/src/main.js", old_string: "1", new_string: "2" }),
    tool("c", "str_replace", { path: "/src/main.js", old_str: "missing", new_str: "3" }),
    tool("d", "Edit", { file_path: "/src/unknown.js", old_string: "x", new_string: "y" }),
    tool("e", "write_file", { path: "/src/repeated.txt", content: "x x" }),
    tool("f", "Edit", { path: "/src/repeated.txt", old_string: "x", new_string: "z" }),
    tool("g", "Edit", { path: "/src/repeated.txt", old_string: "x", new_string: "z", replace_all: true }),
    tool("h", "create_file", { path: "/notes.md", file_text: "hello" }),
  ])];
  const out = renderSession(session, data);
  const main = out.files.find((f) => f.originalPath === "/src/main.js");
  assert.equal(main.content, "let x = 2;\n");
  assert.equal(main.edits, 1);
  assert.equal(main.failedEdits, 1);
  assert.equal(out.files.find((f) => f.originalPath === "/src/repeated.txt").content, "z z");
  assert.equal(out.files.find((f) => f.originalPath === "/src/repeated.txt").failedEdits, 1);
  assert.equal(out.errors.length, 1);
  assert.ok(out.combined.includes("created-files/src/main.js"));
});

test("does not replay tools that returned errors", () => {
  const out = renderSession(session, [
    event("1", [tool("ok", "Write", { path: "/a.py", content: "before" }), tool("bad-edit", "Edit", { path: "/a.py", old_str: "before", new_str: "after" }), tool("bad-write", "Write", { path: "/b.py", content: "never created" })]),
    event("2", [{ type: "tool_result", tool_use_id: "bad-edit", is_error: true, content: "failure" }, { type: "tool_result", tool_use_id: "bad-write", is_error: true, content: "failure" }]),
  ]);
  assert.equal(out.files.length, 1);
  assert.equal(out.files[0].content, "before");
  assert.equal(out.files[0].failedEdits, 1);
  assert.equal(out.errors.length, 2);
});

test("extracts embedded images in nested tool output and keeps original bytes in combined raw JSON", () => {
  const out = renderSession(session, [event("1", [{ type: "tool_result", tool_use_id: "read", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: "aW1hZ2U=" } }] }])]);
  assert.equal(out.files[0].path, "images/001.png");
  assert.equal(out.files[0].base64, "aW1hZ2U=");
  assert.ok(out.transcript.includes("images/001.png"));
  assert.ok(out.combined.includes("aW1hZ2U="));
});

test("retains thinking nested inside progress or subagent event payloads", () => {
  const out = renderSession(session, [{ sequence_num: "1", payload: { type: "progress", data: { message: { role: "assistant", content: [{ type: "thinking", thinking: "subagent thought" }] } } } }]);
  assert.ok(out.thinking.includes("subagent thought"));
  assert.ok(out.transcript.includes("subagent thought"));
  assert.equal(out.stats.thinking, 1);
});

test("browser global exposes same module without Node APIs", () => {
  const ctx = vm.createContext({});
  vm.runInContext(fs.readFileSync(require.resolve("../../claude/lib/code-export.js"), "utf8"), ctx);
  assert.equal(typeof ctx.CcbCodeExport.renderSession, "function");
  assert.ok(ctx.CcbCodeExport.renderSession(session, []).transcript.includes("Fixture session"));
});

test("saves embedded document/file/attachment bytes with names and MIME types", () => {
  const out = renderSession(session, [
    { sequence_num: "1", payload: { type: "user", message: { role: "user", content: [
      { type: "document", title: "report.pdf", source: { type: "base64", media_type: "application/pdf", data: "cGRm" } },
      { type: "file", file_name: "notes", source: { type: "base64", media_type: "text/plain", data: "bm90ZXM=" } },
    ] } } },
    event("2", [{ type: "attachment", filename: "result.docx", source: { type: "base64", media_type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", data: "ZG9jeA==" } }]),
  ]);
  assert.equal(out.files[0].path, "uploads/001 report.pdf");
  assert.equal(out.files[0].mediaType, "application/pdf");
  assert.equal(out.files[0].base64, "cGRm");
  assert.equal(out.files[1].path, "uploads/002 notes.txt");
  assert.equal(out.files[2].path, "attachments/003 result.docx");
  assert.ok(out.transcript.includes("uploads/001 report.pdf"));
  assert.equal(out.stats.attachments, 3);
  assert.equal(out.stats.messages, 2);
});

test("records URL/path-only attachments explicitly without guessing files from arbitrary text", () => {
  const out = renderSession(session, [event("1", [
    { type: "image", title: "remote photo", source: { type: "url", url: "https://example.test/image.png" } },
    { type: "document", file_name: "private.pdf", file_path: "/mnt/private.pdf", file_uuid: "file-id" },
    { type: "tool_result", tool_use_id: "present", content: [{ type: "local_resource", file_path: "/mnt/result.docx" }] },
    { type: "text", text: "This mentions /tmp/not-an-attachment.py and https://example.test/ only as prose." },
  ])]);
  assert.equal(out.files.length, 0);
  assert.equal(out.references.length, 3);
  assert.equal(out.references[0].url, "https://example.test/image.png");
  assert.equal(out.references[1].originalPath, "/mnt/private.pdf");
  assert.equal(out.references[1].file_uuid, "file-id");
  assert.equal(out.references[2].originalPath, "/mnt/result.docx");
  assert.ok(out.combined.includes("References without embedded bytes"));
});

test("extracts real Claude Code file.base64 image shape without an unavailable reference", () => {
  const shape = { type: "image", file: { base64: "c2NyZWVuc2hvdA==", type: "image/jpeg", dimensions: { width: 1920, height: 1080 }, originalSize: 10 } };
  const out = renderSession(session, [event("1", [shape]), event("2", [shape])]);
  assert.equal(out.files.length, 2);
  assert.equal(out.files[0].path, "images/001.jpg");
  assert.equal(out.files[1].path, "images/002.jpg");
  assert.equal(out.files[0].base64, "c2NyZWVuc2hvdA==");
  assert.equal(out.files[0].mediaType, "image/jpeg");
  assert.equal(out.references.length, 0);
  assert.equal(out.stats.images, 2);
});

test("treats empty tool_use_result image bytes as metadata for the one embedded image in that event", () => {
  const metadata = { base64: "", dimensions: { width: 1920, height: 1080 }, originalSize: 500000, type: "image/jpeg" };
  const out = renderSession(session, [{ sequence_num: "1", payload: {
    type: "user",
    // Keep supplemental metadata first to verify independence from key order.
    tool_use_result: { type: "image", file: metadata },
    message: { role: "user", content: [{ type: "tool_result", tool_use_id: "read-image", content: [
      { type: "image", source: { type: "base64", media_type: "image/jpeg", data: "c2NyZWVuc2hvdA==" } },
    ] }] },
  } }]);
  assert.equal(out.files.length, 1);
  assert.equal(out.files[0].base64, "c2NyZWVuc2hvdA==");
  assert.equal(out.files[0].originalSize, 500000);
  assert.deepEqual(out.files[0].sourceMetadata.dimensions, { width: 1920, height: 1080 });
  assert.ok(out.files[0].note.includes("may be resized"));
  assert.equal(out.references.length, 0);
  assert.equal(out.stats.images, 1);
});

test("empty image bytes without an actual image in the same event remain an unavailable reference", () => {
  const out = renderSession(session, [{ sequence_num: "1", payload: { type: "user", tool_use_result: { type: "image", file: { base64: "", type: "image/jpeg", originalSize: 42 } }, message: { role: "user", content: "Image was read" } } }]);
  assert.equal(out.files.length, 0);
  assert.equal(out.references.length, 1);
});

test("combined Markdown can be disabled while ordinary rendering and extraction stay available", () => {
  const out = renderSession(session, [event("1", [{ type: "text", text: "still rendered" }])], { includeCombined: false });
  assert.equal(out.combined, null);
  assert.ok(out.transcript.includes("still rendered"));
  assert.equal(out.stats.messages, 1);
});

test("SDK context attachment records are raw context, not unavailable uploaded files", () => {
  const kinds = ["total_tokens_reminder", "batching_reminder", "environment", "deferred_tools_record", "task_reminder", "instructions", "prompt_snapshot", "edited_text_file"];
  const events = kinds.map((type, index) => ({ sequence_num: String(index + 1), payload: { type: "attachment", attachment: { type, filename: "/src/partial.js", snippet: "partial content only", context: "preserve-context-sentinel" } } }));
  const out = renderSession(session, events);
  assert.equal(out.references.length, 0);
  assert.equal(out.files.length, 0);
  assert.equal(out.stats.messages, 0);
  assert.ok(out.transcript.includes("preserve-context-sentinel"));
  assert.ok(out.transcript.includes("edited_text_file"));
});

test("namespaces all generated file paths and rendered links with filePrefix", () => {
  const out = renderSession(session, [event("1", [
    { type: "image", source: { type: "base64", media_type: "image/png", data: "aW1hZ2U=" } },
    { type: "document", title: "source.pdf", source: { type: "base64", media_type: "application/pdf", data: "cGRm" } },
    tool("write", "Write", { file_path: "/src/main.py", content: "print(1)" }),
  ])], { filePrefix: "worker/", includeCombined: false });
  assert.deepEqual(out.files.map(file => file.path), ["worker/images/001.png", "worker/attachments/001 source.pdf", "worker/created-files/src/main.py"]);
  assert.ok(out.transcript.includes("worker/images/001.png"));
  assert.ok(out.transcript.includes("worker/attachments/001 source.pdf"));
  assert.equal(out.combined, null);
});

test("SDK camelCase toolUseResult image metadata does not become a missing file reference", () => {
  const out = renderSession(session, [{ sequence_num: "1", payload: {
    type: "user", uuid: "worker-user-message",
    toolUseResult: { type: "image", file: { base64: "", dimensions: { width: 1600, height: 900 }, originalSize: 350000, type: "image/jpeg" } },
    message: { role: "user", content: [{ type: "tool_result", tool_use_id: "worker-read", content: [
      { type: "image", source: { type: "base64", media_type: "image/jpeg", data: "d29ya2VyLWltYWdl" } },
    ] }] },
  } }], { filePrefix: "worker/", includeCombined: false });
  assert.equal(out.files.length, 1);
  assert.equal(out.files[0].path, "worker/images/001.jpg");
  assert.equal(out.files[0].originalSize, 350000);
  assert.deepEqual(out.files[0].dimensions, { width: 1600, height: 900 });
  assert.equal(out.references.length, 0);
  assert.equal(out.stats.images, 1);
});
