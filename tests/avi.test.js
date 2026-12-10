import assert from "node:assert/strict";
import { test } from "node:test";

import { decodeImaAdpcm, withHuffmanTables } from "../js/avi.js";

test("IMA ADPCM stereo block decodes exactly as ffmpeg does", () => {
  // One 64-byte block, 57 samples a channel; left 700 Hz, right a quieter 1900 Hz.
  const block = Uint8Array.from(Buffer.from("00000000000000007777f7ef77ff47af283314a8078c049bbd9a313523cb43ca03caad8941b940c0422480ca38b15bb29c1943233ba41c84a0dc9a200c039c14", "hex"));
  const expected = [0, 0, 11, 11, 41, 41, 104, -22, 240, -158, 533, 135, -98, 514, -1455, -251, -3977, -798, -4320, 694, -2759, 907, -771, -839, 1036, -1073, 3148, 847, 4000, 1105, 3742, -537, 2569, -1176, 223, 182, -1962, 1063, -3382, -58, -4156, -1369, -3453, -136, -1961, 1306, 173, 336, 2161, -1251, 3968, -612, 4202, 1134, 3136, 431, 1390, -1061, -1191, -867, -2908, 720, -3844, 933, -4128, -813, -2837, -1047, -725, 445, 1831, 1027, 3548, -206, 3860, -1327, 3576, 275, 2285, 1341, 173, -17, -2383, -1250, -3413, -129, -4349, 1182, -3497, 301, -1690, -1141, 422, -559, 2410, 1028, 3701, 815, 3935, -931, 2869, -697, 1123, 795, -1458, 989, -3175, -598, -4111, -1237, -3827, 509, -2536, 1212];
  const decoded = Array.from(decodeImaAdpcm(block, 2, 64, 57), (v) => Math.round(v * 32768));
  assert.deepEqual(decoded, expected);
});

test("a partial trailing block is ignored", () => {
  assert.equal(decodeImaAdpcm(new Uint8Array(100), 1, 64, 121).length, 121);
});

const SOI = [0xff, 0xd8], SOS = [0xff, 0xda, 0, 2], EOI = [0xff, 0xd9];
const DQT = [0xff, 0xdb, 0, 4, 1, 2];

test("a frame without Huffman tables gets the standard ones after SOI", () => {
  const jpeg = Uint8Array.from([...SOI, ...DQT, ...SOS, 9, ...EOI]);
  const out = withHuffmanTables(jpeg);
  assert.deepEqual([...out.subarray(0, 4)], [0xff, 0xd8, 0xff, 0xc4]);
  assert.deepEqual([...out.subarray(2 + 432)], [...jpeg.subarray(2)]);
});

test("a frame with its own Huffman tables is left alone", () => {
  const jpeg = Uint8Array.from([...SOI, ...DQT, 0xff, 0xc4, 0, 3, 7, ...SOS, 9, ...EOI]);
  assert.equal(withHuffmanTables(jpeg), jpeg);
});
