import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEpub } from '../src/epub.js';
import { chapterChunks, closeTts, loadTts, SAMPLE_RATE, synthesize } from '../src/tts.js';
import { encodeChapter, floatToPcm16, silence } from '../src/audio.js';

const script = fileURLToPath(import.meta.url);
const voice = 'af_heart';
const sample = new URL('../samples/pride-and-prejudice-sample.epub', import.meta.url);

async function runWorker() {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'audiobook-cpu-benchmark-'));
  try {
    const book = await parseEpub(await fs.readFile(sample), 'pride-and-prejudice-sample.epub');
    const chapters = book.sections.filter(chapter => chapter.selected).slice(0, 2);
    if (chapters.length < 2) throw new Error('Two sample chapters are required.');
    await loadTts();
    const assignment = once(process, 'message');
    process.send({ ready: true });
    const [jobs] = await assignment;
    const started = performance.now();
    const results = [];
    for (const { upload, chapter } of jobs) {
      const { title, text } = chapters[chapter];
      const speechStarted = performance.now();
      const buffers = [];
      for (const chunk of chapterChunks(title, text)) {
        buffers.push(floatToPcm16(await synthesize(chunk.text, voice)), silence(chunk.paragraphEnd ? 0.45 : 0.12));
      }
      const speechMs = performance.now() - speechStarted;
      const pcm = Buffer.concat(buffers);
      const input = path.join(temp, 'chapter.pcm');
      const encodeStarted = performance.now();
      await fs.writeFile(input, pcm);
      await encodeChapter(input, path.join(temp, 'chapter.m4a'));
      results.push({ upload, chapter, audioSeconds: pcm.length / (SAMPLE_RATE * 2),
        speechMs, encodeMs: performance.now() - encodeStarted, readyMs: performance.now() - started });
    }
    process.send({ results, peakRssKiB: process.resourceUsage().maxRSS });
  } finally {
    await closeTts();
    await fs.rm(temp, { recursive: true, force: true });
    if (process.connected) process.disconnect();
  }
}

function receive(child) {
  return new Promise((resolve, reject) => {
    const onExit = (code, signal) => fail(new Error(`Benchmark worker stopped before reporting (${signal ?? code}).`));
    function cleanup() {
      child.off('exit', onExit);
      child.off('error', fail);
      child.off('message', receiveMessage);
    }
    function fail(error) { cleanup(); reject(error); }
    function receiveMessage(message) { cleanup(); resolve(message); }
    child.once('exit', onExit);
    child.once('error', fail);
    child.once('message', receiveMessage);
  });
}

async function benchmark(groups) {
  const workers = groups.map(cpus => spawn('taskset', ['-c', cpus.join(','), process.execPath, script, '--worker'], {
    env: { ...process.env, OMP_NUM_THREADS: String(cpus.length), OPENBLAS_NUM_THREADS: String(cpus.length) },
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
  }));
  const exited = Promise.allSettled(workers.map(worker => once(worker, 'close')));
  let finished = false;
  try {
    await Promise.all(workers.map(receive));
    const assignments = workers.map(() => []);
    // Two simultaneous two-chapter uploads, rotated at chapter boundaries in the one-worker case.
    for (const chapter of [0, 1]) for (const upload of [0, 1]) {
      assignments[upload % workers.length].push({ upload, chapter });
    }
    const messages = workers.map(receive);
    const started = performance.now();
    workers.forEach((worker, index) => worker.send(assignments[index]));
    const reports = await Promise.all(messages);
    const wallSeconds = (performance.now() - started) / 1000;
    const exits = await exited;
    if (exits.some(exit => exit.status === 'rejected' || exit.value[0] !== 0)) {
      throw new Error('A benchmark worker failed during shutdown.');
    }
    finished = true;
    const chapters = reports.flatMap(report => report.results);
    const sum = key => chapters.reduce((total, chapter) => total + chapter[key], 0);
    return {
      workers: workers.length,
      firstChapterSecondsByUpload: chapters.filter(c => c.chapter === 0)
        .sort((a, b) => a.upload - b.upload).map(c => Number((c.readyMs / 1000).toFixed(2))),
      totalSeconds: Number(wallSeconds.toFixed(2)),
      audioMinutesPerMinute: Number((sum('audioSeconds') / wallSeconds).toFixed(2)),
      speechWorkerSeconds: Number((sum('speechMs') / 1000).toFixed(2)),
      encodeWorkerSeconds: Number((sum('encodeMs') / 1000).toFixed(2)),
      peakRssMiBByWorker: reports.map(report => Math.round(report.peakRssKiB / 1024)),
    };
  } finally {
    if (!finished) for (const worker of workers) worker.kill();
    await exited;
  }
}

if (process.argv[2] === '--worker') {
  await runWorker();
} else {
  const input = process.argv[2] ?? '';
  const cpus = input.split(',').map(Number);
  if (!/^\d+,\d+$/.test(input) || cpus.some(cpu => !Number.isSafeInteger(cpu)) || cpus[0] === cpus[1]) {
    throw new Error('Supply two distinct Linux CPU numbers, for example: node scripts/benchmark-converter.mjs 2,3');
  }
  console.log(JSON.stringify(await benchmark([cpus]), null, 2));
  console.log(JSON.stringify(await benchmark(cpus.map(cpu => [cpu])), null, 2));
}
