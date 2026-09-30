// Turn detection timestamps into padded, merged time ranges. Pure logic.

// Each hit is the timestamp of a sampled frame that showed an animal. A hit
// stands for the stretch until the next sample, so it covers
// [t - padBefore, t + sampleInterval + padAfter], clamped to the video.
// Ranges closer than mergeGap are joined; ranges under minLength are dropped.
export function buildSegments(hits, duration, {
  sampleInterval = 0.25,
  padBefore = 2,
  padAfter = 3,
  mergeGap = 4,
  minLength = 1,
} = {}) {
  if (!(duration > 0)) return [];

  const merged = [];
  for (const t of [...hits].sort((a, b) => a - b)) {
    const start = Math.max(0, t - padBefore);
    const end = Math.min(duration, t + sampleInterval + padAfter);
    if (end <= start) continue;
    const last = merged[merged.length - 1];
    if (last && start - last.end <= mergeGap) last.end = Math.max(last.end, end);
    else merged.push({ start, end });
  }
  return merged.filter((s) => s.end - s.start >= minLength);
}
