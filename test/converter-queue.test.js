import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { converterTurn } from '../src/converter-scheduler.js';

test('a new first chapter can jump ahead once, then the normal browser rotation gets a turn', () => {
  const queue = [
    { owner:'waiting-browser', firstChapter:false },
    { owner:'returning-browser', firstChapter:false },
    { owner:'returning-browser', firstChapter:true },
    { owner:'another-browser', firstChapter:true },
  ];
  const lastServed = new Map([['waiting-browser', 10], ['returning-browser', 20], ['another-browser', 30]]);
  const ownerOf = job => job.owner;
  const first = converterTurn(queue, ownerOf, lastServed, false);
  assert.deepEqual(first, { index:2, expedited:true });
  queue.splice(first.index, 1);
  lastServed.set('returning-browser', 40);
  assert.deepEqual(converterTurn(queue, ownerOf, lastServed, first.expedited), { index:0, expedited:false });
  assert.deepEqual(converterTurn([queue[2]], ownerOf, lastServed, false), { index:0, expedited:false });
});

test('converter recovery persists idle chapters and simultaneous requests respect the browser limit', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'converter-queue-'));
  process.env.DATA_DIR = dir;
  process.env.MIN_FREE_GB = '0';
  process.env.MAX_ACTIVE_BOOKS = '2';
  const library = await import('../src/library.js');

  const ids = ['first', 'second', 'third'];
  const filename = id => path.join(dir, id, 'book.json');
  const chapter = (index, status) => ({ index, title: 'Chapter', status, selected: true, progress: 1, words: 10 });
  const completed = { ...chapter(2, 'done'), durationMs: 1000, completedAt: Date.now() };
  const readBook = async id => JSON.parse(await fs.readFile(filename(id), 'utf8'));
  let release;
  const renderGate = new Promise(resolve => { release = resolve; });
  try {
    for (const id of ids) {
      await fs.mkdir(path.join(dir, id, 'text'), { recursive: true });
      await fs.writeFile(path.join(dir, id, 'text', '0.txt'), 'Synthetic test content.');
      const chapters = id === 'first' ? [chapter(0, 'queued'), chapter(1, 'working'), completed] : [chapter(0, 'idle')];
      await fs.writeFile(filename(id), JSON.stringify({ id, ownerId: 'same-browser', title: 'Fixture', createdAt: new Date().toISOString(), chapters }));
    }
    await fs.mkdir(path.join(dir, 'malformed'));
    await fs.writeFile(filename('malformed'), JSON.stringify({ id: 'malformed', chapters: [chapter(0, 'queued')] }));
    await library.loadLibrary();
    assert.equal(library.getBook('malformed'), undefined);
    const recovered = await readBook('first');
    assert.deepEqual(recovered.chapters.map(c => c.status), ['idle', 'idle', 'done']);
    assert.deepEqual(recovered.chapters[2], completed);
    assert.equal(library.converterQueueStatus([]).pendingBooks, 0);
    assert.equal(library.converterQueueStatus([]).chaptersFinishedLastHour, 1);

    // Hold a chapter at the renderer's second read while admission is tested.
    const originalReadFile = fs.readFile.bind(fs);
    const reads = new Set();
    t.mock.method(fs, 'readFile', async (file, ...options) => {
      if (String(file).endsWith('/text/0.txt')) {
        if (reads.has(file)) {
          await renderGate;
          throw new Error('Fixture rendering stopped');
        }
        reads.add(file);
      }
      return originalReadFile(file, ...options);
    });
    const results = await Promise.allSettled(ids.map(id =>
      library.startNarration(id, { voice: 'af_heart', speed: 1.2, chapters: [0] })));
    assert.equal(results.filter(r => r.status === 'fulfilled').length, 2);
    assert.match(results.find(r => r.status === 'rejected').reason.message, /already have 2 books narrating/);
    assert.equal(library.converterQueueStatus([]).pendingBooks, 2);
    for (const result of results.filter(r => r.status === 'fulfilled')) {
      assert.equal((await readBook(result.value.id)).speed, 1.2);
    }
  } finally {
    await Promise.all(ids.map(id => library.cancelNarration(id)));
    release();
    for (let i = 0; i < 100 && library.converterQueueStatus([]).pendingBooks; i++) await delay(10);
    assert.equal(library.converterQueueStatus([]).pendingBooks, 0);
    // Wait behind the renderer's final queued metadata write before deleting fixtures.
    await Promise.all(ids.map(id => library.cancelNarration(id)));
    await fs.rm(dir, { recursive: true, force: true });
  }
});
