import { bookUrl } from './catalog.js';

const normalize = (value) => String(value ?? '').normalize('NFKD').toLowerCase()
  .replace(/\p{M}/gu, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

function bookKey(title, author) {
  const name = normalize(title);
  const authorWords = normalize(author).split(' ').sort().join(' ');
  return name && authorWords ? JSON.stringify([name, authorWords]) : null;
}

export function summarizeConverterQueue(books, publishedBooks) {
  const titles = new Map();
  let pendingBooks = 0;
  let queuedChapters = 0;
  let workingChapters = 0;
  let completedBooks = 0;

  for (const book of books) {
    const queued = book.chapters.filter((chapter) => chapter.status === 'queued').length;
    const working = book.chapters.filter((chapter) => chapter.status === 'working').length;
    if (!queued && !working) {
      const selected = book.chapters.filter((chapter) => chapter.selected);
      if (selected.length && selected.every((chapter) => chapter.status === 'done')) completedBooks++;
      continue;
    }

    pendingBooks++;
    queuedChapters += queued;
    workingChapters += working;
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
    duplicateGroups: repeated.length,
    extraUploads: repeated.reduce((total, count) => total + count - 1, 0),
    catalogMatches };
}
