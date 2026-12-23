// SPDX-License-Identifier: AGPL-3.0-only
// Compact binary Float32Array codec for persisting computed high-dimensional derived channels
// in .flowstate.zip bundles and IndexedDB autosave (zero JSON bloat, exact Float32 round-trip).
// Format (little-endian):
//   [0..3]  ASCII magic "FSHD"
//   [4..7]  uint32 version (1)
//   [8..11] uint32 nOutputs
//   [12..15] uint32 nEvents
//   [16..]  nOutputs * nEvents * 4 bytes raw IEEE-754 float32

const MAGIC = 0x44485346; // "FSHD" little-endian
const VERSION = 1;
const HEADER_BYTES = 16;

export function encodeDerivedBuffers(outputs: Float32Array[]): Uint8Array {
  const nOut = outputs.length;
  const nEvents = nOut > 0 ? outputs[0].length : 0;
  const totalBytes = HEADER_BYTES + nOut * nEvents * 4;
  const out = new Uint8Array(totalBytes);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, MAGIC, true);
  dv.setUint32(4, VERSION, true);
  dv.setUint32(8, nOut, true);
  dv.setUint32(12, nEvents, true);

  let off = HEADER_BYTES;
  for (let k = 0; k < nOut; k++) {
    const col = outputs[k];
    if (col.length !== nEvents) throw new Error('Derived output arrays must have identical event counts.');
    const f32 = new Float32Array(out.buffer, off, nEvents);
    f32.set(col);
    off += nEvents * 4;
  }
  return out;
}

export function decodeDerivedBuffers(bytes: Uint8Array): Float32Array[] | null {
  if (bytes.byteLength < HEADER_BYTES) return null;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (dv.getUint32(0, true) !== MAGIC) return null;
  if (dv.getUint32(4, true) !== VERSION) return null;
  const nOut = dv.getUint32(8, true);
  const nEvents = dv.getUint32(12, true);
  const expected = HEADER_BYTES + nOut * nEvents * 4;
  if (nOut > 4096 || expected > bytes.byteLength) return null;

  const outputs: Float32Array[] = [];
  let off = bytes.byteOffset + HEADER_BYTES;
  for (let k = 0; k < nOut; k++) {
    // Copy slice so each Float32Array has its own clean 4-byte-aligned ArrayBuffer
    const copy = new Float32Array(nEvents);
    if ((off & 3) === 0) {
      copy.set(new Float32Array(bytes.buffer, off, nEvents));
    } else {
      const sub = bytes.slice(off - bytes.byteOffset, off - bytes.byteOffset + nEvents * 4);
      copy.set(new Float32Array(sub.buffer));
    }
    outputs.push(copy);
    off += nEvents * 4;
  }
  return outputs;
}
