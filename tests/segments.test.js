import assert from "node:assert/strict";
import { test } from "node:test";

import { needed, scanSettings } from "../js/scan.js";
import { buildSegments } from "../js/segments.js";

const seg = (start, end) => ({ start, end });

test("no hits gives no segments", () => {
  assert.deepEqual(buildSegments([], 60), []);
});

test("a single hit is padded", () => {
  assert.deepEqual(buildSegments([10], 60), [seg(8, 13.25)]);
});

test("padding is clamped to the video", () => {
  assert.deepEqual(buildSegments([0.5, 59.8], 60, { mergeGap: 0 }), [seg(0, 3.75), seg(57.8, 60)]);
});

test("nearby hits merge and distant ones do not", () => {
  assert.deepEqual(buildSegments([10, 10.5, 11, 40], 60), [seg(8, 14.25), seg(38, 43.25)]);
});

test("a gap exactly at the merge limit joins", () => {
  // first ends at 13.25; second starts at 17.25 -> gap of exactly 4 s
  assert.deepEqual(buildSegments([10, 19.25], 60), [seg(8, 22.5)]);
});

test("unsorted hits are handled and the input is left alone", () => {
  const hits = [40, 10];
  assert.deepEqual(buildSegments(hits, 60), [seg(8, 13.25), seg(38, 43.25)]);
  assert.deepEqual(hits, [40, 10]);
});

test("short segments are dropped", () => {
  assert.deepEqual(buildSegments([10], 60, { padBefore: 0, padAfter: 0 }), []);
});

test("custom padding", () => {
  assert.deepEqual(buildSegments([10], 60, { padBefore: 5, padAfter: 0 }), [seg(5, 10.25)]);
});

test("a video with no length gives nothing", () => {
  assert.deepEqual(buildSegments([1], 0), []);
  assert.deepEqual(buildSegments([1], NaN), []);
});

test("a box needs a high score unless something moved inside it lately", () => {
  const settings = scanSettings(0.5, false);
  const box = { x: 0.5, y: 0.5, w: 0.1, h: 0.1 };
  const gate = (moved) => ({ movedIn: () => moved });
  assert.equal(needed(box, 30, settings, gate(0.5)), settings.moving);
  assert.equal(needed(box, 30, settings, gate(0)), settings.certain);
  assert.ok(settings.moving < settings.certain);
});
