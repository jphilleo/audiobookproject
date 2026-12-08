import { narrationFingerprint, requireIdleNarration } from "./narration-version.js";
// Book storage on disk and the single background worker that narrates chapters.
import fs from "node:fs/promises";
import { createWriteStream } from "node:fs";
import { pipeline } from "node:stream/promises";
import path from "node:path";
import crypto from "node:crypto";
import { parseEpub } from "./epub.js";
import { parsePdf } from "./pdf.js";
import { chunkText, chapterChunks, synthesize, SAMPLE_RATE } from "./tts.js";
import { floatToPcm16, silence, encodeChapter, buildAudiobook } from "./audio.js";
import { summarizeConverterQueue } from "./converter-status.js";
import { converterTurn } from "./converter-scheduler.js";

export const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(import.meta.dirname, "..", "data", "books"));

// Pricing shown to users. Free voices cost us only local compute.
export const PRICING = {
  free: { label: "Free voices (Kokoro)", perThousandWords: 0 },
  premium: { label: "Premium voices", perThousandWords: 0.03 }, // $3 per 100k words
};

const books = new Map(); // id -> book (metadata + chapter status; text lives on disk)
const bookWrites = new WeakMap();
const queue = []; // { bookId, index, firstChapter }
const startedBooks = new WeakSet();
let working = false;
let previousTurnExpedited = false;

// Limits for a shared server. One visitor can have this many books narrating at once.
export const MAX_ACTIVE_BOOKS = Number(process.env.MAX_ACTIVE_BOOKS || 2);
// New uploads and narration stop while the disk has less free space than this.
const MIN_FREE_GB = Number(process.env.MIN_FREE_GB || 5);
// Whole-book M4B/MP3 files are rebuilt from the chapters when needed, so they're only kept this long.
const BUILT_FILE_HOURS = 24;
// Turns in the queue go to whichever visitor was served longest ago, so one long book can't hold up everyone else.
const lastServed = new Map(); // ownerId -> time their last chapter started

async function checkSpace() {
  try {
    const { bavail, bsize } = await fs.statfs(DATA_DIR);
    if ((bavail * bsize) / 1e9 < MIN_FREE_GB) throw Object.assign(new Error("The server is full right now. Please try again later."), { code: "FULL" });
  } catch (err) {
    if (err.code === "FULL") throw err;
  }
}

const bookDir = (id) => path.join(DATA_DIR, id);
// Books parsed before the EPUB parser decoded HTML entities have titles like "Authors&#8217; Note".
const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", lsquo: "‘", rsquo: "’", ldquo: "“", rdquo: "”", ndash: "–", mdash: "—", hellip: "…" };
const decodeEntities = (s) => s?.replace(/&(#x[\da-f]+|#\d+|[a-z]+);/gi, (m, e) =>
  e[0] !== "#" ? ENTITIES[e.toLowerCase()] ?? m : String.fromCodePoint(/x/i.test(e[1]) ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)));
function save(book) {
  const file = path.join(bookDir(book.id), "book.json");
  const contents = JSON.stringify(book, null, 2);
  const write = (bookWrites.get(book) ?? Promise.resolve()).catch(() => {}).then(async () => {
    await fs.writeFile(`${file}.tmp`, contents, { mode: 0o600 });
    await fs.rename(`${file}.tmp`, file);
  });
  bookWrites.set(book, write);
  return write;
}

export async function loadLibrary() {
  await fs.mkdir(DATA_DIR, { recursive: true });
  for (const id of await fs.readdir(DATA_DIR)) {
    let book, interrupted;
    try {
      book = JSON.parse(await fs.readFile(path.join(bookDir(id), "book.json"), "utf8"));
      if (book?.id !== id || !Number.isFinite(Date.parse(book.createdAt)) || !Array.isArray(book.chapters)) continue;
      interrupted = book.chapters.some(ch => ch.status === "queued" || ch.status === "working");
      // Anything interrupted by a restart goes back to idle.
      for (const ch of book.chapters) if (ch.status !== "done") Object.assign(ch, { status: "idle", progress: 0, etaSeconds: 0 });
      book.title = decodeEntities(book.title);
      book.author = decodeEntities(book.author);
      for (const ch of book.chapters) ch.title = decodeEntities(ch.title);
    } catch { continue; }
    if (interrupted) await save(book);
    books.set(id, book);
  }
}

export function estimate(words) {
  return Object.fromEntries(Object.entries(PRICING).map(([k, p]) => [k, { ...p, cost: Math.round(words * p.perThousandWords * 100 / 1000) / 100 }]));
}

