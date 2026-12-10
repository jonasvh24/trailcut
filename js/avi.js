// AVI reader for trail cams. Browsers cannot open AVI, but trail cams almost
// always record Motion-JPEG into it: every frame is a plain JPEG, which the
// browser decodes as an image. Sound: PCM or IMA ADPCM; anything else is dropped.
// Gives the same interface as a Mediabunny-backed video (see openVideo).

import { AudioSample, VideoSample } from "../vendor/mediabunny.min.mjs";

const WINDOW = 4 << 20; // bytes read from disk at a time
// Standard JPEG Huffman tables (ITU T.81 K.3). Many MJPEG cameras leave them
// out of every frame and not every browser fills them in.
const STANDARD_DHT = Uint8Array.from(atob(
  "/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6",
), (c) => c.charCodeAt(0));

const fourcc = (b, at) => String.fromCharCode(b[at], b[at + 1], b[at + 2], b[at + 3]);
const u16 = (b, at) => b[at] | (b[at + 1] << 8);
const u32 = (b, at) => (b[at] | (b[at + 1] << 8) | (b[at + 2] << 16) | (b[at + 3] << 24)) >>> 0;

export async function isAvi(file) {
  const b = new Uint8Array(await file.slice(0, 12).arrayBuffer());
  return b.length === 12 && fourcc(b, 0) === "RIFF" && fourcc(b, 8) === "AVI ";
}

