// Stage 2: MegaDetector v6 (animal / person / vehicle), run in the browser
// with ONNX Runtime Web. WebGPU when the browser has it, WebAssembly otherwise.

const ORT_URL = "https://cdn.jsdelivr.net/npm/onnxruntime-web@1.30.0/dist/ort.webgpu.bundle.min.mjs";
const MODEL_URL = new URL("../model/MDV6-yolov10-c.onnx", import.meta.url).href;
const CATEGORIES = ["animal", "person", "vehicle"];
const STRIDE = 32;
// The model was trained at 1280. Without a GPU that is too slow, so the
// fallback looks at a smaller picture and can miss small or distant animals.
const LONG_SIDE = { webgpu: 1280, wasm: 960 };

export async function loadDetector() {
  const ort = await import(ORT_URL);
  ort.env.logLevel = "error";
  const response = await fetch(MODEL_URL);
  if (!response.ok) throw new Error(`Model download failed (${response.status})`);
  const model = new Uint8Array(await response.arrayBuffer());

  // ?backend=wasm forces the fallback, for comparing the two.
  const forced = new URLSearchParams(location.search).get("backend");
  if (navigator.gpu && forced !== "wasm") {
    try {
      const session = await ort.InferenceSession.create(model, { executionProviders: ["webgpu"], logSeverityLevel: 3 });
      return new Detector(ort, session, "webgpu");
    } catch (err) {
      console.warn("WebGPU unavailable, falling back to WebAssembly", err);
    }
  }
  const session = await ort.InferenceSession.create(model, { executionProviders: ["wasm"], logSeverityLevel: 3 });
  return new Detector(ort, session, "wasm");
}

export class Detector {
  #ort;
  #session;
  #canvas = new OffscreenCanvas(STRIDE, STRIDE);
  #context = this.#canvas.getContext("2d", { willReadFrequently: true });

  constructor(ort, session, backend) {
    this.#ort = ort;
    this.#session = session;
    this.backend = backend;
  }

  // Size to decode frames at for a video of the given dimensions: long side at
  // the model's working size, both sides a multiple of the model stride.
  frameSize(width, height) {
    const scale = LONG_SIDE[this.backend] / Math.max(width, height);
    const snap = (v) => Math.max(STRIDE, Math.round((v * scale) / STRIDE) * STRIDE);
    return { width: snap(width), height: snap(height) };
  }

  // Best score (0-1) per category: { animal, person, vehicle }.
  // `frame` is a canvas already at a size from frameSize().
  async scores(frame) {
    const { width, height } = frame;
    if (this.#canvas.width !== width || this.#canvas.height !== height) {
      this.#canvas.width = width;
      this.#canvas.height = height;
    }
    this.#context.drawImage(frame, 0, 0);
    const rgba = this.#context.getImageData(0, 0, width, height).data;

    const area = width * height;
    const input = new Float32Array(3 * area);
    for (let i = 0, p = 0; i < area; i++, p += 4) {
      input[i] = rgba[p] / 255;
      input[area + i] = rgba[p + 1] / 255;
      input[2 * area + i] = rgba[p + 2] / 255;
    }

    const session = this.#session;
    const tensor = new this.#ort.Tensor("float32", input, [1, 3, height, width]);
    const output = (await session.run({ [session.inputNames[0]]: tensor }))[session.outputNames[0]];

    // Output is [1, 4 box values + one score per category, candidates]. Only
    // "is there one at all" matters here, so the best score per category is enough.
    const candidates = output.dims[2];
    const values = output.data;
    const best = {};
    CATEGORIES.forEach((category, c) => {
      const from = (4 + c) * candidates;
      let top = 0;
      for (let i = from; i < from + candidates; i++) if (values[i] > top) top = values[i];
      best[category] = top;
    });
    return best;
  }
}
