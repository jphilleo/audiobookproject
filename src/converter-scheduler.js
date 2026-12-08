// When a first chapter jumps ahead, give the next turn to the normal browser rotation.
export function converterTurn(queue, ownerOf, lastServed, previousTurnExpedited) {
  const seen = new Set();
  let fairIndex = 0, fairTime = Infinity;
  let firstIndex = -1, firstTime = Infinity;
  for (const [index, job] of queue.entries()) {
    const owner = ownerOf(job);
    const served = lastServed.get(owner) ?? 0;
    if (!seen.has(owner)) {
      seen.add(owner);
      if (served < fairTime) {
        fairIndex = index;
        fairTime = served;
      }
    }
    if (!previousTurnExpedited && job.firstChapter && served < firstTime) {
      firstIndex = index;
      firstTime = served;
    }
  }
  if (firstIndex !== -1 && firstIndex !== fairIndex) return { index: firstIndex, expedited: true };
  return { index: fairIndex, expedited: false };
}