// Reads byte ranges of a file through one cached window.
class Reader {
  #file;
  #start = 0;
  #buffer = new Uint8Array(0);
  constructor(file) { this.#file = file; }

  async bytes(at, length) {
    if (at < this.#start || at + length > this.#start + this.#buffer.length) {
      const buffer = new Uint8Array(await this.#file.slice(at, at + Math.max(length, WINDOW)).arrayBuffer());
      this.#start = at; // set together after the await: video and audio read concurrently
      this.#buffer = buffer;
    }
    return this.#buffer.subarray(at - this.#start, at - this.#start + length);
  }
}

// Walk the RIFF tree once: stream headers, plus where every frame and sound
// chunk sits. Walking the data instead of trusting idx1 also copes with files
// a camera never finished writing, and with OpenDML (AVIX) files over 1 GB.
async function readStructure(reader, size) {
  let headers = null;
  const chunks = {}; // stream number -> [{ at, length }]
  async function walk(from, to, inMovi) {
    for (let at = from; at + 8 <= to;) {
      const head = await reader.bytes(at, 12);
      const id = fourcc(head, 0);
      const length = u32(head, 4);
      if (id === "RIFF" || id === "LIST") {
        const kind = fourcc(head, 8);
        if (kind === "hdrl") headers ??= (await reader.bytes(at + 12, length - 4)).slice();
        else await walk(at + 12, Math.min(to, at + 8 + length), inMovi || kind === "movi");
      } else if (inMovi && /^\d\d(dc|db|wb)$/.test(id)) {
        if (at + 8 + length > size) break; // cut-off last chunk
        (chunks[Number(id.slice(0, 2))] ??= []).push({ at: at + 8, length });
      }
      at += 8 + length + (length & 1);
    }
  }
  await walk(0, size, false);
  if (!headers) throw new Error("this AVI file has no stream headers");

  const streams = [];
  const microSecPerFrame = [];
  forEachChunk(headers, 0, headers.length, (id, at, length) => {
    if (id === "avih") microSecPerFrame.push(u32(headers, at));
    if (id !== "LIST" || fourcc(headers, at) !== "strl") return;
    const stream = { chunks: chunks[streams.length] ?? [] };
    forEachChunk(headers, at + 4, at + length, (id, at, length) => {
      if (id === "strh") Object.assign(stream, { type: fourcc(headers, at), handler: fourcc(headers, at + 4), scale: u32(headers, at + 20), rate: u32(headers, at + 24) });
      if (id === "strf") stream.format = headers.slice(at, at + length);
    });
    streams.push(stream);
  });
  return { streams, microSecPerFrame: microSecPerFrame[0] };
}

function forEachChunk(b, from, to, fn) {
  for (let at = from; at + 8 <= to;) {
    const length = u32(b, at + 4);
    fn(fourcc(b, at), at + 8, length);
    at += 8 + length + (length & 1);
  }
}

// Insert the standard Huffman tables when a frame has none.
export function withHuffmanTables(jpeg) {
  for (let at = 2; at + 4 <= jpeg.length && jpeg[at] === 0xff;) {
    const marker = jpeg[at + 1];
    if (marker === 0xc4) return jpeg;
    if (marker === 0xda) break;
    at += 2 + ((jpeg[at + 2] << 8) | jpeg[at + 3]);
  }
  const out = new Uint8Array(jpeg.length + STANDARD_DHT.length);
  out.set(jpeg.subarray(0, 2));
  out.set(STANDARD_DHT, 2);
  out.set(jpeg.subarray(2), 2 + STANDARD_DHT.length);
  return out;
}

const IMA_STEPS = [7, 8, 9, 10, 11, 12, 13, 14, 16, 17, 19, 21, 23, 25, 28, 31, 34, 37, 41, 45, 50, 55, 60, 66, 73, 80, 88, 97, 107, 118, 130, 143, 157, 173, 190, 209, 230, 253, 279, 307, 337, 371, 408, 449, 494, 544, 598, 658, 724, 796, 876, 963, 1060, 1166, 1282, 1411, 1552, 1707, 1878, 2066, 2272, 2499, 2749, 3024, 3327, 3660, 4026, 4428, 4871, 5358, 5894, 6484, 7132, 7845, 8630, 9493, 10442, 11487, 12635, 13899, 15289, 16818, 18500, 20350, 22385, 24623, 27086, 29794, 32767];
const IMA_INDEX = [-1, -1, -1, -1, 2, 4, 6, 8];

// IMA ADPCM (WAV flavour) blocks to interleaved float samples.
export function decodeImaAdpcm(data, channels, blockAlign, samplesPerBlock) {
  const blocks = Math.floor(data.length / blockAlign);
  const out = new Float32Array(blocks * samplesPerBlock * channels);
  for (let b = 0; b < blocks; b++) {
    const block = b * blockAlign;
    const base = b * samplesPerBlock * channels;
    for (let c = 0; c < channels; c++) {
      let predictor = (data[block + 4 * c] | (data[block + 4 * c + 1] << 8)) << 16 >> 16;
      let index = Math.min(88, data[block + 4 * c + 2]);
      out[base + c] = predictor / 32768;
      // After the headers, each channel takes turns with 4 bytes (8 samples).
      for (let s = 1; s < samplesPerBlock; s++) {
        const group = Math.floor((s - 1) / 8), within = (s - 1) % 8;
        const byte = data[block + 4 * channels + (group * channels + c) * 4 + (within >> 1)];
        const nibble = within & 1 ? byte >> 4 : byte & 15;
        const step = IMA_STEPS[index];
        let diff = step >> 3;
        if (nibble & 4) diff += step;
        if (nibble & 2) diff += step >> 1;
        if (nibble & 1) diff += step >> 2;
        predictor = Math.max(-32768, Math.min(32767, nibble & 8 ? predictor - diff : predictor + diff));
        index = Math.max(0, Math.min(88, index + IMA_INDEX[nibble & 7]));
        out[base + s * channels + c] = predictor / 32768;
      }
    }
  }
  return out;
}

// Sound format -> { channels, sampleRate, frames(length), decode(bytes) }, or null.
function audioCodec(format) {
  if (!format || format.length < 16) return null;
  const tag = u16(format, 0), channels = u16(format, 2), sampleRate = u32(format, 4);
  const blockAlign = u16(format, 12), bits = u16(format, 14);
  if (!channels || !sampleRate || !blockAlign) return null;
  if (tag === 1 && bits === 16) {
    return { channels, sampleRate, frames: (n) => Math.floor(n / blockAlign), decode: (d) => Float32Array.from(new Int16Array(d.slice(0, d.length & ~1).buffer), (v) => v / 32768) };
  }
  if (tag === 1 && bits === 8) {
    return { channels, sampleRate, frames: (n) => Math.floor(n / blockAlign), decode: (d) => Float32Array.from(d, (v) => (v - 128) / 128) };
  }
  if (tag === 0x11 && bits === 4) {
    const perBlock = format.length >= 20 ? u16(format, 18) : ((blockAlign - 4 * channels) * 2) / channels + 1;
    return { channels, sampleRate, frames: (n) => Math.floor(n / blockAlign) * perBlock, decode: (d) => decodeImaAdpcm(d, channels, blockAlign, perBlock) };
  }
  return null;
}

export async function openAvi(file) {
  const reader = new Reader(file);
  const { streams, microSecPerFrame } = await readStructure(reader, file.size);

  const video = streams.find((s) => s.type === "vids");
  if (!video?.format) throw new Error("no video found in this file");
  const frames = video.chunks;
  const firstFrame = frames.find((f) => f.length > 0);
  if (!firstFrame) throw new Error("the video is empty");
  const start = await reader.bytes(firstFrame.at, 2);
  if (start[0] !== 0xff || start[1] !== 0xd8) {
    throw new Error(`this AVI holds ${video.handler.trim() || "unknown"} video, which a browser cannot read; only Motion-JPEG AVI is supported, convert other kinds to MP4 first`);
  }
  const frameDuration = video.scale && video.rate ? video.scale / video.rate : (microSecPerFrame || 33333) / 1e6;
  const width = Math.abs(u32(video.format, 4) << 0);
  const height = Math.abs(u32(video.format, 8) << 0);

  // Empty chunks are dropped frames: the camera means "same picture again".
  async function jpegAt(index) {
    for (let i = Math.min(index, frames.length - 1); i >= 0; i--) {
      if (frames[i].length) return new Blob([withHuffmanTables(await reader.bytes(frames[i].at, frames[i].length))], { type: "image/jpeg" });
    }
    return null;
  }
  const frameIndex = (t) => Math.floor(t / frameDuration + 1e-6);

  let audioSamples = null;
  const sound = streams.find((s) => s.type === "auds");
  const codec = audioCodec(sound?.format);
  if (codec && sound.chunks.length) {
    let position = 0; // in sample frames
    const chunks = sound.chunks.map((c) => {
      const chunk = { ...c, start: position / codec.sampleRate, frames: codec.frames(c.length) };
      position += chunk.frames;
      return chunk;
    });
    audioSamples = async function* (from, to) {
      for (const chunk of chunks) {
        const end = chunk.start + chunk.frames / codec.sampleRate;
        if (end <= from || !chunk.frames) continue;
        if (chunk.start >= to) break;
        yield new AudioSample({
          data: codec.decode(await reader.bytes(chunk.at, chunk.length)),
          format: "f32",
          numberOfChannels: codec.channels,
          sampleRate: codec.sampleRate,
          timestamp: chunk.start,
        });
      }
    };
  }

  return {
    name: file.name,
    input: { dispose() {} },
    firstTimestamp: 0,
    duration: frames.length * frameDuration,
    width,
    height,

    // Pictures at the given times, scaled to `size`; null past the end.
    async *frames(times, size) {
      const canvas = new OffscreenCanvas(size.width, size.height);
      const context = canvas.getContext("2d");
      for (const t of times) {
        const jpeg = frameIndex(t) < frames.length ? await jpegAt(frameIndex(t)) : null;
        if (!jpeg) { yield null; continue; }
        const bitmap = await createImageBitmap(jpeg);
        context.drawImage(bitmap, 0, 0, size.width, size.height);
        bitmap.close();
        yield { canvas };
      }
    },

    async *videoSamples(from, to) {
      for (let i = frameIndex(from); i < frames.length && i * frameDuration < to; i++) {
        const jpeg = await jpegAt(i);
        if (!jpeg) continue; // empty frames before the first picture
        const bitmap = await createImageBitmap(jpeg);
        const frame = new VideoFrame(bitmap, { timestamp: Math.round(i * frameDuration * 1e6), duration: Math.round(frameDuration * 1e6) });
        bitmap.close();
        yield new VideoSample(frame);
      }
    },

    audioSamples,
  };
}
