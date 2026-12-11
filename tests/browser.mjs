// End-to-end check in real Chrome: runs the page against real trail-cam clips.
// Footage goes in tests/footage/ (not in the repo). Set TRAILCUT_URL to test a
// deployed copy instead of the local files.
import assert from "node:assert/strict";
import { statSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { chromium } from "playwright";

import { serve } from "./serve.mjs";

const footage = (name) => fileURLToPath(new URL(`footage/${name}`, import.meta.url));
const server = process.env.TRAILCUT_URL ? null : await serve();
const url = process.env.TRAILCUT_URL ?? `http://127.0.0.1:${server.address().port}/`;

const browser = await chromium.launch({
  channel: "chrome",
  headless: !process.env.HEADED,
  args: ["--enable-unsafe-webgpu", "--enable-features=Vulkan"],
});
const page = await browser.newPage();
const problems = [];
page.on("pageerror", (err) => problems.push(`pageerror: ${err.message}`));
page.on("console", (msg) => { if (msg.type() === "error") problems.push(`console: ${msg.text()}`); });

async function finished(timeout = 600_000) {
  await page.waitForFunction(() => ["done", "empty", "error"].includes(document.body.dataset.state), null, { timeout });
  return page.evaluate(async () => {
    const player = document.getElementById("player");
    const state = document.body.dataset.state;
    if (state === "done" && !(player.duration > 0)) {
      await new Promise((resolve, reject) => { player.onloadedmetadata = resolve; player.onerror = () => reject(new Error("result does not play")); });
    }
    return {
      state,
      summary: document.getElementById("summary").textContent,
      notice: document.getElementById("notice").hidden ? "" : document.getElementById("notice").textContent,
      detail: document.getElementById("empty-detail").textContent,
      clips: [...document.querySelectorAll("#clips li")].map((li) => li.textContent),
      duration: state === "done" ? player.duration : 0,
      size: state === "done" ? [player.videoWidth, player.videoHeight] : null,
    };
  });
}

async function step(name, fn) {
  const started = Date.now();
  await fn();
  console.log(`ok  ${name} (${((Date.now() - started) / 1000).toFixed(1)}s)`);
}

try {
  await page.goto(url);
  console.log("WebGPU:", await page.evaluate(async () => !!(navigator.gpu && (await navigator.gpu.requestAdapter()))));

  await step("sample clip: the empty stretch is cut, the result plays and downloads", async () => {
    await page.click("#sample");
    const result = await finished();
    console.log("   ", result.summary, result.clips, result.notice);
    assert.equal(result.state, "done", result.detail);
    assert.ok(result.duration > 12 && result.duration < 24, `result is ${result.duration}s of a 38s sample`);
    assert.equal(result.clips.length, 2);
    assert.deepEqual(result.size, [960, 540]);

    const [download] = await Promise.all([page.waitForEvent("download"), page.click("#download")]);
    assert.match(download.suggestedFilename(), /^animals-\d{4}-\d{2}-\d{2}\.mp4$/);
    assert.ok(statSync(await download.path()).size > 100_000);
    if (process.env.SAVE_RESULT) await download.saveAs(process.env.SAVE_RESULT);
    await page.click("#again");
  });

  await step("several cameras, mixed sizes, one without sound, one unreadable file", async () => {
    await page.setInputFiles("#picker", ["cam3-lynx.webm", "cam1-weasel.webm", "broken.mp4", "cam2-ringtail.webm"].map(footage));
    await page.click("#go");
    const result = await finished();
    console.log("   ", result.summary, result.clips, result.notice);
    assert.equal(result.state, "done", result.detail);
    assert.match(result.notice, /Skipped broken\.mp4/);
    // Clips come out in file-name order, and every camera contributed.
    const order = result.clips.map((c) => c.match(/cam\d/)[0]);
    assert.deepEqual(order, [...order].sort());
    assert.deepEqual([...new Set(order)], ["cam1", "cam2", "cam3"]);
    // The ringtail leaves at ~24s; the empty IR tail after it must not be kept.
    const ringtailEnd = result.clips.filter((c) => c.includes("cam2")).map((c) => c.match(/to (\d+):(\d+)$/)).map((m) => m[1] * 60 + Number(m[2]));
    assert.ok(Math.max(...ringtailEnd) <= 28, `ringtail kept until ${Math.max(...ringtailEnd)}s`);
    assert.deepEqual(result.size, [1280, 720]); // the first clip sets the picture size
    const kept = result.summary.match(/Kept (?:(\d+)m )?(\d+)s/);
    assert.ok(Math.abs(result.duration - (Number(kept[1] ?? 0) * 60 + Number(kept[2]))) < 1.5, `${result.duration} vs ${result.summary}`);
    await page.click("#again");
  });

  await step("trail-cam AVI: Motion-JPEG with ADPCM, PCM or no sound; frames without Huffman tables; H.264 AVI refused", async () => {
    await page.setInputFiles("#picker", ["avi-weasel-adpcm.avi", "avi-ringtail-nodht.avi", "avi-lynx-pcm.avi", "h264.avi"].map(footage));
    await page.click("#go");
    const result = await finished();
    console.log("   ", result.summary, result.clips, result.notice);
    assert.equal(result.state, "done", result.detail);
    assert.match(result.notice, /Skipped h264\.avi: .*Motion-JPEG/);
    assert.deepEqual([...new Set(result.clips.map((c) => c.match(/avi-(\w+)/)[1]))], ["lynx", "ringtail", "weasel"]);
    const ringtailEnd = result.clips.filter((c) => c.includes("ringtail")).map((c) => c.match(/to (\d+):(\d+)$/)).map((m) => m[1] * 60 + Number(m[2]));
    assert.ok(Math.max(...ringtailEnd) <= 28, `ringtail kept until ${Math.max(...ringtailEnd)}s`);
    assert.deepEqual(result.size, [1920, 1080]); // lynx sorts first
    const kept = result.summary.match(/Kept (?:(\d+)m )?(\d+)s/);
    assert.ok(Math.abs(result.duration - (Number(kept[1] ?? 0) * 60 + Number(kept[2]))) < 1.5, `${result.duration} vs ${result.summary}`);
    if (process.env.SAVE_AVI_RESULT) {
      const [download] = await Promise.all([page.waitForEvent("download"), page.click("#download")]);
      await download.saveAs(process.env.SAVE_AVI_RESULT);
    }
    await page.click("#again");
    await page.setInputFiles("#picker", footage("avi-empty.avi"));
    await page.click("#go");
    assert.equal((await finished()).state, "empty");
    await page.click("#again-empty");
  });

  await step("footage with no animal produces no video", async () => {
    // Stumps that look like animals (MegaDetector scores them up to ~0.7) but never move.
    await page.setInputFiles("#picker", [footage("empty.mp4"), footage("stumps.webm")]);
    await page.click("#go");
    const result = await finished();
    assert.equal(result.state, "empty", result.detail || result.summary);
    await page.click("#again-empty");
  });

  await step("only unreadable files gives a clear error", async () => {
    await page.setInputFiles("#picker", footage("broken.mp4"));
    await page.click("#go");
    const result = await finished();
    assert.equal(result.state, "error");
    assert.match(result.detail, /broken\.mp4/);
  });

  assert.deepEqual(problems, []);
  console.log("all browser checks passed");
} finally {
  if (problems.length) console.log(problems.join("\n"));
  await browser.close();
  server?.close();
}
