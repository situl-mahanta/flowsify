// SPDX-License-Identifier: AGPL-3.0-only
// Kaluza .analysis (ZIP + XML Version 201) pure importer.
// Only parses structures empirically verified against real Kaluza files (see docs/KALUZA_FORMATS.md).
// Unobserved gate types and unverified features degrade gracefully with explicit warnings.
import { strFromU8, unzipSync } from 'fflate';
import { parseFcs, type FcsDataset } from './fcs';
import { checkZipSafety } from './fileSniff';
import { instrumentKeyOf } from './instruments';
import {
  defaultPlotOptions,
  emptyWorkspace,
  GATE_COLORS,
  MM,
  newWorksheet,
  uid,
  type CompDef,
  type GateGeom,
  type PlotItem,
  type Population,
  type Pt,
  type SampleChannel,
  type SampleRef,
  type Workspace,
  type Worksheet,
} from './model';
import { Logicle, type ScaleDef } from './transforms';
import { child, childrenNamed, parseXml, type XNode } from './xml';

export interface KaluzaEmbeddedFile {
  id: string;
  name: string;
  bytes: Uint8Array;
}

export interface KaluzaImportResult {
  workspace: Workspace;
  embeddedFiles: KaluzaEmbeddedFile[];
  warnings: string[];
  manifestVerified: boolean;
  unsupportedGates: number;
  linkedGateGroups: number;
  hasAutofluorescence: boolean;
}

