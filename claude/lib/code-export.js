/* Claude Code event rendering. No browser APIs: usable by the archive page and offline tests. */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.CcbCodeExport = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const json = (value) => JSON.stringify(value, null, 2);
  function fence(value, language = "") {
    const body = String(value ?? "");
    let longest = 2;
    for (const run of body.matchAll(/`+/g)) longest = Math.max(longest, run[0].length);
    const ticks = "`".repeat(longest + 1);
    return `${ticks}${language}\n${body}\n${ticks}`;
  }
  function sequence(value) {
    return typeof value === "string" && /^\d+$/.test(value) ? BigInt(value) :
      typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? BigInt(value) : null;
  }
  function orderEvents(events) {
    const ids = new Set(), seqs = new Set();
    return (events || []).map((event, index) => ({ event, index, seq: sequence(event?.sequence_num) }))
      .filter(({ event, seq }) => {
        const id = typeof event?.event_id === "string" && event.event_id ? event.event_id : null;
        if ((id != null && ids.has(String(id))) || (seq != null && seqs.has(String(seq)))) return false;
        if (id != null) ids.add(String(id));
        if (seq != null) seqs.add(String(seq));
        return true;
      })
      .sort((a, b) => a.seq != null && b.seq != null ? (a.seq < b.seq ? -1 : a.seq > b.seq ? 1 : a.index - b.index) :
        a.seq != null ? -1 : b.seq != null ? 1 : a.index - b.index)
      .map(({ event }) => event);
  }
  function walk(value, visit, seen = new Set()) {
    if (!value || typeof value !== "object" || seen.has(value)) return;
    seen.add(value);
    visit(value);
    for (const child of Object.values(value)) walk(child, visit, seen);
  }
  function payloadOf(event) { return event?.payload && typeof event.payload === "object" ? event.payload : event; }
  function blocksOf(content) {
    return typeof content === "string" ? [{ type: "text", text: content }] : Array.isArray(content) ? content : [];
  }
  function thought(block) {
    if (typeof block.thinking === "string" && block.thinking) return block.thinking;
    if (typeof block.text === "string" && block.text) return block.text;
    const summaries = (Array.isArray(block.summaries) ? block.summaries : []).map((s) => typeof s === "string" ? s : s?.summary || s?.text || "").filter(Boolean);
    if (summaries.length) return `[Thinking summary only]\n\n${summaries.join("\n\n")}`;
    return "[Thinking redacted or omitted by Claude; no text was returned.]";
  }
  const MIME_EXT = { "application/pdf": ".pdf", "text/plain": ".txt", "text/markdown": ".md", "application/json": ".json", "application/vnd.openxmlformats-officedocument.wordprocessingml.document": ".docx", "application/zip": ".zip" };
  const IMAGE_EXT = { "image/png": ".png", "image/jpeg": ".jpg", "image/gif": ".gif", "image/webp": ".webp", "image/svg+xml": ".svg", "image/avif": ".avif" };

  function embeddedBytes(block) {
    const source = block?.source;
    if (source?.type === "base64" && typeof source.data === "string" && source.data.trim()) return source.data;
    if (typeof block?.file?.base64 === "string" && block.file.base64.trim()) return block.file.base64;
    return null;
  }
  function mediaTypeOf(block) {
    return block.source?.media_type || block.media_type || block.mime_type || block.content_type || block.file?.type || "application/octet-stream";
  }
  function renderSession(session, inputEvents, options = {}) {
    const events = orderEvents(inputEvents);
    const filePrefix = options.filePrefix ? String(options.filePrefix).replace(/\\/g, "/").replace(/^\/+|\/+$/g, "") + "/" : "";
    const files = [], attachmentPaths = new Map(), created = new Map(), errors = [], references = [];
    let imageIndex = 0, attachmentIndex = 0, messageCount = 0;
    const failedTools = new Set();
    // A failed tool invocation must not be replayed as if it changed a file.
    for (const event of events) walk(payloadOf(event), (block) => {
      if (block.type === "tool_result" && block.is_error && block.tool_use_id) failedTools.add(block.tool_use_id);
    });
    for (const event of events) {
      const payload = payloadOf(event);
      const isUser = payload?.message?.role === "user" || payload?.type === "user";
      // tool_use_result can repeat image metadata after the same image's bytes
      // in message.content. An empty metadata base64 value is not a second file.
      const supplemental = payload?.tool_use_result || payload?.toolUseResult;
      const metadataForImage = new Map();
      let matchedSupplemental = null;
      if (supplemental?.type === "image" && supplemental.file?.base64 === "") {
        const candidates = [];
        walk(payload?.message?.content, (block) => {
          if (block.type === "image" && embeddedBytes(block) !== null && mediaTypeOf(block) === mediaTypeOf(supplemental)) candidates.push(block);
        });
        if (candidates.length === 1) {
          const { base64, ...metadata } = supplemental.file;
          metadataForImage.set(candidates[0], metadata);
          matchedSupplemental = supplemental;
        }
      }
      if (payload?.message?.role === "user" || payload?.message?.role === "assistant" || payload?.type === "user" || payload?.type === "assistant") messageCount++;
      walk(payload, (block) => {
      // SDK records use type:"attachment" for context snapshots and reminders.
      // The nested attachment is preserved in raw JSON and walked independently;
      // the record envelope is not itself an uploaded file.
      const sdkAttachment = block.type === "attachment" && block.attachment && typeof block.attachment === "object";
      if (["image", "document", "file", "attachment", "local_resource"].includes(block.type) && !sdkAttachment && block !== matchedSupplemental) {
        // Claude Code also emits image attachments as {file:{base64,type,...}}
        // instead of the Messages API {source:{type:"base64",data,...}} union.
        const source = block.source || {};
        const embedded = embeddedBytes(block);
        const mediaType = mediaTypeOf(block);
        const name = block.file_name || block.filename || block.name || block.title || source.file_name || source.filename || block.file?.name || block.file?.filename;
        const extension = IMAGE_EXT[mediaType] || MIME_EXT[mediaType] || ".bin";
        const isImage = block.type === "image";
        if (embedded !== null) {
          const number = String(isImage ? ++imageIndex : ++attachmentIndex).padStart(3, "0");
          const filename = name ? `${number} ${name}${/\.[a-z0-9]{1,12}$/i.test(name) ? "" : extension}` : `${number}${extension}`;
          const path = `${filePrefix}${isImage ? "images" : isUser ? "uploads" : "attachments"}/${filename}`;
          const file = { path, kind: isImage ? "image" : "attachment", name: name || filename, base64: embedded, mediaType };
          if (isImage) {
            const ownMetadata = block.file ? Object.fromEntries(Object.entries(block.file).filter(([key]) => key !== "base64")) : {};
            file.sourceMetadata = { ...ownMetadata, ...(metadataForImage.get(block) || {}) };
            if (file.sourceMetadata.originalSize !== undefined) file.originalSize = file.sourceMetadata.originalSize;
            if (file.sourceMetadata.dimensions !== undefined) file.dimensions = file.sourceMetadata.dimensions;
            file.note = "Embedded image bytes returned by Claude; they may be resized relative to the source originalSize metadata.";
          }
          files.push(file);
          attachmentPaths.set(block, path);
          if (metadataForImage.has(block)) attachmentPaths.set(matchedSupplemental, path);
        } else {
          const url = source.url || block.url || (typeof block.image_url === "string" ? block.image_url : block.image_url?.url);
          const originalPath = block.file_path || block.path || source.file_path || source.path;
          const reference = { kind: block.type, name: name || null, mediaType,
            reason: "Reference only; original bytes were not embedded in the returned events." };
          if (typeof url === "string") reference.url = url;
          if (typeof originalPath === "string") reference.originalPath = originalPath;
          if (block.file_uuid || block.file_id) reference.file_uuid = block.file_uuid || block.file_id;
          references.push(reference);
        }
      }
      if (block.type !== "tool_use") return;
      const input = block.input || {}, name = String(block.name || "").toLowerCase();
      const path = input.file_path || input.path;
      if (typeof path !== "string" || !path) return;
      const isWrite = ["write", "write_file", "create_file"].includes(name);
      const isEdit = ["edit", "str_replace", "multiedit"].includes(name);
      if (!isWrite && !isEdit) return;
      if (failedTools.has(block.id)) {
        errors.push({ path, tool: block.name, tool_use_id: block.id, error: "Tool returned an error; file operation was not replayed." });
        if (created.has(path) && isEdit) created.get(path).failedEdits++;
        return;
      }
      if (isWrite) {
        const content = input.content ?? input.file_text;
        if (typeof content !== "string") return;
        const prior = created.get(path);
        created.set(path, { path: `${filePrefix}created-files/${path.replace(/^\/+/, "")}`, originalPath: path, kind: "created", content,
          edits: prior?.edits || 0, failedEdits: prior?.failedEdits || 0, writes: (prior?.writes || 0) + 1 });
        return;
      }
      const target = created.get(path);
      if (!target) {
        errors.push({ path, tool: block.name, error: "Edit has no complete starting file in this transcript; original tool input is preserved." });
        return;
      }
      for (const edit of name === "multiedit" ? (Array.isArray(input.edits) ? input.edits : []) : [input]) {
        const oldText = edit.old_string ?? edit.old_str;
        const newText = edit.new_string ?? edit.new_str ?? "";
        if (typeof oldText !== "string" || typeof newText !== "string" || !oldText || !target.content.includes(oldText)) {
          target.failedEdits++;
        } else if (edit.replace_all) {
          target.content = target.content.split(oldText).join(newText);
          target.edits++;
        } else {
          // A single replacement is ambiguous when it occurs multiple times.
          if (target.content.indexOf(oldText) !== target.content.lastIndexOf(oldText)) target.failedEdits++;
          else { target.content = target.content.replace(oldText, () => newText); target.edits++; }
        }
      }
      });
    }
    files.push(...created.values());
    const thinkingSections = [];
    function renderBlock(block, label) {
      if (typeof block === "string") return block;
      if (!block || typeof block !== "object") return fence(json(block), "json");
      switch (block.type) {
        case "text": return typeof block.text === "string" ? block.text : fence(json(block), "json");
        case "thinking":
        case "redacted_thinking": {
          const text = thought(block);
          return `### Thinking\n\n${text}`;
        }
        case "tool_use": return `### Tool call: ${block.name || "unknown"}\n\n${fence(json(block.input ?? {}), "json")}`;
        case "tool_result": return `### Tool result${block.is_error ? " (error)" : ""}: ${block.tool_use_id || block.name || "unknown"}\n\n${typeof block.content === "string" ? fence(block.content) : blocksOf(block.content).map((b) => renderBlock(b, label)).join("\n\n") || fence(json(block), "json")}`;
        case "image":
        case "document":
        case "file":
        case "attachment":
        case "local_resource": return attachmentPaths.has(block) ? `Saved ${block.type}: ${attachmentPaths.get(block)}` : `${block.type} reference (original bytes not embedded):\n\n${fence(json(block), "json")}`;
        default: return `### ${block.type || "Unrecognized content"}\n\n${fence(json(block), "json")}`;
      }
    }
    const title = session?.title || session?.name || "Untitled Claude Code session";
    const sessionId = session?.id || session?.uuid || "";
    const header = `# ${title}\n\n- Session: ${sessionId}\n- Source: https://claude.ai/code/${sessionId}\n- Events: ${events.length}\n\n`;
    const sections = events.map((event, index) => {
      const payload = payloadOf(event) || {};
      const type = payload.type || event.event_type || "event";
      const label = `Event ${index + 1} · ${type}${payload.subtype ? ` / ${payload.subtype}` : ""}`;
      walk(payload, (block) => {
        if (block.type === "thinking" || block.type === "redacted_thinking") thinkingSections.push(`## ${label}\n\n${thought(block)}`);
      });
      const stamp = event.created_at || payload.timestamp || "";
      const message = payload.message;
      const parts = [`## ${label}${stamp ? ` · ${stamp}` : ""}`];
      if (message && (typeof message.content === "string" || Array.isArray(message.content))) {
        parts.push(...blocksOf(message.content).map((b) => renderBlock(b, label)));
      } else if (typeof payload.content === "string" || Array.isArray(payload.content)) {
        parts.push(...blocksOf(payload.content).map((b) => renderBlock(b, label)));
      } else {
        parts.push(fence(json(payload), "json"));
      }
      return parts.join("\n\n");
    });
    const transcript = `${header}${sections.join("\n\n---\n\n")}\n`;
    const thinking = thinkingSections.length ? `# Thinking — ${title}\n\n${thinkingSections.join("\n\n---\n\n")}\n` : "";
    const fileSections = options.includeCombined === false ? [] : files.map((file) => `## ${file.path}\n\n${file.base64 !== undefined ? "Embedded bytes returned by Claude are saved at the relative path above; images may be resized from their source originals." :
      `Reconstructed from tool calls; ${file.edits} edits, ${file.failedEdits} failed or ambiguous edits.\n\n${fence(file.content)}`}`);
    const combined = options.includeCombined === false ? null : `${transcript}\n\n# Files\n\n${fileSections.join("\n\n")}\n\n# References without embedded bytes\n\n${fence(json(references), "json")}\n\n# Reconstruction errors\n\n${fence(json(errors), "json")}\n\n# Complete raw session and event data\n\n${fence(json({ session, events }), "json")}\n`;
    return { transcript, thinking, files, combined, events, errors, references,
      stats: { events: events.length, messages: messageCount, attachments: files.filter((f) => f.kind === "attachment").length, references: references.length, thinking: thinkingSections.length, created: created.size, images: files.filter((f) => f.kind === "image").length, reconstructionErrors: errors.length + files.reduce((n, f) => n + (f.failedEdits || 0), 0) } };
  }
  return { orderEvents, renderSession };
});