export async function addBook(buffer, filename, ownerId) {
  await checkSpace();
  const isPdf = buffer.subarray(0, 5).toString("latin1") === "%PDF-";
  const parsed = isPdf ? await parsePdf(buffer, filename) : await parseEpub(buffer);
  const id = crypto.randomBytes(8).toString("hex");
  const dir = bookDir(id);
  await fs.mkdir(path.join(dir, "text"), { recursive: true });
  await fs.mkdir(path.join(dir, "audio"), { recursive: true });

  let cover = null;
  if (parsed.cover) {
    const ext = { "image/png": "png", "image/svg+xml": "svg", "image/webp": "webp", "image/gif": "gif" }[parsed.cover.mediaType] || "jpg";
    cover = `cover.${ext}`;
    await fs.writeFile(path.join(dir, cover), parsed.cover.data);
  }
  for (const s of parsed.sections) await fs.writeFile(path.join(dir, "text", `${s.index}.txt`), s.text);

  const book = {
    id,
    filename,
    title: parsed.title,
    author: parsed.author,
    language: parsed.language,
    description: parsed.description,
    cover,
    ownerId,
    createdAt: new Date().toISOString(),
    voice: null,
    chapters: parsed.sections.map(({ index, title, words, selected }) => ({
      index, title, words, selected, status: "idle", progress: 0, durationMs: 0, voice: null,
    })),
  };
  books.set(id, book);
  await save(book);
  return book;
}

export const getBook = (id) => books.get(id);
export const converterQueueStatus = (publicBooks) => summarizeConverterQueue(books.values(), publicBooks);
// Each browser only ever sees its own books (identified by an anonymous cookie, not an account).
export const listBooks = (ownerId) => [...books.values()].filter((b) => b.ownerId === ownerId).sort((a, b) => b.createdAt.localeCompare(a.createdAt));

// Books and their audio are deleted this long after upload.
export const RETENTION_DAYS = 30;
export const expiresAt = (book) => new Date(new Date(book.createdAt).getTime() + RETENTION_DAYS * 86400000).toISOString();

export async function deleteExpired() {
  const now = new Date().toISOString();
  for (const book of [...books.values()]) if (expiresAt(book) < now) await deleteBook(book.id);
  // Built whole-book files are copies of the chapters; drop old ones to save space.
  const cutoff = Date.now() - BUILT_FILE_HOURS * 3600000;
  for (const book of books.values()) {
    for (const format of ["m4b", "mp3"]) {
      const file = path.join(bookDir(book.id), `audiobook.${format}`);
      const stat = await fs.stat(file).catch(() => null);
      if (stat && stat.mtimeMs < cutoff) {
        await fs.rm(file, { force: true });
        if (book.built) delete book.built[format];
        await save(book);
      }
    }
  }
}

function requireFreeNarrationSlot(book) {
  requireIdleNarration(book);
  const busy = [...books.values()].filter((b) => b.ownerId === book.ownerId && b.id !== book.id && b.chapters.some((c) => c.status === "queued" || c.status === "working"));
  if (busy.length >= MAX_ACTIVE_BOOKS) {
    throw new Error(`You already have ${busy.length} books narrating. Wait for one to finish, or stop one, and then start this one.`);
  }
}

export async function startNarration(id, { voice, speed = 1, chapters }) {
  const book = books.get(id);
  if (!book) throw new Error("Book not found");
  requireFreeNarrationSlot(book);
  await checkSpace();
  const wanted = new Set(chapters);
  const fingerprints = new Map(await Promise.all(book.chapters.filter(ch => wanted.has(ch.index)).map(async ch => {
    const text = await fs.readFile(path.join(bookDir(id), "text", `${ch.index}.txt`), "utf8");
    return [ch.index, narrationFingerprint({title: ch.title, text, voice, speed})];
  })));
  if (books.get(id) !== book) throw new Error("Book not found");
  // Reserve the slot after all asynchronous preparation, before another request can claim it.
  requireFreeNarrationSlot(book);
  const previous = { chapters: book.chapters, voice: book.voice, speed: book.speed, built: book.built, cancelRequested: book.cancelRequested };
  const selectedChapters = book.chapters.map(ch => {
    const selected = wanted.has(ch.index);
    const fingerprint = fingerprints.get(ch.index);
    // Re-narrate if the voice changed; otherwise keep finished chapters.
    if (selected && (ch.status !== "done" || ch.voice !== voice || ch.speed !== speed || ch.fingerprint !== fingerprint)) {
      return { ...ch, selected, status: "queued", progress: 0 };
    }
    return { ...ch, selected };
  });
  Object.assign(book, { chapters: selectedChapters, voice, speed, built: {}, cancelRequested: false });
  try {
    await save(book);
  } catch (err) {
    if (book.chapters === selectedChapters && !book.cancelRequested) Object.assign(book, previous);
    throw err;
  }
  // A cancellation or deletion can arrive while the metadata write is in flight.
  if (book.chapters === selectedChapters && books.get(id) === book) {
    const queued = selectedChapters.filter(ch => ch.status === "queued");
    const first = !startedBooks.has(book) && !previous.chapters.some(ch => ch.status === "done") ? queued[0] : null;
    for (const ch of queued) queue.push({ bookId: id, index: ch.index, firstChapter: ch === first });
    void runQueue();
  }
  return book;
}

