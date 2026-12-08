import { bookUrl } from './catalog.js';

const normalize = (value) => String(value ?? '').normalize('NFKD').toLowerCase()
  .replace(/\p{M}/gu, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

function bookKey(title, author) {
  const name = normalize(title);
  const authorWords = normalize(author).split(' ').sort().join(' ');
  return name && authorWords ? JSON.stringify([name, authorWords]) : null;
}

export function summarizeConverterQueue(books, publishedBooks, now = Date.now()) {
  const titles = new Map();
  const wordsByBrowser = new Map();
  let pendingBooks = 0;
  let queuedChapters = 0;
  let workingChapters = 0;
  let completedBooks = 0;
  let chaptersFinishedLastHour = 0;
  let queuedWords = 0;
  let largestBrowserWords = 0;

  for (const book of books) {
    const waiting = book.chapters.filter((chapter) => chapter.status === 'queued');
    const working = book.chapters.filter((chapter) => chapter.status === 'working').length;
    chaptersFinishedLastHour += book.chapters.filter(({status, completedAt}) =>
      status === 'done' && Number.isFinite(completedAt) && completedAt > now - 3600000 && completedAt <= now).length;
    if (!waiting.length && !working) {
      const selected = book.chapters.filter((chapter) => chapter.selected);
      if (selected.length && selected.every((chapter) => chapter.status === 'done')) completedBooks++;
      continue;
    }

    pendingBooks++;
    queuedChapters += waiting.length;
    workingChapters += working;
    const words = waiting.reduce((total, chapter) => total + (chapter.words > 0 && Number.isFinite(chapter.words) ? chapter.words : 0), 0);
    queuedWords += words;
    if (book.ownerId && words) {
      const browserWords = (wordsByBrowser.get(book.ownerId) ?? 0) + words;
      wordsByBrowser.set(book.ownerId, browserWords);
      largestBrowserWords = Math.max(largestBrowserWords, browserWords);
    }
    const key = bookKey(book.title, book.author);
    if (key) titles.set(key, (titles.get(key) ?? 0) + 1);
  }

  const repeated = [...titles.values()].filter((count) => count > 1);
  const catalogMatches = publishedBooks.flatMap((book) => {
    const keys = new Set([bookKey(book.title, book.author), bookKey(book.shortTitle, book.author)]);
    const uploads = [...keys].reduce((total, key) => total + (titles.get(key) ?? 0), 0);
    return uploads ? [{ title: book.title, url: bookUrl(book), uploads, ready: Boolean(book.ready) }] : [];
  }).sort((a, b) => b.uploads - a.uploads || a.title.localeCompare(b.title));

  return { pendingBooks, queuedChapters, workingChapters, completedBooks,
    chaptersFinishedLastHour,
    largestBrowserQueueShare: largestBrowserWords ? largestBrowserWords / queuedWords : null,
    duplicateGroups: repeated.length,
    extraUploads: repeated.reduce((total, count) => total + count - 1, 0),
    catalogMatches };
}
