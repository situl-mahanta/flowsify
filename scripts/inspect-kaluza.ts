/**
 * Throwaway Part B0 discovery script for Kaluza files (.analysis / .protocol / .composite / .compensation).
 * Not imported by the application bundle.
 *
 * Usage:
 *   tsx scripts/inspect-kaluza.ts "samples/kaluza/CONTROL NILESH 15.5..2026.analysis"
 */
import fs from 'node:fs';
import { unzipSync } from 'fflate';
import { parseXml, child, childrenNamed, type XNode } from '../src/core/xml.ts';
import { parseFcs, getSpillover, type FcsDataset } from '../src/core/fcs.ts';
import { compensate } from '../src/core/compensation.ts';

function crc32(bytes: Uint8Array): string {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    c ^= bytes[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return ((c ^ 0xffffffff) >>> 0).toString(16).padStart(8, '0');
}

function decodeUtf8(bytes: Uint8Array): string {
  const s = new TextDecoder('utf-8').decode(bytes);
  return s.charCodeAt(0) === 0xfeff ? s.slice(1) : s;
}

function pointInPoly(x: number, y: number, pts: [number, number][]): boolean {
  let inside = false;
  let [x1, y1] = pts[pts.length - 1];
  for (const [x2, y2] of pts) {
    if ((y1 > y) !== (y2 > y) && x < ((x2 - x1) * (y - y1)) / (y2 - y1) + x1) {
      inside = !inside;
    }
    x1 = x2;
    y1 = y2;
  }
  return inside;
}

const filePath = process.argv[2] ?? 'samples/kaluza/CONTROL NILESH 15.5..2026.analysis';
const raw = new Uint8Array(fs.readFileSync(filePath));
console.log(`=== FILE: ${filePath} (${raw.byteLength} bytes) ===`);
console.log(
  `Magic: ${Array.from(raw.slice(0, 8))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join(' ')} (${String.fromCharCode(...raw.slice(0, 4))})`
);

const isZip = raw[0] === 0x50 && raw[1] === 0x4b && raw[2] === 0x03 && raw[3] === 0x04;
if (!isZip) {
  console.log('Not a ZIP archive; showing first 400 bytes as UTF-8:');
  console.log(decodeUtf8(raw.slice(0, 400)));
  process.exit(0);
}

const entries = unzipSync(raw);
const entryNames = Object.keys(entries).sort();
console.log(`\n=== ZIP ENTRIES (${entryNames.length}) ===`);
for (const name of entryNames) {
  const buf = entries[name];
  console.log(`  ${name.padEnd(16)} ${String(buf.byteLength).padStart(10)} bytes  crc32=${crc32(buf)}`);
}

// 1. Parse *.app manifest if present
const appName = entryNames.find((n) => n.toLowerCase().endsWith('.app'));
if (appName) {
  const appDoc = parseXml(decodeUtf8(entries[appName]));
  const appXml = appDoc.children[0] ?? appDoc;
  console.log(`\n=== MANIFEST (${appName}) ===`);
  console.log(`  Root: <${appXml.name}>, Version=${child(appXml, 'Version')?.text}`);
  const manifestEntries = childrenNamed(child(appXml, 'Entries') ?? appXml, 'Entry');
  for (const me of manifestEntries) {
    const n = child(me, 'Name')?.text ?? '';
    const len = Number(child(me, 'Length')?.text ?? -1);
    const chk = (child(me, 'Checksum')?.text ?? '').toLowerCase();
    const actual = entries[n];
    const okLen = actual ? actual.byteLength === len : false;
    const okCrc = actual ? crc32(actual) === chk : false;
    console.log(`  ${n}: len=${len} (ok=${okLen}), crc=${chk} (ok=${okCrc})`);
  }
}

// 2. Parse main *.xml
const xmlName = entryNames.find((n) => n.toLowerCase().endsWith('.xml'));
if (!xmlName) {
  console.log('No .xml entry found in ZIP.');
  process.exit(0);
}
const doc = parseXml(decodeUtf8(entries[xmlName]));
const root = doc.children[0] ?? doc;
console.log(`\n=== MAIN XML (${xmlName}) ===`);
console.log(`  Root: <${root.name}> attrs=${JSON.stringify(root.attrs)}`);

const worklist = child(root, 'Worklist');
const topEntries = childrenNamed(child(worklist ?? root, 'Entries') ?? root, 'Entry');
console.log(`  Top-level Worklist Entries: ${topEntries.length}`);

interface LoadedChild {
  index: number;
  name: string;
  segmentFile: string;
  fcs: FcsDataset;
  detectors: string[];
  spill: number[][];
  afLinear: Map<string, number>;
  compNoAf: Float32Array[];
  compWithAf: Float32Array[];
}

const topEntry = topEntries[0];
const topProto = child(topEntry, 'Protocol');
const childNodes = childrenNamed(child(child(topEntry, 'Children') ?? topEntry, 'Entries') ?? topEntry, 'Entry');
console.log(`  Top Protocol attrs=${JSON.stringify(topProto?.attrs)}`);
console.log(`  Child Entries: ${childNodes.length}`);

const loaded: LoadedChild[] = [];
for (let i = 0; i < childNodes.length; i++) {
  const ch = childNodes[i];
  const dsEl = child(ch, 'DataSet');
  const dsName = dsEl?.attrs.N ?? `(unnamed-${i})`;
  const segEl = child(child(dsEl ?? ch, 'Segments') ?? ch, 'Segment');
  const segFile = segEl?.attrs.N ?? '';
  const fcsBytes = entries[segFile];
  if (!fcsBytes) {
    console.log(`  Child[${i}] ${dsName}: MISSING segment ${segFile}`);
    continue;
  }
  const ab = fcsBytes.buffer.slice(fcsBytes.byteOffset, fcsBytes.byteOffset + fcsBytes.byteLength);
  const fcs = parseFcs(ab);
  const fcsSpill = getSpillover(fcs);

  // Read Kaluza Protocol/Compensation
  const cProto = child(ch, 'Protocol');
  const compEl = child(cProto ?? ch, 'Compensation');
  const detsEl = child(compEl ?? ch, 'CompensatedDetectors');
  const dets = detsEl ? childrenNamed(detsEl, 'D').map((d) => d.text.trim()) : [];
  const nD = dets.length;
  const spill: number[][] = Array.from({ length: nD }, (_, r) =>
    Array.from({ length: nD }, (_, c) => (r === c ? 1 : 0))
  );
  const sEl = child(compEl ?? ch, 'S');
  if (sEl) {
    for (const sv of childrenNamed(sEl, 'SV')) {
      const targetDet = sv.attrs.S;
      const sourceDet = sv.attrs.C;
      const val = Number(sv.attrs.V);
      const r = dets.indexOf(sourceDet);
      const c = dets.indexOf(targetDet);
      if (r >= 0 && c >= 0 && Number.isFinite(val)) spill[r][c] = val;
    }
  }

  // Read AF (normalized to parameter Range)
  const afEl = child(compEl ?? ch, 'AF');
  const afLinear = new Map<string, number>();
  if (afEl) {
    for (const av of childrenNamed(afEl, 'AV')) {
      const dName = av.attrs.D;
      const v = Number(av.attrs.V);
      // Find matching range from FCS channel
      const chIdx = fcs.channels.findIndex((c) => c.name === `${dName}-A` || c.name === dName);
      const range = chIdx >= 0 ? fcs.channels[chIdx].range : 16777215;
      if (Number.isFinite(v)) afLinear.set(dName, v * range);
    }
  }

  // Apply compensation to -A and -H parameter groups separately (no AF vs with AF)
  const compNoAf = fcs.data.map((col) => new Float32Array(col));
  const compWithAf = fcs.data.map((col) => new Float32Array(col));
  for (const suffix of ['-A', '-H']) {
    const idxs = dets.map((d) => fcs.channels.findIndex((c) => c.name === `${d}${suffix}`));
    if (idxs.every((x) => x >= 0) && idxs.length > 0) {
      const outNoAf = compensate(fcs.data, idxs, spill);
      for (let k = 0; k < idxs.length; k++) compNoAf[idxs[k]] = outNoAf[idxs[k]];

      const subData = fcs.data.slice();
      for (let k = 0; k < idxs.length; k++) {
        const af = afLinear.get(dets[k]) ?? 0;
        const src = fcs.data[idxs[k]];
        const shifted = new Float32Array(src.length);
        for (let e = 0; e < src.length; e++) shifted[e] = src[e] - af;
        subData[idxs[k]] = shifted;
      }
      const outWithAf = compensate(subData, idxs, spill);
      for (let k = 0; k < idxs.length; k++) compWithAf[idxs[k]] = outWithAf[idxs[k]];
    }
  }

  console.log(
    `  Child[${i}] "${dsName}" -> ${segFile}: $FIL="${fcs.keywords.$FIL}", $TOT=${fcs.eventCount}, $PAR=${fcs.channels.length}, FCS spill=${fcsSpill ? fcsSpill.channels.length : 0}ch, Kaluza comp=${dets.join(',')}`
  );
  loaded.push({ index: i, name: dsName, segmentFile: segFile, fcs, detectors: dets, spill, afLinear, compNoAf, compWithAf });
}

// 3. Audit Gates & Cross-Dataset Parent check & AF sensitivity check
const gatesEl = child(topProto ?? root, 'Gates');
const gateNodes = gatesEl ? gatesEl.children : [];
console.log(`\n=== GATES AUDIT (${gateNodes.length} total) ===`);

const gateByKey = new Map<string, XNode>();
let crossDatasetParents = 0;
const tagCounts: Record<string, number> = {};
for (const g of gateNodes) {
  tagCounts[g.name] = (tagCounts[g.name] ?? 0) + 1;
  const d = Number(g.attrs.D ?? '0');
  const n = g.attrs.N;
  gateByKey.set(`${d}:${n}`, g);
  if (g.attrs.G !== undefined) {
    const j = Number(g.attrs.J ?? String(d));
    if (j !== d) crossDatasetParents++;
  }
}
console.log(`  Gate tags: ${JSON.stringify(tagCounts)}, cross-dataset parents (D != J): ${crossDatasetParents}`);

function evalGates(useAf: boolean): Map<string, number> {
  const maskCache = new Map<string, Uint8Array>();
  function evalOne(d: number, n: string): Uint8Array {
    const key = `${d}:${n}`;
    const hit = maskCache.get(key);
    if (hit) return hit;
    const g = gateByKey.get(key)!;
    const ds = loaded[d];
    const tot = ds.fcs.eventCount;
    const mask = g.attrs.G !== undefined
      ? new Uint8Array(evalOne(Number(g.attrs.J ?? String(d)), g.attrs.G))
      : new Uint8Array(tot).fill(1);
    const axes = childrenNamed(child(g, 'A') ?? g, 'A');
    const pts = childrenNamed(child(g, 'P') ?? g, 'P').map((p) => {
      const [x, y] = p.attrs.O.split(',').map(Number);
      return [x, y] as [number, number];
    });
    const getCol = (ax: XNode): Float32Array => {
      const ci = ds.fcs.channels.findIndex((c) => c.name === ax.attrs.M);
      if (ax.attrs.S === 'C') return useAf ? ds.compWithAf[ci] : ds.compNoAf[ci];
      return ds.fcs.data[ci];
    };
    if (g.name === 'P') {
      const xs = getCol(axes[0]);
      const ys = getCol(axes[1]);
      for (let i = 0; i < tot; i++) if (mask[i] && !pointInPoly(xs[i], ys[i], pts)) mask[i] = 0;
    } else if (g.name === 'R') {
      const xs = getCol(axes[0]);
      const ys = getCol(axes[1]);
      const xlo = Math.min(pts[0][0], pts[1][0]);
      const xhi = Math.max(pts[0][0], pts[1][0]);
      const ylo = Math.min(pts[0][1], pts[1][1]);
      const yhi = Math.max(pts[0][1], pts[1][1]);
      for (let i = 0; i < tot; i++) if (mask[i] && !(xs[i] >= xlo && xs[i] <= xhi && ys[i] >= ylo && ys[i] <= yhi)) mask[i] = 0;
    } else if (g.name === 'L') {
      const xs = getCol(axes[0]);
      const xlo = Math.min(pts[0][0], pts[1][0]);
      const xhi = Math.max(pts[0][0], pts[1][0]);
      for (let i = 0; i < tot; i++) if (mask[i] && !(xs[i] >= xlo && xs[i] <= xhi)) mask[i] = 0;
    }
    maskCache.set(key, mask);
    return mask;
  }
  const counts = new Map<string, number>();
  for (const [key] of gateByKey) {
    const [ds, n] = key.split(':');
    const m = evalOne(Number(ds), n);
    let c = 0;
    for (let i = 0; i < m.length; i++) c += m[i];
    counts.set(key, c);
  }
  return counts;
}

const countsNoAf = evalGates(false);
const countsWithAf = evalGates(true);
let diffGates = 0;
console.log('\n=== AF SUBTRACTION SENSITIVITY (NO-AF vs WITH-AF) ===');
for (const [key, c0] of countsNoAf) {
  const c1 = countsWithAf.get(key) ?? 0;
  if (c0 !== c1) {
    diffGates++;
    if (diffGates <= 15) {
      const g = gateByKey.get(key)!;
      const axes = childrenNamed(child(g, 'A') ?? g, 'A').map((a) => `${a.attrs.M}:${a.attrs.S}`).join(',');
      console.log(`  ${key.padEnd(10)} <${g.name}> [${axes.padEnd(18)}] noAF=${String(c0).padStart(6)}  withAF=${String(c1).padStart(6)}  diff=${c1 - c0}`);
    }
  }
}
console.log(`  Total gates differing with AF subtraction: ${diffGates} / ${gateNodes.length}`);

// 4. Inspect Sheets & Linked Constraints
const sheetsEl = child(topProto ?? root, 'Sheets');
console.log('\n=== PLOT SHEETS ===');
for (const sh of childrenNamed(sheetsEl ?? root, 'PlotSheet')) {
  const nodes = childrenNamed(sh, 'Node');
  const dsSet = new Set<string>();
  let hCnt = 0;
  let sCnt = 0;
  for (const n of nodes) {
    const el = n.children[0];
    if (!el) continue;
    if (el.name === 'H') hCnt++;
    if (el.name === 'S') sCnt++;
    dsSet.add(el.attrs.D ?? '0');
  }
  console.log(`  Sheet "${sh.attrs.N}" (I=${sh.attrs.I}, Z=${sh.attrs.Z}): ${nodes.length} nodes (S=${sCnt}, H=${hCnt}), datasets=[${Array.from(dsSet).sort().join(',')}]`);
}

const constraintsEl = child(topProto ?? root, 'GateConstraints');
const linkedGroups = childrenNamed(constraintsEl ?? root, 'Linked');
console.log(`\n=== GATE CONSTRAINTS (${linkedGroups.length} Linked groups) ===`);
for (let i = 0; i < linkedGroups.length; i++) {
  const gs = childrenNamed(linkedGroups[i], 'Gate').map((g) => `${g.attrs.G}@D${g.attrs.J ?? '0'}`);
  console.log(`  Linked[${i}]: ${gs.join(', ')}`);
}
