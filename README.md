# Trailcut

Drop in wildlife-camera footage and get back one video with only the parts
that have animals in them.

**https://jonasvh24.github.io/trailcut/**

Everything runs in the browser tab. Footage is never uploaded, and the
original files are not changed.

## How it works

1. Every video is sampled four times a second.
2. A cheap motion check decides where to look closely.
3. [MegaDetector v6](https://github.com/microsoft/CameraTraps) (the standard
   camera-trap model: animal / person / vehicle) checks those frames. It also
   looks every two seconds regardless of motion, and keeps looking for a while
   after a sighting, so an animal standing still is not lost.
4. A sighting whose box had motion inside it in the last 3 s needs only a weak
   score (blurred, distant animals score low); one where nothing moved needs a
   strong score, because stumps and branch stubs look like animals for minutes.
5. Sightings become time ranges, padded (2 s before, 3 s after by default)
   and merged when less than 4 s apart.
6. The ranges are cut out, re-encoded and joined into one MP4, in file-name order.

People and vehicles are dropped unless "Also keep people and vehicles" is ticked.

## Limits

- **Formats:** MP4, MOV, WebM, MKV with H.264 / H.265 / VP9 / AV1 (what the
  browser decodes), plus trail-cam AVI with Motion-JPEG video and PCM or IMA
  ADPCM sound (read by Trailcut itself). AVI with other video, such as H.264,
  is skipped with a message; convert those to MP4 first.
- **Browser:** a current Chrome, Edge or Safari. Without WebGPU, detection
  falls back to WebAssembly: same accuracy, several times slower.
- **Size:** the finished video is built in memory, so very long results
  (well over an hour of kept footage) can run out of memory.
- **Accuracy:** defaults were tuned on a handful of public clips. Raise the
  sensitivity if animals are missed, lower it if empty clips get through.

## Development

No build step. Any static file server works:

```sh
npm install
npm run serve         # http://127.0.0.1:8770
npm test              # segment and motion logic
npm run test:browser  # end to end in Chrome; needs clips in tests/footage/
```

`tools/export_model.py` rebuilds the ONNX model from the published weights.

| Path | What |
| --- | --- |
| `js/app.js` | page logic |
| `js/scan.js`, `js/motion.js`, `js/detector.js` | finding the animals |
| `js/segments.js` | sightings to time ranges |
| `js/cutter.js` | opening files, cutting and joining |
| `js/avi.js` | Motion-JPEG AVI reader |
| `model/` | MegaDetector v6 (YOLOv10-c), ONNX |
| `vendor/` | [Mediabunny](https://mediabunny.dev) (MPL-2.0) |

## Credits and licence

- MegaDetector v6 by Microsoft AI for Good Lab. The YOLOv10-based weights are
  AGPL-3.0, which is why this repository is AGPL-3.0 too.
- ONNX Runtime Web (MIT), loaded from jsDelivr.
- The sample clip is made from public-domain trail-camera footage on
  Wikimedia Commons ("Weasel on Trail Camera", "Wolf on Trail Camera").
