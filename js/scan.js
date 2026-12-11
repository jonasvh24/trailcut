// One pass over a video: motion gate first, animal detector where it matters.

import { GLOBAL_CHANGE, MotionGate, SCAN_WIDTH } from "./motion.js";

export const SAMPLE_INTERVAL = 0.25; // seconds between looked-at frames
// Trail cams start recording with the animal already in frame, and a grazing
// animal barely moves, so motion alone must not decide when the model runs.
const HEARTBEAT_SAMPLES = 8; // run the model at least this often regardless of motion
const HOLD_SAMPLES = 8; // keep running the model this long after the last sighting
// Something that moves needs less resemblance to an animal to count than
// something that sits still: stumps and branch stubs score up to ~0.7 for
// minutes on end, while a fast animal is blurred and scores 0.2-0.4. So a
// candidate box only gets the low bar if pixels inside it changed recently.
const MOVING_DISCOUNT = 0.5;
const RECENT = 3; // seconds a box counts as "moved" after motion inside it
const BOX_MOVED = 0.05; // share of a box's pixels that must have changed
// A box with no motion inside needs a high score. A camera that starts with
// the animal already in frame still catches it once it moves (or scores high).
const CERTAIN_EXTRA = 0.35;

// sensitivity: 0 = strict, 1 = keep anything that might be an animal.
export function scanSettings(sensitivity, keepPeople) {
  const base = 0.6 - 0.4 * sensitivity;
  return {
    moving: base * MOVING_DISCOUNT,
    certain: Math.min(0.9, base + CERTAIN_EXTRA),
    motionFraction: 0.004 - 0.0035 * sensitivity,
    wanted: keepPeople ? ["animal", "person", "vehicle"] : ["animal"],
  };
}

// The bar a candidate box has to clear at time t.
export function needed(box, t, settings, gate) {
  if (gate.movedIn(box, t - RECENT) >= BOX_MOVED) return settings.moving;
  return settings.certain;
}

// Returns times (seconds from the start of the video) of sampled frames that
// show something worth keeping. With no detector this falls back to motion only.
export async function scanVideo(video, detector, settings, { onProgress = () => {}, isCancelled = () => false } = {}) {
  const { firstTimestamp, duration, width, height } = video;
  const size = detector
    ? detector.frameSize(width, height)
    : { width: SCAN_WIDTH, height: Math.max(1, Math.round((SCAN_WIDTH * height) / width)) };

  const smallHeight = Math.max(1, Math.round((SCAN_WIDTH * height) / width));
  const small = new OffscreenCanvas(SCAN_WIDTH, smallHeight);
  const smallContext = small.getContext("2d", { willReadFrequently: true });

  function* times() {
    for (let t = 0; t < duration; t += SAMPLE_INTERVAL) yield firstTimestamp + t;
  }

  const gate = new MotionGate();
  const hits = [];
  let sinceHit = HOLD_SAMPLES + 1;
  let sample = 0;
  let t = -SAMPLE_INTERVAL;

  for await (const frame of video.frames(times(), size)) {
    if (isCancelled()) break;
    t += SAMPLE_INTERVAL;
    if (!frame) continue;

    smallContext.drawImage(frame.canvas, 0, 0, SCAN_WIDTH, smallHeight);
    const moved = gate.changed(smallContext.getImageData(0, 0, SCAN_WIDTH, smallHeight).data, SCAN_WIDTH, smallHeight, t);

    let hit;
    if (!detector) {
      hit = moved >= settings.motionFraction && moved <= GLOBAL_CHANGE;
    } else if (moved >= settings.motionFraction || sinceHit <= HOLD_SAMPLES || sample % HEARTBEAT_SAMPLES === 0) {
      const boxes = await detector.detections(frame.canvas, settings.moving);
      hit = boxes.some((box) => settings.wanted.includes(box.category) && box.score >= needed(box, t, settings, gate));
    } else {
      hit = false;
    }

    if (hit) { hits.push(t); sinceHit = 0; } else sinceHit++;
    sample++;
    onProgress(Math.min(1, t / duration));
  }
  return hits;
}
