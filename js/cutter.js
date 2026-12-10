// Cut the kept ranges out of the source videos and join them into one MP4,
// re-encoding with the browser's own (usually hardware) encoders.

import {
  ALL_FORMATS, AudioSample, AudioSampleSink, AudioSampleSource, BlobSource, BufferTarget,
  CanvasSink, Input, Mp4OutputFormat, Output, QUALITY_HIGH, VideoSampleSink, VideoSampleSource,
  getFirstEncodableAudioCodec, getFirstEncodableVideoCodec,
} from "../vendor/mediabunny.min.mjs";
import { isAvi, openAvi } from "./avi.js";

const AUDIO_RATE = 48000;
const AUDIO_CHANNELS = 2;

// Open a file and read what the rest of the pipeline needs. Throws a
// plain-language error when the browser cannot read or decode it.
// Every video offers frames(times, size), videoSamples(from, to) and, when it
// has sound, audioSamples(from, to); times are in the file's own timeline.
export async function openVideo(file) {
  if (await isAvi(file)) return openAvi(file);
  const input = new Input({ formats: ALL_FORMATS, source: new BlobSource(file) });
  try {
    if (!(await input.canRead())) throw new Error("this file type cannot be read in a browser");
    const track = await input.getPrimaryVideoTrack();
    if (!track) throw new Error("no video found in this file");
    if (!(await track.canDecode())) throw new Error(`this browser cannot decode its video (${track.codec ?? "unknown codec"})`);

    const firstTimestamp = await track.getFirstTimestamp();
    const duration = (await track.computeDuration()) - firstTimestamp;
    if (!(duration > 0)) throw new Error("the video is empty");

    let audioTrack = await input.getPrimaryAudioTrack();
    if (audioTrack && !(await audioTrack.canDecode())) audioTrack = null;

    return {
      name: file.name, input, firstTimestamp, duration,
      width: track.displayWidth, height: track.displayHeight,
      frames: (times, size) => new CanvasSink(track, { ...size, fit: "fill", poolSize: 2 }).canvasesAtTimestamps(times),
      videoSamples: (from, to) => new VideoSampleSink(track).samples(from, to),
      audioSamples: audioTrack && ((from, to) => new AudioSampleSink(audioTrack).samples(from, to)),
    };
  } catch (err) {
    input.dispose();
    throw err;
  }
}

// The encoder needs one rate and channel count throughout, but sources differ
// (trail cams record 8-32 kHz, often mono). Linear resampling is enough here;
// mono goes to both sides, channels past two are dropped.
export function toOutputFormat(sample) {
  const rate = sample.sampleRate, channels = sample.numberOfChannels, count = sample.numberOfFrames;
  if (rate === AUDIO_RATE && channels === AUDIO_CHANNELS) return sample;
  const source = new Float32Array(count * channels);
  sample.copyTo(source, { planeIndex: 0, format: "f32" });
  const frames = Math.round((count * AUDIO_RATE) / rate);
  const data = new Float32Array(frames * AUDIO_CHANNELS);
  for (let i = 0; i < frames; i++) {
    const position = Math.min(count - 1, (i * rate) / AUDIO_RATE);
    const a = Math.floor(position), b = Math.min(count - 1, a + 1), f = position - a;
    for (let c = 0; c < AUDIO_CHANNELS; c++) {
      const from = Math.min(c, channels - 1);
      data[i * AUDIO_CHANNELS + c] = source[a * channels + from] * (1 - f) + source[b * channels + from] * f;
    }
  }
  return new AudioSample({ data, format: "f32", numberOfChannels: AUDIO_CHANNELS, sampleRate: AUDIO_RATE, timestamp: sample.timestamp });
}

// Collects segments into one output file. The first segment's video sets the
// picture size; later videos of another size are fitted inside it.
export class Joiner {
  #output;
  #videoSource;
  #audioSource = null;
  #length = 0; // seconds written so far
  #audioEnd = 0; // end of the audio written so far; never left behind #length

