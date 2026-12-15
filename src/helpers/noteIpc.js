const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { serialize } = require("node:v8");

const PAGE_ROWS = 100;
const PAGE_BYTES = 256 * 1024;
const DETAIL_BYTES = 8 * 1024 * 1024;
const lastWarning = new Map();

// Debug file logging is opt-in. Keep a small synchronous breadcrumb even if
// the process traps on the very next native write. Never include note data.
function warnOversize(channel, rows, bytes) {
  const now = Date.now();
  if (now - (lastWarning.get(channel) ?? 0) < 30000) return;
  lastWarning.set(channel, now);
  const line = `${new Date(now).toISOString()} ${channel} rows=${rows} bytes=${bytes} (upper bound)\n`;
  try {
    const dir = path.join(require("electron").app.getPath("userData"), "logs");
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, "note-ipc.log");
    if (fs.existsSync(file) && fs.statSync(file).size >= 256 * 1024) {
      fs.renameSync(file, file + ".1");
    }
    fs.appendFileSync(file, line, { mode: 0o600 });
  } catch {
    console.warn(line.trim());
  }
}

// Conservative encoded size for plain SQLite results. Account for two-byte
// strings, keys and framing without making a second copy of a huge transcript.
function upperBytes(value) {
  if (typeof value === "string") return 8 + 2 * value.length;
  if (!value || typeof value !== "object") return 10;
  if (ArrayBuffer.isView(value)) return 16 + value.byteLength;
  let bytes = 16;
  if (Array.isArray(value)) {
    for (const item of value) bytes += 8 + upperBytes(item);
  } else {
    for (const key of Object.keys(value)) bytes += upperBytes(key) + upperBytes(value[key]);
  }
  return bytes;
}

// Only serialize a candidate once its allocation is known to be small.
// Reserve space for the envelope and cursor, then check the complete reply.
function notePage(channel, source, cursorFor) {
  const rows = [];
  let bytes = 128;
  let hasMore = false;
  for (const row of source) {
    if (rows.length === PAGE_ROWS) {
      hasMore = true;
      break;
    }
    const estimate = upperBytes(row);
    const size = estimate > PAGE_BYTES * 2 ? estimate : serialize(row).length + 8;
    const candidate = bytes + size + upperBytes(cursorFor(row));
    if (candidate > PAGE_BYTES) {
      warnOversize(channel, rows.length + 1, candidate);
      if (rows.length) {
        hasMore = true;
        break;
      }
      // A single oversized title or target set uses the chunk path below.
    }
    rows.push(row);
    bytes += size;
  }
  return { rows, hasMore, cursor: hasMore ? cursorFor(rows.at(-1)) : null };
}

// Rare overflow path. Keep the projected snapshot consistent across chunks
// even if the editor saves again. Never stringify a whole library at once.
function* fragments(value, limit) {
  const records = Array.isArray(value) ? value : [value];
  const available = limit - 1024;
  let batch = [];
  let bytes = 0;
  for (const row of records) {
    const size = upperBytes(row) + 8;
    if (batch.length && (bytes + size > available || batch.length === PAGE_ROWS)) {
      yield { batch };
      batch = [];
      bytes = 0;
    }
    if (size <= available) {
      batch.push(row);
      bytes += size;
      continue;
    }

    // Slice large SQLite text columns directly. A JSON copy of a transcript
    // can itself exceed V8's maximum string length. Only nested data (e.g.
    // the targets of an oversized index row) needs JSON encoding.
    const rest = { ...row };
    for (const [key, field] of Object.entries(row)) {
      if (upperBytes(field) < 4096) continue;
      const json = typeof field !== "string";
      const text = json ? JSON.stringify(field) : field;
      const chars = available / 2;
      for (let i = 0; i < text.length; i += chars) {
        yield { key, text: text.slice(i, i + chars), json, end: i + chars >= text.length };
      }
      delete rest[key];
    }
    yield { batch: [rest] };
  }
  if (batch.length) yield { batch };
}

const transfers = new Map();
function readNoteChunk(event, db, token) {
  const transfer = transfers.get(token);
  if (!transfer || transfer.sender !== event.sender || transfer.account !== db.activeAccountId) {
    throw new Error("Note transfer expired");
  }
  const next = transfer.parts.next();
  if (next.done) {
    clearTimeout(transfer.timer);
    transfers.delete(token);
    return null;
  }
  transfer.timer.refresh();
  return next.value;
}

function noteReply(event, db, channel, value) {
  if (!value) return value;
  const page = Array.isArray(value.rows);
  const limit = page ? PAGE_BYTES : DETAIL_BYTES;
  const estimate = upperBytes(value);
  if (page ? estimate <= limit * 2 && serialize(value).length <= limit : estimate <= limit) {
    return value;
  }
  warnOversize(
    channel,
    page ? value.rows.length : Array.isArray(value) ? value.length : 1,
    estimate
  );
  const token = randomUUID();
  const timer = setTimeout(() => transfers.delete(token), 30000);
  timer.unref();
  transfers.set(token, {
    sender: event.sender,
    account: db.activeAccountId,
    parts: fragments(value, limit),
    timer,
  });
  return { noteTransfer: token, list: Array.isArray(value) };
}

module.exports = { PAGE_ROWS, notePage, noteReply, readNoteChunk };
