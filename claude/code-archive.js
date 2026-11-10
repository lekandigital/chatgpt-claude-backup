// Claude Code sessions use the same signed-in browser and download pipeline as chats.
const CODE_ID = /^(?:session|cse)_[A-Za-z0-9_-]+$/;
const BACKUP_IDS = /(?:session|cse)_[A-Za-z0-9_-]+|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

function codeSummary(value) {
  const session = value.response_shape || value;
  return { ...session, uuid: session.id, name: session.title || session.id, _code: true,
    updated_at: session.last_event_at || session.updated_at || session.created_at };
}

async function listCodeSessions(orgId) {
  codeOrgId = orgId;
  const sessions = new Map();
  const seen = new Set();
  let cursor = null;
  do {
    if (stopRequested) throw new Error("Stopped before the Claude Code session list was fetched");
    const page = await apiJson(`/v1/code/sessions?limit=100${cursor !== null ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
    if (!Array.isArray(page.data)) throw new Error("Claude Code session list has an unexpected shape");
    for (const session of page.data) if (session.id) sessions.set(session.id, codeSummary(session));
    cursor = page.next_cursor ?? null;
    if (cursor !== null) {
      if (seen.has(String(cursor))) throw new Error("Claude Code session list repeated its pagination cursor");
      seen.add(String(cursor));
    }
  } while (cursor !== null && cursor !== "");
  return [...sessions.values()];
}

async function fetchCodeEvents(orgId, sessionId, stream = "events") {
  codeOrgId = orgId;
  const events = [];
  const seen = new Set();
  let cursor = null;
  do {
    if (stopRequested) throw new Error("Stopped before the complete Claude Code history was fetched");
    const page = await apiJson(`/v1/code/sessions/${encodeURIComponent(sessionId)}/${stream}?limit=500&sort_order=asc${cursor !== null ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
    if (!Array.isArray(page.data)) throw new Error("Claude Code event history has an unexpected shape");
    events.push(...page.data);
    cursor = page.next_cursor ?? null;
    log(`  Claude Code ${stream === "events" ? "history" : "worker history"}: ${events.length} events fetched${cursor !== null ? " (continuing)" : ""}`);
    if (cursor !== null) {
      if (seen.has(String(cursor))) throw new Error("Claude Code event history repeated its pagination cursor");
      seen.add(String(cursor));
    }
  } while (cursor !== null && cursor !== "");
  return events;
}

async function archiveCodeConversation(orgId, summary, folder) {
  codeOrgId = orgId;
  const rawSession = await apiJson(`/v1/code/sessions/${encodeURIComponent(summary.uuid)}`);
  const session = rawSession.response_shape || rawSession;
  const events = await fetchCodeEvents(orgId, summary.uuid);
  const metadata = { ...session, id: summary.uuid, title: session.title || summary.name };
  const rendered = CcbCodeExport.renderSession(metadata, events, { includeCombined: false });
  let worker = null;
  let workerError = null;
  try {
    const workerEvents = await fetchCodeEvents(orgId, summary.uuid, "teleport-events");
    worker = CcbCodeExport.renderSession(metadata, workerEvents, { includeCombined: false, filePrefix: "worker/" });
  } catch (error) {
    if (stopRequested) throw error;
    workerError = { status: error.status || null, error: error.message };
    log(`  Supplementary worker history unavailable: ${error.message}`);
  }
  const files = [];
  const savedPaths = new Map();
  const nameIn = makeNamer();
  await saveJson(`${folder}/session.json`, rawSession);
  await saveJson(`${folder}/conversation.json`, { source: "claude-code", session, events: rendered.events });
  files.push({ path: "session.json", kind: "raw", ok: true }, { path: "conversation.json", kind: "raw", ok: true });
  if (worker) {
    await saveJson(`${folder}/worker-events.json`, { source: "claude-code-worker-transcript", session_id: summary.uuid, events: worker.events });
    files.push({ path: "worker-events.json", kind: "raw", ok: true });
    if (worker.thinking) {
      await saveText(`${folder}/worker-thinking.md`, worker.thinking, "text/markdown");
      files.push({ path: "worker-thinking.md", kind: "thinking", ok: true });
    }
  } else {
    files.push({ path: null, kind: "worker-history", ok: false, ...workerError });
  }
  if (rendered.thinking) {
    await saveText(`${folder}/thinking.md`, rendered.thinking, "text/markdown");
    files.push({ path: "thinking.md", kind: "thinking", ok: true });
  }
  for (const file of [...rendered.files, ...(worker?.files || [])]) {
    const relative = safePath(file.path);
    const slash = relative.lastIndexOf("/");
    const path = nameIn(slash < 0 ? folder : `${folder}/${relative.slice(0, slash)}`, relative.slice(slash + 1));
    try {
      const saved = file.base64 !== undefined
        ? await saveBlob(path, new Blob([base64ToBytes(file.base64)], { type: file.mediaType || "application/octet-stream" }))
        : await saveText(path, file.content || "");
      savedPaths.set(file.path, saved.slice(folder.length + 1));
      files.push({ ...file, content: undefined, base64: undefined, path: saved.slice(folder.length + 1), ok: true,
        variant: file.base64 !== undefined ? "embedded-event-bytes" : "reconstructed-from-tool-calls" });
    } catch (error) {
      savedPaths.set(file.path, null);
      files.push({ path: file.path, kind: file.kind, ok: false, error: error.message });
    }
  }
  for (const reference of [...(rendered.references || []), ...(worker?.references || [])]) {
    const candidates = [];
    if (reference.file_uuid) candidates.push({ url: `/api/organizations/${orgId}/files/${encodeURIComponent(reference.file_uuid)}/contents`, variant: "original" });
    if (reference.url) {
      try {
        const url = new URL(reference.url, "https://claude.ai");
        if (url.protocol === "https:" && ["claude.ai", "api.claude.ai"].includes(url.hostname) && !url.username && !url.password) candidates.push({ url: url.href, variant: "attachment-url" });
      } catch { /* A malformed or external reference remains recorded below. */ }
    }
    let result = null;
    if (candidates.length) result = await downloadFirstWorking(candidates, name => nameIn(`${folder}/attachments`, name), reference.name || "attachment");
    files.push(result?.ok
      ? { path: result.savedAs.slice(folder.length + 1), kind: "attachment", ok: true, variant: result.variant, bytes: result.bytes }
      : { path: null, kind: "attachment", ok: false, reference, errors: result?.errors || [reference.reason || "No downloadable bytes in the stored event history"] });
  }
  const remapTranscript = text => text.split("\n").map(line => {
    const marker = /^(Saved (?:image|document|file|attachment|local_resource): )(.+)$/.exec(line);
    if (!marker || !savedPaths.has(marker[2])) return line;
    const actual = savedPaths.get(marker[2]);
    return actual ? `${marker[1]}${actual}` : `Attachment unavailable: ${marker[2]} (see manifest.json)`;
  }).join("\n");
  const savedList = files.filter(file => file.ok && !["raw", "thinking"].includes(file.kind)).map(file => `- [${file.path}](${mdLink(file.path)}) · ${file.variant || file.kind}`);
  if (worker) {
    await saveText(`${folder}/worker-transcript.md`, remapTranscript(worker.transcript), "text/markdown");
    files.push({ path: "worker-transcript.md", kind: "transcript", ok: true });
  }
  await saveText(`${folder}/transcript.md`, `${remapTranscript(rendered.transcript)}\n${savedList.length ? `\n# Saved files\n\n${savedList.join("\n")}\n` : ""}`, "text/markdown");
  files.push({ path: "transcript.md", kind: "transcript", ok: true });
  const stats = { codeArchiveVersion: 2, messages: rendered.stats.messages, thinking: rendered.stats.thinking, events: rendered.events.length, workerEvents: worker?.events.length || 0, workerThinking: worker?.stats.thinking || 0,
    pasted: 0, uploads: files.filter(f => f.kind === "attachment" && f.ok).length, outputs: 0, toolImages: files.filter(f => f.kind === "image" && f.ok).length,
    created: files.filter(f => f.kind === "created" && f.ok).length, artifacts: 0, failed: files.filter(f => !f.ok).length };
  await saveJson(`${folder}/manifest.json`, { uuid: summary.uuid, source: "claude-code", name: session.title || summary.name,
    url: `https://claude.ai/code/${summary.uuid}`, created_at: session.created_at, updated_at: summary.updated_at,
    archived_at: new Date().toISOString(), stats, files,
    reconstruction_errors: [...rendered.errors, ...(worker?.errors || [])],
    coverage: { worker_history: worker ? "All returned worker transcript pages; may omit history before compaction" : workerError, history: "All pages returned by the session events endpoint", thinking: "All stored thinking blocks; redacted or omitted reasoning cannot be recovered",
      attachments: "Embedded bytes are saved. Files written by tools are reconstructed when their full contents are present. Repository or cloud-VM files without stored bytes remain referenced in the transcript and raw events." } });
  return { stats, fileUuids: [] };
}