export async function cancelNarration(id) {
  const book = books.get(id);
  if (!book) return;
  for (let i = queue.length - 1; i >= 0; i--) if (queue[i].bookId === id) queue.splice(i, 1);
  for (const ch of book.chapters) if (ch.status === "queued") ch.status = "idle";
  book.cancelRequested = true;
  await save(book);
}

async function runQueue() {
  if (working) return;
  working = true;
  try {
    while (queue.length) {
      const turn = converterTurn(queue, job => books.get(job.bookId)?.ownerId, lastServed, previousTurnExpedited);
      const { bookId, index } = queue.splice(turn.index, 1)[0];
      const book = books.get(bookId);
      const ch = book?.chapters[index];
      if (!ch || ch.status !== "queued") continue;
      previousTurnExpedited = turn.expedited;
      lastServed.set(book.ownerId, Date.now());
      startedBooks.add(book);
      book.cancelRequested = false;
      try {
        await narrateChapter(book, ch);
      } catch (err) {
        if (!book.cancelRequested) console.error("Converter chapter failed:", err.code || err.name);
        Object.assign(ch, { status: book.cancelRequested ? "idle" : "error", error: String(err.message || err) });
      }
      if (books.get(bookId) === book) {
        await save(book).catch(err => console.error("Converter metadata write failed:", err.code || err.name));
      }
    }
  } finally {
    working = false;
    previousTurnExpedited = false;
  }
}

async function narrateChapter(book, ch) {
  Object.assign(ch, { status: "working", progress: 0, error: null });
  const dir = bookDir(book.id);
  const text = await fs.readFile(path.join(dir, "text", `${ch.index}.txt`), "utf8");
  // The parser strips chapter headings from the text, so the title is always announced first.
  const { voice, speed } = book;
  const fingerprint = narrationFingerprint({title: ch.title, text, voice, speed});
  const chunks = chapterChunks(ch.title, text);

  const pcmPath = path.join(dir, "audio", `${ch.index}.pcm`);
  const encodedPath = path.join(dir, "audio", `${ch.index}.tmp.m4a`);
  let bytes = 0;
  const started = Date.now();
  async function* pcm() {
    for (let i = 0; i < chunks.length; i++) {
      if (book.cancelRequested) throw new Error("Cancelled");
      const audio = await synthesize(chunks[i].text, voice, speed);
      const samples = floatToPcm16(audio);
      const pause = silence(chunks[i].paragraphEnd ? 0.45 : 0.12);
      bytes += samples.length + pause.length;
      yield samples;
      yield pause;
      ch.progress = (i + 1) / chunks.length;
      // Rough ETA from throughput so far.
      ch.etaSeconds = Math.round(((Date.now() - started) / (i + 1)) * (chunks.length - i - 1) / 1000);
    }
  }

  try {
    await pipeline(pcm(), createWriteStream(pcmPath));
    if (book.cancelRequested) throw new Error("Cancelled");
    await encodeChapter(pcmPath, encodedPath);
    if (book.cancelRequested) throw new Error("Cancelled");
    await fs.rename(encodedPath, audioPath(book.id, ch.index));
  } finally {
    await Promise.all([pcmPath, encodedPath].map(file =>
      fs.rm(file, { force: true }).catch(err => console.error("Converter audio cleanup failed:", err.code || err.name))));
  }
  Object.assign(ch, {
    status: "done",
    progress: 1,
    etaSeconds: 0,
    voice,
    speed,
    fingerprint,
    completedAt: Date.now(),
    durationMs: Math.round((bytes / 2 / SAMPLE_RATE) * 1000),
  });
}

// Builds (or reuses) the whole-book file. format: "m4b" | "mp3".
export async function audiobookPath(id, format = "m4b") {
  const book = books.get(id);
  if (!book) throw new Error("Book not found");
  const done = book.chapters.filter((c) => c.selected && c.status === "done");
  if (!done.length) throw new Error("No narrated chapters yet");
  const dir = bookDir(id);
  const outPath = path.join(dir, `audiobook.${format}`);
  const key = done.map((c) => `${c.index}:${c.fingerprint}:${c.voice}:${c.durationMs}`).join(",");
  book.built ??= {};
  if (book.built[format] !== key) {
    await buildAudiobook({
      title: book.title,
      author: book.author,
      coverPath: book.cover ? path.join(dir, book.cover) : null,
      chapters: done.map((c) => ({ title: c.title, file: path.join(dir, "audio", `${c.index}.m4a`), durationMs: c.durationMs })),
      outPath,
      format,
    });
    book.built[format] = key;
    await save(book);
  }
  return outPath;
}

export async function deleteBook(id) {
  await cancelNarration(id);
  books.delete(id);
  await fs.rm(bookDir(id), { recursive: true, force: true });
}

export const audioPath = (id, index) => path.join(bookDir(id), "audio", `${Number(index)}.m4a`);
export const coverPath = (id) => { const b = books.get(id); return b?.cover ? path.join(bookDir(id), b.cover) : null; };