/** Lowercase 8-hex-digit IEEE CRC-32 matching Kaluza *.app manifest <Checksum>. */
export function crc32Hex(bytes: Uint8Array): string {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    c ^= bytes[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return ((c ^ 0xffffffff) >>> 0).toString(16).padStart(8, '0');
}

function decodeUtf8Bom(bytes: Uint8Array): string {
  const s = strFromU8(bytes);
  return s.charCodeAt(0) === 0xfeff ? s.slice(1) : s;
}

/** Parse Kaluza ARGB color string (e.g. "SFFFF0000" -> "#ff0000"). */
export function parseKaluzaColor(raw: string | undefined, fallbackIdx: number): string {
  if (raw) {
    const m = /^S?[0-9a-fA-F]{2}([0-9a-fA-F]{6})$/.exec(raw.trim());
    if (m) return `#${m[1].toLowerCase()}`;
    const m6 = /^#?([0-9a-fA-F]{6})$/.exec(raw.trim());
    if (m6) return `#${m6[1].toLowerCase()}`;
  }
  return GATE_COLORS[fallbackIdx % GATE_COLORS.length];
}

/** Quick content check on unzipped entries (or ZIP bytes) to identify a Kaluza .analysis archive. */
export function isKaluzaAnalysisZip(bytes: Uint8Array): boolean {
  const safe = checkZipSafety(bytes);
  if (!safe.ok) return false;
  try {
    let hasApp = false;
    let hasXml = false;
    const peek = unzipSync(bytes, {
      filter: (e) => {
        if (/(^|\/)(__MACOSX\/|\._)/.test(e.name)) return false;
        const lo = e.name.toLowerCase();
        if (lo.endsWith('.app') && e.originalSize <= 65536) {
          hasApp = true;
          return true;
        }
        if (lo.endsWith('.xml') && e.originalSize <= 2 * 1024 * 1024) {
          hasXml = true;
          return false;
        }
        return false;
      },
    });
    if (hasApp) {
      for (const [k, v] of Object.entries(peek)) {
        if (k.toLowerCase().endsWith('.app') && decodeUtf8Bom(v).includes('<Kaluza>')) return true;
      }
    }
    if (hasXml) {
      const xmlOnly = unzipSync(bytes, {
        filter: (e) => !/(^|\/)(__MACOSX\/|\._)/.test(e.name) && e.name.toLowerCase().endsWith('.xml') && e.originalSize <= 20 * 1024 * 1024,
      });
      for (const v of Object.values(xmlOnly)) {
        const head = decodeUtf8Bom(v.subarray(0, 512));
        if (/<Analysis[\s>]/.test(head)) return true;
      }
    }
  } catch {
    return false;
  }
  return false;
}

/**
 * Map a verified Kaluza <LogicleScale D="..." W="..." M="..." X="..." /> to FlowState's Moore/Parks Logicle.
 * Display-only (Kaluza gates are stored in linear data units). Solves W so Logicle.inv(0) matches Kaluza's lower bound M.
 */
export function kaluzaLogicleToScale(range: number, D: number, Mmin: number, Xmax: number): ScaleDef {
  const T = Math.max(Number.isFinite(range) && range > 0 ? range : 0, Number.isFinite(Xmax) && Xmax > 0 ? Xmax : 0, 1e6);
  const M = Number.isFinite(D) && D >= 3 && D <= 8 ? D : 4.5;
  const maxW = Math.max(0.1, M / 2 - 0.05);
  if (!Number.isFinite(Mmin) || Mmin >= 0) {
    return { type: 'logicle', T, W: Math.min(0.5, maxW), M, A: 0 };
  }
  let lo = 0.05;
  let hi = maxW;
  for (let i = 0; i < 36; i++) {
    const mid = (lo + hi) / 2;
    const s0 = new Logicle(T, mid, M, 0).inverse(0);
    if (s0 > Mmin) lo = mid;
    else hi = mid;
  }
  const W = Number(((lo + hi) / 2).toFixed(4));
  return { type: 'logicle', T, W, M, A: 0 };
}

interface ParsedDataset {
  index: number;
  entry: XNode;
  sampleId: string;
  name: string;
  fileName: string;
  segmentFile: string;
  fcs: FcsDataset | null;
  fcsBytes: Uint8Array | null;
  channels: SampleChannel[];
  keywords: Record<string, string>;
  eventCount: number;
  compDef: CompDef | null;
  compChannelSet: Set<string>;
  scales: Map<string, ScaleDef>;
  detectorTypes: Map<string, string>; // measurement name -> 'S' | 'F' | 'T'
  hasNonZeroAf: boolean;
  afDetectors: string[];
}

function parseKeywords(dsEl: XNode | undefined): Record<string, string> {
  const kv: Record<string, string> = {};
  const meta = dsEl ? child(dsEl, 'Metadata') : undefined;
  if (!meta) return kv;
  for (const e of childrenNamed(meta, 'Entry')) {
    const k = child(e, 'Key')?.text?.trim();
    const v = child(e, 'Value')?.text?.trim() ?? '';
    if (k) kv[k.toUpperCase()] = v;
  }
  return kv;
}

function parseColumnsFromXml(dsEl: XNode | undefined): SampleChannel[] {
  const colsEl = dsEl ? child(dsEl, 'Columns') : undefined;
  if (!colsEl) return [];
  const out: SampleChannel[] = [];
  for (const c of childrenNamed(colsEl, 'Column')) {
    const name = c.attrs['N']?.trim();
    if (!name) continue;
    const desc = child(c, 'Description')?.text?.trim() ?? '';
    const range = Number(child(c, 'Range')?.text ?? '262144');
    out.push({
      name,
      label: desc && desc !== name ? desc : '',
      range: Number.isFinite(range) && range > 0 ? range : 262144,
    });
  }
  return out;
}

/**
 * Parse a Kaluza <Protocol><Compensation> element into a channel-level spillover matrix.
 * Verified orientation (docs/KALUZA_FORMATS.md):
 *   <SV S="targetDetector" C="sourceDetector" V="fraction" />
 * maps to FlowState M[source][target] = V (row = emitting fluorochrome, col = receiving detector).
 * Detector-level spillover is expanded as a block-diagonal matrix over matching Area (-A) and Height (-H) channels.
 */
function parseProtocolCompensation(
  protoEl: XNode | undefined,
  channels: SampleChannel[],
  sampleName: string,
  intern: Map<string, CompDef>,
): { compDef: CompDef | null; compChannelSet: Set<string>; hasNonZeroAf: boolean; afDetectors: string[] } {
  const compChannelSet = new Set<string>();
  const afDetectors: string[] = [];
  let hasNonZeroAf = false;
  const compEl = protoEl ? child(protoEl, 'Compensation') : undefined;
  if (!compEl) return { compDef: null, compChannelSet, hasNonZeroAf, afDetectors };

  // Check autofluorescence entries
  const afEl = child(compEl, 'AF');
  if (afEl) {
    for (const av of childrenNamed(afEl, 'AV')) {
      const det = av.attrs['D']?.trim();
      const v = Number(av.attrs['V']);
      if (det && Number.isFinite(v) && Math.abs(v) > 1e-12) {
        hasNonZeroAf = true;
        afDetectors.push(det);
      }
    }
  }

  const detsEl = child(compEl, 'CompensatedDetectors');
  const dets = detsEl ? childrenNamed(detsEl, 'D').map((d) => d.text.trim()).filter(Boolean) : [];
  if (dets.length < 2) return { compDef: null, compChannelSet, hasNonZeroAf, afDetectors };

  const nD = dets.length;
  const detSpill: number[][] = Array.from({ length: nD }, (_, r) => Array.from({ length: nD }, (_, c) => (r === c ? 1 : 0)));
  let hasOffDiag = false;
  const sEl = child(compEl, 'S');
  if (sEl) {
    for (const sv of childrenNamed(sEl, 'SV')) {
      const targetDet = sv.attrs['S']?.trim();
      const sourceDet = sv.attrs['C']?.trim();
      const val = Number(sv.attrs['V']);
      const r = dets.indexOf(sourceDet);
      const c = dets.indexOf(targetDet);
      if (r >= 0 && c >= 0 && r !== c && Number.isFinite(val)) {
        detSpill[r][c] = val;
        if (Math.abs(val) > 1e-12) hasOffDiag = true;
      }
    }
  }
  if (!hasOffDiag) return { compDef: null, compChannelSet, hasNonZeroAf, afDetectors };

  // Map detectors -> measurement channels grouped by signal type ('A', 'H', etc.)
  const measEl = protoEl ? child(protoEl, 'Measurements') : undefined;
  const bySignalType = new Map<string, Map<string, string>>(); // signalType -> (detector -> channelName)
  const chanNames = new Set(channels.map((c) => c.name));
  if (measEl) {
    for (const m of childrenNamed(measEl, 'Measurement')) {
      const mn = m.attrs['N']?.trim();
      const sigType = m.attrs['T']?.trim() || 'A';
      const det = child(m, 'Detector')?.text?.trim();
      if (!mn || !det || !dets.includes(det) || !chanNames.has(mn)) continue;
      let grp = bySignalType.get(sigType);
      if (!grp) bySignalType.set(sigType, (grp = new Map()));
      if (!grp.has(det)) grp.set(det, mn);
    }
  }

  // Build ordered groups where all compensated detectors exist (prefer A then H; fallback to exact detector names)
  const blocks: string[][] = [];
  const preferredOrder = ['A', 'H', ...[...bySignalType.keys()].filter((k) => k !== 'A' && k !== 'H')];
  for (const st of preferredOrder) {
    const grp = bySignalType.get(st);
    if (!grp) continue;
    const mapped = dets.map((d) => grp.get(d)).filter((x): x is string => !!x);
    if (mapped.length === nD) blocks.push(mapped);
  }
  if (!blocks.length) {
    for (const suffix of ['-A', '-H', '']) {
      const mapped = dets.map((d) => `${d}${suffix}`).filter((n) => chanNames.has(n));
      if (mapped.length === nD) blocks.push(mapped);
    }
  }
  if (!blocks.length) return { compDef: null, compChannelSet, hasNonZeroAf, afDetectors };

  const outChannels = blocks.flat();
  const total = outChannels.length;
  const matrix: number[][] = Array.from({ length: total }, (_, r) => Array.from({ length: total }, (_, c) => (r === c ? 1 : 0)));
  for (let b = 0; b < blocks.length; b++) {
    const off = b * nD;
    for (let r = 0; r < nD; r++) {
      for (let c = 0; c < nD; c++) {
        matrix[off + r][off + c] = detSpill[r][c];
      }
    }
  }
  for (const ch of outChannels) compChannelSet.add(ch);

  const key = JSON.stringify([outChannels, matrix]);
  let def = intern.get(key);
  if (!def) {
    const baseName = `Kaluza (${sampleName})`;
    def = {
      id: uid('comp'),
      name: baseName,
      channels: outChannels,
      matrix,
      initialMatrix: matrix.map((row) => row.slice()),
      source: 'imported',
    };
    intern.set(key, def);
  }
  return { compDef: def, compChannelSet, hasNonZeroAf, afDetectors };
}

function parseMeasurementScales(protoEl: XNode | undefined): { scales: Map<string, ScaleDef>; detectorTypes: Map<string, string> } {
  const scales = new Map<string, ScaleDef>();
  const detectorTypes = new Map<string, string>();
  if (!protoEl) return { scales, detectorTypes };

  const detTypeByName = new Map<string, string>();
  const detsEl = child(protoEl, 'Detectors');
  if (detsEl) {
    for (const d of childrenNamed(detsEl, 'Detector')) {
      const n = d.attrs['N']?.trim();
      const st = d.attrs['ST']?.trim();
      if (n && st) detTypeByName.set(n, st);
    }
  }

  const measEl = child(protoEl, 'Measurements');
  if (!measEl) return { scales, detectorTypes };

  for (const m of childrenNamed(measEl, 'Measurement')) {
    const name = m.attrs['N']?.trim();
    if (!name) continue;
    const det = child(m, 'Detector')?.text?.trim() ?? '';
    const st = detTypeByName.get(det) ?? (/^(FSC|SSC|FS|SS)/i.test(name) ? 'S' : /^TIME$/i.test(name) ? 'T' : 'F');
    detectorTypes.set(name, st);
    const range = Number(child(m, 'Range')?.text ?? '262144');
    const scEl = child(m, 'Scales');
    if (!scEl) continue;

    if (st === 'S' || st === 'T') {
      const lin = child(scEl, 'LinearScale');
      if (lin) {
        const mn = Number(lin.attrs['M']);
        const mx = Number(lin.attrs['X']);
        if (Number.isFinite(mn) && Number.isFinite(mx) && mx > mn) {
          scales.set(name, { type: 'linear', min: mn, max: mx });
        }
      }
    } else {
      const logicle = child(scEl, 'LogicleScale');
      if (logicle) {
        const D = Number(logicle.attrs['D']);
        const Mmin = Number(logicle.attrs['M']);
        const Xmax = Number(logicle.attrs['X']);
        scales.set(name, kaluzaLogicleToScale(range, D, Mmin, Xmax));
      }
    }
  }
  return { scales, detectorTypes };
}

function parseKaluzaPoints(gateEl: XNode): Pt[] {
  const pWrap = child(gateEl, 'P');
  if (!pWrap) return [];
  const pts: Pt[] = [];
  for (const p of childrenNamed(pWrap, 'P')) {
    const raw = p.attrs['O'];
    if (!raw) continue;
    const parts = raw.split(',');
    if (parts.length < 2) continue;
    const x = Number(parts[0]);
    const y = Number(parts[1]);
    if (Number.isFinite(x) && Number.isFinite(y)) pts.push([x, y]);
  }
  return pts;
}

/**
 * Parse a Kaluza `.analysis` ZIP archive into a FlowState Workspace + embedded FCS byte entries.
 * Pure, side-effect-free; never mutates global state.
 */
export function importKaluzaAnalysis(bytes: Uint8Array, fileName = 'kaluza.analysis'): KaluzaImportResult {
  const warnings: string[] = [];

  const safe = checkZipSafety(bytes);
  if (!safe.ok) {
    throw new Error(
      /zip bomb|safety limit/i.test(safe.reason ?? '')
        ? safe.reason!
        : `Not a readable Kaluza .analysis archive: ${safe.reason ?? 'damaged or incomplete ZIP container'}.`,
    );
  }

  let entries: Record<string, Uint8Array>;
  try {
    entries = unzipSync(bytes, {
      filter: (e) => !/(^|\/)(__MACOSX\/|\._)/.test(e.name),
    });
  } catch (e) {
    throw new Error(`Not a readable Kaluza .analysis archive: ${String((e as Error)?.message ?? e).slice(0, 100)}`);
  }

  const entryNames = Object.keys(entries);

  // 1. Verify optional *.app manifest (byte length + IEEE CRC-32)
  let manifestVerified = false;
  const appEntryName = entryNames.find((n) => n.toLowerCase().endsWith('.app'));
  if (appEntryName) {
    try {
      const appDoc = parseXml(decodeUtf8Bom(entries[appEntryName]));
      const appRoot = appDoc.children[0];
      if (appRoot && appRoot.name === 'Kaluza') {
        const listEl = child(appRoot, 'Entries');
        let allOk = true;
        for (const me of listEl ? childrenNamed(listEl, 'Entry') : []) {
          const name = child(me, 'Name')?.text?.trim() ?? '';
          const expectedLen = Number(child(me, 'Length')?.text ?? -1);
          const expectedCrc = (child(me, 'Checksum')?.text ?? '').trim().toLowerCase();
          const buf = entries[name];
          if (!buf) {
            allOk = false;
            warnings.push(`Manifest "${appEntryName}" lists "${name}", which is missing from the archive.`);
            continue;
          }
          if (expectedLen >= 0 && buf.byteLength !== expectedLen) {
            allOk = false;
            warnings.push(`Entry "${name}" size mismatch (${buf.byteLength} bytes vs manifest ${expectedLen}).`);
          }
          if (expectedCrc && crc32Hex(buf) !== expectedCrc) {
            allOk = false;
            warnings.push(`Entry "${name}" CRC-32 checksum mismatch (archive may have been modified or damaged).`);
          }
        }
        manifestVerified = allOk;
      }
    } catch {
      warnings.push(`Could not parse Kaluza manifest "${appEntryName}"; continuing with analysis XML.`);
    }
  }

  // 2. Locate and parse main <Analysis> XML
  let analysisRoot: XNode | null = null;
  for (const name of entryNames) {
    if (!name.toLowerCase().endsWith('.xml')) continue;
    try {
      const doc = parseXml(decodeUtf8Bom(entries[name]));
      const root = doc.children[0];
      if (root && root.name === 'Analysis') {
        analysisRoot = root;
        break;
      }
    } catch {
      /* ignore non-analysis XML */
    }
  }
  if (!analysisRoot) {
    throw new Error('Not a Kaluza .analysis archive: no <Analysis> XML document found inside the ZIP.');
  }

  const xmlVersion = analysisRoot.attrs['Version'] ?? '?';
  if (xmlVersion !== '201') {
    warnings.push(`Kaluza Analysis XML version "${xmlVersion}" differs from verified version 201; check imported gates and matrices.`);
  }

  const worklist = child(analysisRoot, 'Worklist');
  const topEntriesEl = worklist ? child(worklist, 'Entries') : undefined;
  const topEntries = topEntriesEl ? childrenNamed(topEntriesEl, 'Entry') : [];
  if (!topEntries.length) {
    throw new Error('Kaluza .analysis file contains no Worklist entries.');
  }

  const baseName = fileName.replace(/\.[^.\\/]+$/, '') || 'Kaluza Analysis';
  const topEntry = topEntries[0];
  const topProto = child(topEntry, 'Protocol');
  const protoTitle = topProto?.attrs['N']?.trim();
  const ws = emptyWorkspace();
  ws.name = protoTitle ? `${baseName} — ${protoTitle}` : baseName;

  // Collect dataset entries: composite children first, else direct top-level entries
  const childEntriesWrap = child(topEntry, 'Children');
  const childEntriesList = childEntriesWrap ? child(childEntriesWrap, 'Entries') : undefined;
  const childEntries = childEntriesList ? childrenNamed(childEntriesList, 'Entry') : [];
  const datasetEntries = childEntries.length > 0 ? childEntries : topEntries;

  const compIntern = new Map<string, CompDef>();
  const parsedDatasets: ParsedDataset[] = [];
  const embeddedFiles: KaluzaEmbeddedFile[] = [];
  const afChannelUnion = new Set<string>();

  for (let i = 0; i < datasetEntries.length; i++) {
    const entry = datasetEntries[i];
    const dsEl = child(entry, 'DataSet');
    const dsName = dsEl?.attrs['N']?.trim() || `Data Set ${i + 1}`;
    const segsEl = dsEl ? child(dsEl, 'Segments') : undefined;
    const segEl = segsEl ? child(segsEl, 'Segment') : undefined;
    const segmentFile = segEl?.attrs['N']?.trim() ?? '';
    const xmlKw = parseKeywords(dsEl);
    const xmlCols = parseColumnsFromXml(dsEl);
    const sampleId = uid('smp');

    let fcs: FcsDataset | null = null;
    let fcsBytes: Uint8Array | null = null;
    if (segmentFile && entries[segmentFile]) {
      fcsBytes = entries[segmentFile];
      try {
        const ab = fcsBytes.buffer.slice(fcsBytes.byteOffset, fcsBytes.byteOffset + fcsBytes.byteLength) as ArrayBuffer;
        fcs = parseFcs(ab);
      } catch (e) {
        warnings.push(`Data Set ${i + 1} ("${dsName}", ${segmentFile}): embedded FCS could not be parsed (${String((e as Error)?.message ?? e)}).`);
      }
    } else if (segmentFile) {
      warnings.push(`Data Set ${i + 1} ("${dsName}") references "${segmentFile}", which is not embedded in the archive; drop the FCS file to relink.`);
    }

    const keywords = fcs ? { ...xmlKw, ...fcs.keywords } : xmlKw;
    const channels: SampleChannel[] = fcs
      ? fcs.channels.map((c) => ({ name: c.name, label: c.label, range: c.range, ...(c.unit ? { unit: c.unit } : {}) }))
      : xmlCols;
    const eventCount = fcs ? fcs.eventCount : Number(keywords['$TOT'] ?? '0') || 0;
    const fName = keywords['$FIL']?.trim() || (segmentFile && !/^\d+\.fcs$/i.test(segmentFile) ? segmentFile : `${dsName}.fcs`);

    const entryProto = child(entry, 'Protocol');
    const { compDef, compChannelSet, hasNonZeroAf, afDetectors } = parseProtocolCompensation(
      entryProto ?? topProto,
      channels,
      dsName,
      compIntern,
    );
    if (hasNonZeroAf) {
      for (const d of afDetectors) afChannelUnion.add(d);
    }

    const { scales, detectorTypes } = parseMeasurementScales(entryProto ?? topProto);

    const info: Record<string, string> = {};
    if (keywords['$DATE']) info['Date'] = keywords['$DATE'];
    if (keywords['$CYT']) info['Cytometer'] = keywords['$CYT'];
    if (keywords['$FIL']) info['File'] = keywords['$FIL'];
    if (keywords['$SMNO']) info['Sample'] = keywords['$SMNO'];
    const guid = keywords['$GUID'] || keywords['GUID'] || undefined;

    const sampleRef: SampleRef = {
      id: sampleId,
      name: dsName,
      fileName: fName,
      fileSize: fcsBytes?.byteLength ?? 0,
      eventCount,
      channels,
      compId: compDef?.id ?? null,
      ...(Object.keys(info).length ? { info } : {}),
      ...(keywords['$CYT'] ? { instrument: instrumentKeyOf(keywords) } : {}),
      ...(guid ? { guid } : {}),
      ...(segmentFile ? { sourceUri: segmentFile } : {}),
      dataSource: fcs ? 'embedded' : 'missing',
    };
    ws.samples.push(sampleRef);
    if (fcs && fcsBytes) {
      embeddedFiles.push({ id: sampleId, name: fName, bytes: fcsBytes });
    }

    // Store channel labels (prefer FCS $PnS / XML Description)
    for (const c of channels) {
      if (c.label && !ws.channelLabels[c.name]) ws.channelLabels[c.name] = c.label;
    }

    parsedDatasets.push({
      index: i,
      entry,
      sampleId,
      name: dsName,
      fileName: fName,
      segmentFile,
      fcs,
      fcsBytes,
      channels,
      keywords,
      eventCount,
      compDef,
      compChannelSet,
      scales,
      detectorTypes,
      hasNonZeroAf,
      afDetectors,
    });
  }

  ws.compensations = [...compIntern.values()];

  if (afChannelUnion.size > 0) {
    warnings.push(
      `Kaluza autofluorescence (<AF>) offsets detected on ${[...afChannelUnion].join(', ')}; standard spillover compensation (r · S⁻¹) is applied without AF offset subtraction.`,
    );
  }

  // Merge workspace default scales (from first dataset having each channel scale)
  for (const ds of parsedDatasets) {
    for (const [ch, sc] of ds.scales) {
      if (!ws.scales[ch]) ws.scales[ch] = sc;
    }
  }

  // 3. Parse Gates from composite root Protocol (plus any child Protocol gates in single-sample files)
  interface RawGate {
    dsIdx: number;
    name: string;
    parentKey: string | null;
    node: XNode;
    order: number;
  }
  const rawGates: RawGate[] = [];
  const collectGates = (protoEl: XNode | undefined, defaultDsIdx: number) => {
    const gEl = protoEl ? child(protoEl, 'Gates') : undefined;
    if (!gEl) return;
    for (const g of gEl.children) {
      // Verified rule: omitted @D defaults to 0 (or defaultDsIdx for child-level gates)
      const dAttr = g.attrs['D'];
      const dsIdx = dAttr !== undefined ? Number(dAttr) : defaultDsIdx;
      if (!Number.isInteger(dsIdx) || dsIdx < 0 || dsIdx >= parsedDatasets.length) continue;
      const name = g.attrs['N']?.trim() || `Gate ${rawGates.length + 1}`;
      const parentName = g.attrs['G']?.trim();
      const parentDs = g.attrs['J'] !== undefined ? Number(g.attrs['J']) : dsIdx;
      const parentKey = parentName ? `${parentDs}:${parentName}` : null;
      rawGates.push({ dsIdx, name, parentKey, node: g, order: rawGates.length });
    }
  };
  collectGates(topProto, 0);
  if (rawGates.length === 0) {
    for (let i = 0; i < datasetEntries.length; i++) {
      collectGates(child(datasetEntries[i], 'Protocol'), i);
    }
  }

  // Topological sort so parents precede children
  const rawByKey = new Map<string, RawGate>();
  for (const rg of rawGates) rawByKey.set(`${rg.dsIdx}:${rg.name}`, rg);
  const visited = new Set<string>();
  const orderedGates: RawGate[] = [];
  const visit = (rg: RawGate, stack: Set<string>) => {
    const key = `${rg.dsIdx}:${rg.name}`;
    if (visited.has(key) || stack.has(key)) return;
    stack.add(key);
    if (rg.parentKey && rawByKey.has(rg.parentKey)) {
      visit(rawByKey.get(rg.parentKey)!, stack);
    }
    stack.delete(key);
    visited.add(key);
    orderedGates.push(rg);
  };
  for (const rg of rawGates) visit(rg, new Set());

  const popIdByKey = new Map<string, string>();
  const unsupportedTags = new Map<string, number>();
  let unsupportedGates = 0;

  for (const rg of orderedGates) {
    const key = `${rg.dsIdx}:${rg.name}`;
    const ds = parsedDatasets[rg.dsIdx];
    const g = rg.node;
    const tag = g.name;

    if (tag !== 'P' && tag !== 'R' && tag !== 'L') {
      unsupportedGates++;
      unsupportedTags.set(tag, (unsupportedTags.get(tag) ?? 0) + 1);
      continue;
    }

    const parentId = rg.parentKey ? popIdByKey.get(rg.parentKey) ?? null : null;
    if (rg.parentKey && !parentId) {
      warnings.push(`Gate "${rg.name}" (Data Set ${rg.dsIdx + 1}) skipped because parent gate "${rg.parentKey}" could not be imported.`);
      continue;
    }

    const axesWrap = child(g, 'A');
    const axes = axesWrap ? childrenNamed(axesWrap, 'A') : [];
    const pts = parseKaluzaPoints(g);

    // Determine whether an explicitly uncompensated (S="I") fluorescence channel needs comp: 'none'
    const wantsUncomp = axes.some((a) => a.attrs['S'] === 'I' && ds.compChannelSet.has(a.attrs['M']?.trim() ?? ''));
    const compOverride = wantsUncomp ? { comp: 'none' as const } : {};

    let geom: GateGeom | null = null;
    if (tag === 'P') {
      if (axes.length < 2 || pts.length < 3) {
        warnings.push(`Polygon gate "${rg.name}" (Data Set ${rg.dsIdx + 1}) has incomplete axes or fewer than 3 vertices; skipped.`);
        continue;
      }
      const x = axes[0].attrs['M']?.trim();
      const y = axes[1].attrs['M']?.trim();
      if (!x || !y) continue;
      // Kaluza stores polygon/128-vertex ellipse points in linear data space; strict avoids clamping off-scale events inside
      const xScale = ds.scales.get(x) ?? ws.scales[x];
      const yScale = ds.scales.get(y) ?? ws.scales[y];
      geom = {
        type: 'polygon',
        x,
        y,
        points: pts,
        ...(xScale || yScale ? { scales: { ...(xScale ? { x: xScale } : {}), ...(yScale ? { y: yScale } : {}) } } : {}),
        strict: true,
        ...compOverride,
      };
    } else if (tag === 'R') {
      if (axes.length < 2 || pts.length < 2) {
        warnings.push(`Rectangle gate "${rg.name}" (Data Set ${rg.dsIdx + 1}) has incomplete coordinates; skipped.`);
        continue;
      }
      const x = axes[0].attrs['M']?.trim();
      const y = axes[1].attrs['M']?.trim();
      if (!x || !y) continue;
      geom = {
        type: 'rect',
        x,
        y,
        xmin: Math.min(pts[0][0], pts[1][0]),
        xmax: Math.max(pts[0][0], pts[1][0]),
        ymin: Math.min(pts[0][1], pts[1][1]),
        ymax: Math.max(pts[0][1], pts[1][1]),
        ...compOverride,
      };
    } else if (tag === 'L') {
      if (axes.length < 1 || pts.length < 2) {
        warnings.push(`Linear range gate "${rg.name}" (Data Set ${rg.dsIdx + 1}) has incomplete bounds; skipped.`);
        continue;
      }
      const x = axes[0].attrs['M']?.trim();
      if (!x) continue;
      geom = {
        type: 'range',
        x,
        min: Math.min(pts[0][0], pts[1][0]),
        max: Math.max(pts[0][0], pts[1][0]),
        ...compOverride,
      };
    }

    if (!geom) continue;

    const popId = uid('pop');
    const pop: Population = {
      id: popId,
      name: rg.name,
      parentId,
      gate: geom,
      color: parseKaluzaColor(g.attrs['C'], ws.populations.length),
      scope: { samples: [ds.sampleId] },
    };
    ws.populations.push(pop);
    popIdByKey.set(key, popId);
  }

  if (unsupportedGates > 0) {
    const detail = [...unsupportedTags.entries()].map(([t, n]) => `<${t}> (${n})`).join(', ');
    warnings.push(`Skipped ${unsupportedGates} unsupported Kaluza gate(s): ${detail}.`);
  }

  // Note linked gate constraints (informational)
  const constraintsEl = topProto ? child(topProto, 'GateConstraints') : undefined;
  const linkedGateGroups = constraintsEl ? childrenNamed(constraintsEl, 'Linked').length : 0;

  // 4. Build Worksheets from Kaluza <PlotSheet> elements
  const sheetsEl = topProto ? child(topProto, 'Sheets') : undefined;
  const plotSheets = sheetsEl ? childrenNamed(sheetsEl, 'PlotSheet') : [];
  const builtSheets: Worksheet[] = [];

  for (const shEl of plotSheets) {
    const shName = shEl.attrs['N']?.trim() || `Sheet ${builtSheets.length + 1}`;
    const nodes = childrenNamed(shEl, 'Node');
    if (!nodes.length) continue;

    // Skip auto-generated NxN COMPENSATION matrix preview sheets (e.g. 81 ungated scatter plots)
    const isCompSheet = /^COMPENSATION$/i.test(shName) && nodes.length > 25;
    if (isCompSheet) {
      warnings.push(`Skipped Kaluza "${shName}" diagnostic matrix sheet (${nodes.length} plots; use the Compensation tab in FlowState).`);
      continue;
    }

    const sh = newWorksheet(shName);
    const g = sh.grid;
    const snap = (v: number) => Math.max(g, Math.round(v / g) * g);
    const W = snap((ws.style.plotW ?? 60) * MM);
    const H = snap((ws.style.plotH ?? 54) * MM);
    const perRow = 3;

    let idx = 0;
    for (const node of nodes) {
      const plotEl = node.children.find((c) => c.name === 'S' || c.name === 'H');
      if (!plotEl) continue;
      const dsIdx = plotEl.attrs['D'] !== undefined ? Number(plotEl.attrs['D']) : 0;
      const ds = parsedDatasets[dsIdx];
      if (!ds) continue;

      const xEl = child(plotEl, 'X');
      const yEl = child(plotEl, 'Y');
      const xParam = xEl?.attrs['M']?.trim();
      if (!xParam) continue;
      const isHist = plotEl.name === 'H';
      const yParam = isHist ? xParam : yEl?.attrs['M']?.trim() || xParam;

      const parentName = plotEl.attrs['G']?.trim();
      const parentDs = plotEl.attrs['J'] !== undefined ? Number(plotEl.attrs['J']) : dsIdx;
      const parentPop = parentName ? popIdByKey.get(`${parentDs}:${parentName}`) ?? 'root' : 'root';

      const opts = defaultPlotOptions();
      opts.fontSize = ws.style.fontSize || opts.fontSize;
      opts.titleMode = 'custom';
      opts.title = `${ds.name} [${parentName ?? 'All'}]`;
      // Apply dataset-specific scales when they differ from workspace default
      const xSc = ds.scales.get(xParam);
      if (xSc && JSON.stringify(xSc) !== JSON.stringify(ws.scales[xParam])) opts.xScale = xSc;
      if (!isHist) {
        const ySc = ds.scales.get(yParam);
        if (ySc && JSON.stringify(ySc) !== JSON.stringify(ws.scales[yParam])) opts.yScale = ySc;
      }

      const col = idx % perRow;
      const row = Math.floor(idx / perRow);
      const item: PlotItem = {
        id: uid('plot'),
        kind: 'plot',
        plotType: isHist ? 'histogram' : 'pseudo',
        xParam,
        yParam,
        layers: [{ id: uid('ly'), sample: ds.sampleId, population: parentPop }],
        options: opts,
        x: g * 2 + col * (W + g),
        y: g * 2 + row * (H + g),
        w: W,
        h: H,
      };
      sh.items.push(item);
      idx++;
    }

    if (sh.items.length > 0) {
      const rows = Math.ceil(sh.items.length / perRow);
      const neededH = g * 4 + rows * (H + g);
      if (neededH > sh.page.h) sh.page = { ...sh.page, h: snap(neededH) };
      builtSheets.push(sh);
    }
  }

  if (builtSheets.length > 0) {
    ws.worksheets = builtSheets;
  }

  return {
    workspace: ws,
    embeddedFiles,
    warnings,
    manifestVerified,
    unsupportedGates,
    linkedGateGroups,
    hasAutofluorescence: afChannelUnion.size > 0,
  };
}
