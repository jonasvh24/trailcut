import { Joiner, openVideo } from "./cutter.js";
import { loadDetector } from "./detector.js";
import { SAMPLE_INTERVAL, scanSettings, scanVideo } from "./scan.js";
import { buildSegments } from "./segments.js";

const $ = (id) => document.getElementById(id);

const views = { start: $("view-start"), progress: $("view-progress"), result: $("view-result") };
const SCAN_SHARE = 0.6; // of each file's slice of the progress bar; the rest is cutting
let chosen = [];
let run = null; // { cancelled } while footage is being processed
let detectorReady = null; // loaded once, reused for later batches
let resultUrl = null;

class Cancelled extends Error {}
class NothingReadable extends Error {}

function show(name, state) {
  for (const [key, el] of Object.entries(views)) el.hidden = key !== name;
  document.body.dataset.state = state;
}

function clock(seconds) {
  const s = Math.max(0, Math.round(seconds));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
  const mm = h ? String(m).padStart(2, "0") : String(m);
  return (h ? h + ":" : "") + mm + ":" + String(r).padStart(2, "0");
}

function span(seconds) {
  const s = Math.round(seconds);
  if (s < 60) return s + "s";
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
  return h ? `${h}h ${String(m).padStart(2, "0")}m` : `${m}m ${String(r).padStart(2, "0")}s`;
}

function bytes(n) {
  if (n >= 1e9) return (n / 1e9).toFixed(1) + " GB";
  if (n >= 1e6) return (n / 1e6).toFixed(0) + " MB";
  return Math.max(1, Math.round(n / 1e3)) + " KB";
}

const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
const byName = (a, b) => a.name.localeCompare(b.name, undefined, { numeric: true });

// ---- choosing files -------------------------------------------------------

function addFiles(list) {
  for (const file of list) {
    if (!chosen.some((f) => f.name === file.name && f.size === file.size)) chosen.push(file);
  }
  chosen.sort(byName);
  startError("");
  renderChosen();
}

function renderChosen() {
  const list = $("chosen");
  list.replaceChildren();
  chosen.forEach((file, i) => {
    const li = document.createElement("li");
    const name = document.createElement("span");
    name.className = "name";
    name.textContent = file.name;
    const size = document.createElement("span");
    size.className = "size";
    size.textContent = bytes(file.size);
    const remove = document.createElement("button");
    remove.type = "button";
    remove.textContent = "×";
    remove.setAttribute("aria-label", `Remove ${file.name}`);
    remove.onclick = () => { chosen.splice(i, 1); renderChosen(); };
    li.append(name, size, remove);
    list.append(li);
  });
  $("go").disabled = chosen.length === 0;
}

function startError(text) {
  $("start-error").textContent = text;
  $("start-error").hidden = !text;
}

const drop = $("drop");
$("picker").onchange = (e) => { addFiles(e.target.files); e.target.value = ""; };
drop.onkeydown = (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); $("picker").click(); } };
for (const type of ["dragenter", "dragover"]) {
  drop.addEventListener(type, (e) => { e.preventDefault(); drop.classList.add("over"); });
}
for (const type of ["dragleave", "drop"]) {
  drop.addEventListener(type, (e) => { e.preventDefault(); drop.classList.remove("over"); });
}
drop.addEventListener("drop", (e) => addFiles(e.dataTransfer.files));
// A file dropped beside the drop zone should not navigate away from the page.
window.addEventListener("dragover", (e) => e.preventDefault());
window.addEventListener("drop", (e) => e.preventDefault());

$("go").onclick = () => process(chosen.slice());

$("sample").onclick = async () => {
  startError("");
  try {
    const response = await fetch("sample/sample.mp4");
    if (!response.ok) throw new Error(`The sample clip could not be loaded (${response.status})`);
    process([new File([await response.blob()], "sample.mp4", { type: "video/mp4" })]);
  } catch (err) {
    startError(err.message);
  }
};

// ---- processing -----------------------------------------------------------

function setProgress(title, percent, message, found) {
  $("progress-title").textContent = title;
  $("bar-fill").style.width = Math.min(100, percent).toFixed(1) + "%";
  $("bar-fill").parentElement.setAttribute("aria-valuenow", Math.round(percent));
  $("progress-message").textContent = message || "";
  $("progress-found").textContent = found || "";
}

// The detector, or null plus the reason animal detection is unavailable.
function getDetector() {
  detectorReady ??= loadDetector().then(
    (detector) => ({ detector, note: detector.backend === "wasm"
      ? "This browser has no WebGPU, so detection ran in a slower, less sharp-eyed mode and may miss small or distant animals. A current Chrome, Edge or Safari does better."
      : "" }),
    (err) => {
      detectorReady = null; // allow a retry next time
      return { detector: null, note: `The animal detection model could not be loaded, so this run kept anything that moved. (${err.message})` };
    },
  );
  return detectorReady;
}