  static async create(video, withAudio) {
    const width = video.width - (video.width % 2);
    const height = video.height - (video.height % 2);
    const format = new Mp4OutputFormat({ fastStart: "in-memory" });

    const videoCodec = await getFirstEncodableVideoCodec(format.getSupportedVideoCodecs(), { width, height });
    if (!videoCodec) throw new Error("This browser cannot encode video. Try a current version of Chrome, Edge or Safari.");
    const audioCodec = withAudio
      ? await getFirstEncodableAudioCodec(format.getSupportedAudioCodecs(), { numberOfChannels: AUDIO_CHANNELS, sampleRate: AUDIO_RATE })
      : null;

    const joiner = new Joiner();
    joiner.#output = new Output({ format, target: new BufferTarget() });
    joiner.#videoSource = new VideoSampleSource({
      codec: videoCodec,
      bitrate: QUALITY_HIGH,
      transform: { width, height },
      sizeChangeBehavior: "contain",
    });
    joiner.#output.addVideoTrack(joiner.#videoSource);
    if (audioCodec) {
      joiner.#audioSource = new AudioSampleSource({
        codec: audioCodec,
        bitrate: QUALITY_HIGH,
      });
      joiner.#output.addAudioTrack(joiner.#audioSource);
    }
    await joiner.#output.start();
    return joiner;
  }

  get length() {
    return this.#length;
  }

  // Append [start, end) of the video (seconds from the start of that video).
  async addSegment(video, start, end, { onProgress = () => {}, isCancelled = () => false } = {}) {
    const from = video.firstTimestamp + start;
    const to = video.firstTimestamp + end;
    const offset = this.#length;
    const length = end - start;

    const writeVideo = async () => {
      let first = true;
      for await (const sample of video.videoSamples(from, to)) {
        const at = Math.max(0, sample.timestamp - from);
        if (isCancelled() || at >= length) { sample.close(); break; }
        sample.setTimestamp(offset + at);
        sample.setDuration(Math.max(0.001, Math.min(sample.duration || length - at, length - at)));
        // A key frame at each cut makes jumping to a clip instant.
        await this.#videoSource.add(sample, { keyFrame: first });
        sample.close();
        first = false;
        onProgress(at / length);
      }
    };

    // The audio track is kept gap-free and exactly as long as the video, with
    // silence wherever a source has no sound, so sound and picture stay in step.
    const writeAudio = async () => {
      if (!this.#audioSource) return;
      if (video.audioSamples) {
        for await (const sample of video.audioSamples(from, to)) {
          const at = sample.timestamp - from;
          const wholeInside = at >= 0 && at + sample.duration <= length;
          if (isCancelled()) { sample.close(); break; }
          if (wholeInside && offset + at >= this.#audioEnd - 0.001) {
            await this.#silenceUntil(offset + at);
            const fitted = toOutputFormat(sample);
            fitted.setTimestamp(this.#audioEnd);
            this.#audioEnd += fitted.duration;
            await this.#audioSource.add(fitted);
            if (fitted !== sample) fitted.close();
          }
          sample.close();
        }
      }
      await this.#silenceUntil(offset + length);
    };

    await Promise.all([writeVideo(), writeAudio()]);
    this.#length = offset + length;
  }

  async #silenceUntil(time) {
    const frames = Math.round((time - this.#audioEnd) * AUDIO_RATE);
    if (frames < 1) return;
    const sample = new AudioSample({
      data: new Float32Array(frames * AUDIO_CHANNELS),
      format: "f32",
      numberOfChannels: AUDIO_CHANNELS,
      sampleRate: AUDIO_RATE,
      timestamp: this.#audioEnd,
    });
    this.#audioEnd += frames / AUDIO_RATE;
    await this.#audioSource.add(sample);
    sample.close();
  }

  async finish() {
    await this.#output.finalize();
    return new Blob([this.#output.target.buffer], { type: "video/mp4" });
  }

  async cancel() {
    await this.#output.cancel().catch(() => {});
  }
}
