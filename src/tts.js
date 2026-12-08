// Free tier TTS: Kokoro-82M running locally via ONNX. No API keys, no per-book cost.
// Inference runs in a worker thread (tts-worker.js); this module is the main-thread client.
import { prepareNarration, prepareSpeechInput, chapterNarrationBody } from "./narration-text.js";
import { Worker } from "node:worker_threads";

export const SAMPLE_RATE = 24000;
const sentenceSegmenter = new Intl.Segmenter("en", { granularity: "sentence" });
const MAX_CHUNK_CHARS = 380; // Kokoro truncates past ~510 phoneme tokens.

let worker;
let nextId = 0;
const pending = new Map();
function resetWorker(instance, error) {
  if (worker !== instance) return;
  worker = null;
  for (const p of pending.values()) {
    clearTimeout(p.timer);
    p.reject(error);
  }
  pending.clear();
}
function call(msg) {
  if (!worker) {
    const instance = worker = new Worker(new URL("./tts-worker.js", import.meta.url));
    instance.on("message", ({ id, result, error }) => {
      if (worker !== instance) return;
      const p = pending.get(id);
      pending.delete(id);
      clearTimeout(p?.timer);
      error ? p?.reject(new Error(error)) : p?.resolve(result);
    });
    instance.on("exit", () => resetWorker(instance, new Error("Speech worker exited; retry narration")));
    instance.on("error", (err) => resetWorker(instance, err));
  }
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const instance=worker;
    const timer=setTimeout(() => {
      if(worker===instance) instance.terminate();
    }, 300000);
    pending.set(id, { resolve, reject, timer });
    worker.postMessage({ id, ...msg });
  });
}

export const planNarration = (text, voice) => call({ type: "plan", text: prepareSpeechInput(text, { voice }), voice });
export async function closeTts() {
  const instance = worker;
  if (!instance) return;
  resetWorker(instance, new Error("Speech worker closed"));
  await instance.terminate();
}

export const loadTts = () => call({ type: "ready" });

// Kokoro voice ids are <lang><gender>_<name>: a=American, b=British; f/m.
const ACCENTS = { a: "American", b: "British" };
let voicesPromise;
export async function listVoices() {
  voicesPromise ??= call({ type: "voices" }).catch(err => {
    voicesPromise = undefined;
    throw err;
  });
  return Object.entries(await voicesPromise).map(([id, v]) => ({
    id,
    name: v.name || id.split("_")[1],
    accent: ACCENTS[id[0]] || id[0],
    gender: id[1] === "f" ? "Female" : "Male",
    grade: v.overallGrade || "",
  }));
}

// Returns a Float32Array @ 24kHz mono.
export const synthesize = (text, voice, speed = 1) => call({ type: "generate", text: prepareSpeechInput(text, { voice }), voice, speed });

// Split a chapter into speakable chunks. Each chunk records whether it ends a paragraph
// so we can insert a slightly longer pause there.
export function chunkText(text, options = {}) {
  const chunks = [];
  for (const para of prepareNarration(text, options).split(/\n{2,}/)) {
    // Sentence boundaries must preserve decimal points and punctuation inside words.
    const sentences = [];
    for (const { segment } of sentenceSegmenter.segment(para)) {
      const sentence = segment.trim();
      if (!sentence) continue;
      const last = sentences.at(-1);
      // Keep initials and ambiguous titles with the following name, without
      // guessing whether (for example) St. means Saint or Street.
      if (last && (!/[\p{L}\p{N}]/u.test(sentence) || /\b(?:[A-Z]|St|Rev|Prof|Capt|Col|Gen|No)\.$/.test(last))) {
        sentences[sentences.length - 1] += " " + sentence;
      } else sentences.push(sentence);
    }
    let buf = "";
    const flush = () => {
      if (buf) chunks.push({ text: buf, paragraphEnd: false });
      buf = "";
    };
    for (let s of sentences) {
      // Hard-split monster sentences on commas/semicolons, then on spaces.
      while (s.length > MAX_CHUNK_CHARS) {
        let cut = Math.max(s.lastIndexOf(", ", MAX_CHUNK_CHARS), s.lastIndexOf("; ", MAX_CHUNK_CHARS));
        if (cut < MAX_CHUNK_CHARS / 3) cut = s.lastIndexOf(" ", MAX_CHUNK_CHARS);
        if (cut <= 0) cut = MAX_CHUNK_CHARS - 1;
        if (cut === MAX_CHUNK_CHARS) cut--;
        if (/[\uD800-\uDBFF]/.test(s[cut]) && /[\uDC00-\uDFFF]/.test(s[cut+1] || "")) cut--;
        flush();
        chunks.push({ text: s.slice(0, cut + 1).trim(), paragraphEnd: false });
        s = s.slice(cut + 1).trim();
      }
      if (buf && buf.length + s.length + 1 > MAX_CHUNK_CHARS) flush();
      buf = buf ? `${buf} ${s}` : s;
    }
    flush();
    if (chunks.length) chunks[chunks.length - 1].paragraphEnd = true;
  }
  return chunks.filter((c) => /[\p{L}\p{N}]/u.test(c.text));
}

// Titles use the same length and pause constraints as body text.
export function chapterChunks(title, text) {
  return [...chunkText(title, { heading: true }), ...chunkText(chapterNarrationBody(text, title))];
}