async function process(files) {
  const current = run = { cancelled: false };
  const isCancelled = () => current.cancelled;
  const check = () => { if (current.cancelled) throw new Cancelled(); };
  const videos = [];
  let joiner = null;

  show("progress", "working");
  setProgress("Getting ready", 0, "Opening the footage");
  try {
    const warnings = [];
    for (const file of files.sort(byName)) {
      try {
        videos.push(await openVideo(file));
      } catch (err) {
        warnings.push(`Skipped ${file.name}: ${err.message}.`);
      }
      check();
    }
    if (!videos.length) throw new NothingReadable(warnings.join(" ") || "No footage to look at.");

    setProgress("Getting ready", 0, "Loading the animal detection model (about 10 MB, first time only)");
    const { detector, note } = await getDetector();
    check();

    const settings = scanSettings(Number($("sensitivity").value), $("keep-people").checked);
    const padBefore = Number($("pad-before").value) || 0;
    const padAfter = Number($("pad-after").value) || 0;
    const withAudio = videos.some((v) => v.audioTrack);
    const total = videos.reduce((sum, v) => sum + v.duration, 0);
    const segments = [];
    let done = 0; // seconds of source footage fully handled

    for (const [i, video] of videos.entries()) {
      const label = videos.length > 1 ? `${video.name} (${i + 1} of ${videos.length})` : video.name;
      const found = () => segments.length
        ? `${plural(segments.length, "clip")} found so far, ${span(joiner.length)}`
        : "";

      const hits = await scanVideo(video, detector, settings, {
        isCancelled,
        onProgress: (f) => setProgress("Looking for animals", (100 * (done + video.duration * SCAN_SHARE * f)) / total, label, found()),
      });
      check();

      const kept = buildSegments(hits, video.duration, { sampleInterval: SAMPLE_INTERVAL, padBefore, padAfter });
      for (const [k, segment] of kept.entries()) {
        joiner ??= await Joiner.create(video, withAudio);
        const outStart = joiner.length;
        await joiner.addSegment(video, segment.start, segment.end, {
          isCancelled,
          onProgress: (f) => setProgress(
            "Cutting clips",
            (100 * (done + video.duration * (SCAN_SHARE + ((1 - SCAN_SHARE) * (k + f)) / kept.length))) / total,
            label, found(),
          ),
        });
        check();
        segments.push({ file: video.name, start: segment.start, end: segment.end, outStart });
      }
      done += video.duration;
    }

    const notes = [note, ...warnings].filter(Boolean);
    const files_ = videos.map((v) => ({ name: v.name, duration: v.duration }));
    if (!joiner) return showEmpty(notes, total);

    setProgress("Finishing", 100, "Joining the clips");
    const kept = joiner.length;
    const blob = await joiner.finish();
    joiner = null;
    check();
    showResult({ blob, segments, files: files_, total, kept, notes });
  } catch (err) {
    if (joiner) await joiner.cancel();
    if (err instanceof Cancelled) return;
    if (!(err instanceof NothingReadable)) console.error(err);
    showFailure(err.message || String(err));
  } finally {
    for (const video of videos) video.input.dispose();
    if (run === current) run = null;
  }
}

$("cancel").onclick = () => {
  if (run) run.cancelled = true;
  run = null;
  show("start", "idle");
};

window.addEventListener("beforeunload", (e) => { if (run) e.preventDefault(); });

// ---- result ---------------------------------------------------------------

function showNotes(notes) {
  $("notice").textContent = notes.join(" ");
  $("notice").hidden = notes.length === 0;
}

function showEmpty(notes, total) {
  showNotes(notes);
  $("result-done").hidden = true;
  $("result-empty").hidden = false;
  $("empty-title").textContent = "No animals found";
  $("empty-detail").textContent =
    `Checked ${span(total)} of footage and found nothing to keep. ` +
    "Raising the sensitivity may catch small or distant animals.";
  show("result", "empty");
}

function showFailure(message) {
  showNotes([]);
  $("result-done").hidden = true;
  $("result-empty").hidden = false;
  $("empty-title").textContent = "Something went wrong";
  $("empty-detail").textContent = message;
  show("result", "error");
}

function showResult({ blob, segments, files, total, kept, notes }) {
  showNotes(notes);
  $("result-done").hidden = false;
  $("result-empty").hidden = true;

  $("summary").textContent = `Kept ${span(kept)} of ${span(total)} in ${plural(segments.length, "clip")}`;
  resultUrl = URL.createObjectURL(blob);
  const player = $("player");
  player.src = resultUrl;
  const download = $("download");
  download.href = resultUrl;
  download.download = `animals-${new Date().toLocaleDateString("sv")}.mp4`;
  download.textContent = `Download video (${bytes(blob.size)})`;

  // Timeline: where the kept parts sit within all the original footage.
  const offsets = {};
  let offset = 0;
  for (const file of files) { offsets[file.name] = offset; offset += file.duration; }
  const timeline = $("timeline");
  timeline.replaceChildren();
  for (const seg of segments) {
    const mark = document.createElement("i");
    mark.style.left = (100 * (offsets[seg.file] + seg.start)) / total + "%";
    mark.style.width = (100 * (seg.end - seg.start)) / total + "%";
    timeline.append(mark);
  }

  $("clips-title").textContent = plural(segments.length, "clip");
  const clips = $("clips");
  clips.replaceChildren();
  for (const seg of segments) {
    const li = document.createElement("li");
    const button = document.createElement("button");
    button.type = "button";
    button.title = "Play this clip";
    const at = document.createElement("span");
    at.className = "at";
    at.textContent = clock(seg.outStart);
    const source = document.createElement("span");
    source.className = "src";
    source.textContent = seg.file;
    const range = document.createElement("span");
    range.className = "range";
    range.textContent = `${clock(seg.start)} to ${clock(seg.end)}`;
    button.append(at, source, range);
    button.onclick = () => { player.currentTime = seg.outStart; player.play(); };
    li.append(button);
    clips.append(li);
  }
  show("result", "done");
}

function startOver() {
  const player = $("player");
  player.pause();
  player.removeAttribute("src");
  player.load();
  if (resultUrl) URL.revokeObjectURL(resultUrl);
  resultUrl = null;
  chosen = [];
  renderChosen();
  startError("");
  show("start", "idle");
}
$("again").onclick = startOver;
$("again-empty").onclick = startOver;
