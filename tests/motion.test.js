import assert from "node:assert/strict";
import { test } from "node:test";

import { MotionGate } from "../js/motion.js";

const W = 40, H = 30;

// A flat gray frame with an optional bright square.
function frame(level, square) {
  const rgba = new Uint8ClampedArray(W * H * 4);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const inside = square && x >= square.x && x < square.x + square.size && y >= square.y && y < square.y + square.size;
      rgba.fill(inside ? 255 : level, (y * W + x) * 4, (y * W + x) * 4 + 3);
    }
  }
  return rgba;
}

test("the first frame and an unchanged scene report no motion", () => {
  const gate = new MotionGate();
  assert.equal(gate.changed(frame(90), W, H), 0);
  assert.equal(gate.changed(frame(90), W, H), 0);
});

test("small brightness flicker is not motion", () => {
  const gate = new MotionGate();
  gate.changed(frame(90), W, H);
  assert.equal(gate.changed(frame(100), W, H), 0);
});

test("an object entering the scene is motion, roughly its share of the frame", () => {
  const gate = new MotionGate();
  gate.changed(frame(90), W, H);
  const moved = gate.changed(frame(90, { x: 10, y: 10, size: 10 }), W, H);
  assert.ok(moved > 0.05 && moved < 0.15, `got ${moved}`);
});

test("a whole-frame light change reads as a global change", () => {
  const gate = new MotionGate();
  gate.changed(frame(40), W, H);
  assert.equal(gate.changed(frame(200), W, H), 1);
});

test("something that stays put fades into the background", () => {
  const gate = new MotionGate();
  gate.changed(frame(90), W, H);
  const still = frame(90, { x: 10, y: 10, size: 10 });
  let moved = 1;
  for (let i = 0; i < 80; i++) moved = gate.changed(still, W, H);
  assert.equal(moved, 0);
});
