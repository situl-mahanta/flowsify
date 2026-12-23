// SPDX-License-Identifier: AGPL-3.0-only
// Pure content-sniffing file type detector + bounded ZIP safety checks.
// Never trusts file extension alone; inspects magic bytes & bounded text headers.
// No React, Zustand, or DOM imports.
import { strFromU8, unzipSync } from 'fflate';
import { looksLikeEventTable } from './eventtable';
import { isFlowJoWorkspaceXml } from './flowjo';
import { sniffMatrix } from './matrixio';
import { APP_NAME, LEGACY_APP_NAMES } from './model';
import { isNrbf } from './nrbf';

export type SniffedFileKind =
  | 'fcs'
  | 'flowjo-wsp'
  | 'flowjo-v11'
  | 'gatingml'
  | 'flowstate-json'
  | 'zip'
  | 'matrix'
  | 'event-table'
  | 'kaluza-analysis'
  | 'kaluza-protocol'
  | 'kaluza-composite'
  | 'kaluza-compensation'
  | 'unknown';

export interface SniffResult {
  kind: SniffedFileKind;
  /** True when the detected content type disagrees with the filename extension */
  extensionMismatch: boolean;
  /** Short diagnostic note for logs / error messages */
  detail: string;
}

/** Maximum decompressed/compressed ratio allowed when inspecting untrusted ZIP containers (zip-bomb guard). */
export const DEFAULT_MAX_ZIP_RATIO = 100;
/** Maximum total uncompressed bytes allowed during ZIP sniff/inspection (default 2 GB). */
export const DEFAULT_MAX_UNCOMPRESSED_BYTES = 2 * 1024 * 1024 * 1024;

/** Check ZIP central directory / local headers against a zip-bomb ratio and uncompressed size cap before inflating. */
export function checkZipSafety(
  bytes: Uint8Array,
  opts: { maxRatio?: number; maxUncompressedBytes?: number } = {},
): { ok: boolean; reason?: string; totalUncompressed: number; entryCount: number } {
  const maxRatio = opts.maxRatio ?? DEFAULT_MAX_ZIP_RATIO;
  const maxUncomp = opts.maxUncompressedBytes ?? DEFAULT_MAX_UNCOMPRESSED_BYTES;
  if (bytes.length < 22) return { ok: false, reason: 'Truncated ZIP file (smaller than 22 bytes).', totalUncompressed: 0, entryCount: 0 };

  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // Locate End of Central Directory (EOCD) signature 0x06054b50 scanning backwards up to 65557 bytes
  const minPos = Math.max(0, bytes.length - 65557);
  let eocd = -1;
  for (let i = bytes.length - 22; i >= minPos; i--) {
    if (dv.getUint32(i, true) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) return { ok: false, reason: 'Invalid ZIP container (missing End of Central Directory record).', totalUncompressed: 0, entryCount: 0 };

  const cdEntries = dv.getUint16(eocd + 10, true);
  const cdSize = dv.getUint32(eocd + 12, true);
  const cdOffset = dv.getUint32(eocd + 16, true);
  if (cdOffset + cdSize > bytes.length) {
    return { ok: false, reason: 'Corrupt ZIP container (central directory extends past end of file).', totalUncompressed: 0, entryCount: 0 };
  }

  let pos = cdOffset;
  let totalUncomp = 0;
  let totalComp = 0;
  let count = 0;
  while (pos + 46 <= cdOffset + cdSize && count < cdEntries) {
    if (dv.getUint32(pos, true) !== 0x02014b50) {
      return { ok: false, reason: `Corrupt ZIP central directory entry at offset ${pos}.`, totalUncompressed: totalUncomp, entryCount: count };
    }
    const compSize = dv.getUint32(pos + 20, true);
    const uncompSize = dv.getUint32(pos + 24, true);
    const nameLen = dv.getUint16(pos + 28, true);
    const extraLen = dv.getUint16(pos + 30, true);
    const commentLen = dv.getUint16(pos + 32, true);
    totalComp += compSize;
    totalUncomp += uncompSize;
    count++;
    if (totalUncomp > maxUncomp) {
      return {
        ok: false,
        reason: `ZIP uncompressed size (${Math.round(totalUncomp / 1e6)} MB) exceeds safety limit (${Math.round(maxUncomp / 1e6)} MB).`,
        totalUncompressed: totalUncomp,
        entryCount: count,
      };
    }
    if (compSize > 0 && uncompSize / compSize > maxRatio && uncompSize > 10 * 1024 * 1024) {
      return {
        ok: false,
        reason: `Suspicious ZIP decompression ratio (${Math.round(uncompSize / compSize)}:1 > ${maxRatio}:1); refused as potential zip bomb.`,
        totalUncompressed: totalUncomp,
        entryCount: count,
      };
    }
    pos += 46 + nameLen + extraLen + commentLen;
  }
  if (totalComp > 0 && totalUncomp / totalComp > maxRatio && totalUncomp > 10 * 1024 * 1024) {
    return {
      ok: false,
      reason: `Suspicious overall ZIP decompression ratio (${Math.round(totalUncomp / totalComp)}:1 > ${maxRatio}:1); refused as potential zip bomb.`,
      totalUncompressed: totalUncomp,
      entryCount: count,
    };
  }
  return { ok: true, totalUncompressed: totalUncomp, entryCount: count };
}

/** True when bytes start with a valid FCS 2.0 / 3.0 / 3.1 / 3.2 magic header ("FCS2." / "FCS3."). */
export function hasFcsMagic(head: Uint8Array): boolean {
  if (head.length < 10) return false;
  return (
    head[0] === 0x46 && // 'F'
    head[1] === 0x43 && // 'C'
    head[2] === 0x53 && // 'S'
    (head[3] === 0x32 || head[3] === 0x33) && // '2' or '3'
    head[4] === 0x2e // '.'
  );
}

/** True when bytes start with a PKZIP local file header ("PK\x03\x04") or empty archive ("PK\x05\x06"). */
export function hasZipMagic(head: Uint8Array): boolean {
  if (head.length < 4) return false;
  return head[0] === 0x50 && head[1] === 0x4b && ((head[2] === 0x03 && head[3] === 0x04) || (head[2] === 0x05 && head[3] === 0x06));
}

function isGatingMlXml(text: string): boolean {
  const s = text.slice(0, 4096);
  return /<\s*(?:[a-zA-Z0-9_-]+:)?Gating-ML[\s>]/.test(s) || /isac-net\.org\/std\/Gating-ML/i.test(s);
}

function isFlowStateJsonText(text: string): boolean {
  const trimmed = text.trimStart();
  if (!trimmed.startsWith('{')) return false;
  const head = trimmed.slice(0, 4096);
  const apps = [APP_NAME, ...LEGACY_APP_NAMES];
  return apps.some((a) => head.includes(`"app":"${a}"`) || head.includes(`"app": "${a}"`)) && /"samples"\s*:/.test(head);
}

function isMostlyPrintableText(head: Uint8Array): boolean {
  const n = Math.min(head.length, 2048);
  if (n === 0) return false;
  let bad = 0;
  for (let i = 0; i < n; i++) {
    const b = head[i];
    if (b === 0) return false;
    if (b < 0x09 || (b > 0x0d && b < 0x20)) bad++;
  }
  return bad / n < 0.05;
}

const KALUZA_EXT: Record<string, SniffedFileKind> = {
  '.analysis': 'kaluza-analysis',
  '.protocol': 'kaluza-protocol',
  '.composite': 'kaluza-composite',
  '.compensation': 'kaluza-compensation',
};

function extOf(fileName: string): string {
  const m = /\.[^.\\/]+$/.exec(fileName.trim().toLowerCase());
  return m ? m[0] : '';
}

/**
 * Detect file format from content bytes AND filename extension (content takes precedence over misleading extensions).
 * Pass at least the first 64 KB (or full buffer for small files <= 2 MB) in `head`.
 * For ZIP files, pass `fullZipBytes` (optional) if you want `.flowjo` vs generic `.zip` disambiguation.
 */
export function sniffFileBytes(
  fileName: string,
  head: Uint8Array,
  opts: { totalSize?: number; fullBytes?: Uint8Array } = {},
): SniffResult {
  const ext = extOf(fileName);
  const totalSize = opts.totalSize ?? opts.fullBytes?.length ?? head.length;

  // 1. Kaluza extensions (handled explicitly so they are never misrouted to FCS; full content decoding happens in Part B)
  if (ext in KALUZA_EXT) {
    const magic = hasZipMagic(head) ? 'ZIP container' : isNrbf(head) ? '.NET BinaryFormatter' : isMostlyPrintableText(head) ? 'text/XML' : 'binary';
    return {
      kind: KALUZA_EXT[ext],
      extensionMismatch: false,
      detail: `Kaluza ${ext} (${magic}, ${totalSize} bytes)`,
    };
  }

  // 2. FCS / LMD binary magic ("FCS2.0", "FCS3.0", "FCS3.1", "FCS3.2")
  if (hasFcsMagic(head)) {
    const expected = ext === '.fcs' || ext === '.lmd';
    return {
      kind: 'fcs',
      extensionMismatch: !expected && ext !== '',
      detail: `FCS header (${String.fromCharCode(...head.subarray(0, 6)).trim()})`,
    };
  }

  // 3. ZIP magic (PK\x03\x04): FlowJo v11 (.flowjo), FlowState bundle, or ZIP of FCS/WSP
  if (hasZipMagic(head)) {
    if (ext === '.flowjo') {
      return { kind: 'flowjo-v11', extensionMismatch: false, detail: 'FlowJo v11 ZIP archive' };
    }
    if (opts.fullBytes) {
      const safe = checkZipSafety(opts.fullBytes);
      if (safe.ok) {
        try {
          const names: string[] = [];
          const peek = unzipSync(opts.fullBytes, {
            filter: (e) => {
              if (/(^|\/)(__MACOSX\/|\._)/.test(e.name)) return false;
              names.push(e.name);
              // Inflate small .app manifest to sniff Kaluza .analysis archives even when renamed to .zip
              return e.name.toLowerCase().endsWith('.app') && e.originalSize <= 65536;
            },
          });
          if (names.some((k) => /(^|\/)workbench\.json$/i.test(k))) {
            return { kind: 'flowjo-v11', extensionMismatch: ext !== '.flowjo', detail: 'FlowJo v11 archive inside ZIP' };
          }
          for (const [k, v] of Object.entries(peek)) {
            if (k.toLowerCase().endsWith('.app') && strFromU8(v).includes('<Kaluza>')) {
              return { kind: 'kaluza-analysis', extensionMismatch: ext !== '.analysis', detail: 'Kaluza .analysis archive inside ZIP' };
            }
          }
        } catch {
          /* fall through to generic zip */
        }
      }
    }
    return { kind: 'zip', extensionMismatch: ext !== '.zip' && ext !== '.flowjo', detail: 'ZIP archive' };
  }

  // 4. .NET BinaryFormatter (MS-NRBF) — CytExpert .comp matrix
  if (isNrbf(head)) {
    if (sniffMatrix(fileName, head)) {
      return { kind: 'matrix', extensionMismatch: ext !== '.comp', detail: 'CytExpert binary compensation matrix (NRBF)' };
    }
  }

  // 5. Text-based formats (XML, JSON, Matrix, Event Table)
  if (isMostlyPrintableText(head)) {
    const text = strFromU8(head);
    if (isFlowJoWorkspaceXml(text)) {
      const expected = ext === '.wsp' || ext === '.xml';
      return { kind: 'flowjo-wsp', extensionMismatch: !expected, detail: 'FlowJo XML workspace (<Workspace>)' };
    }
    if (isGatingMlXml(text)) {
      return { kind: 'gatingml', extensionMismatch: ext !== '.xml', detail: 'Gating-ML XML' };
    }
    if (isFlowStateJsonText(text)) {
      return { kind: 'flowstate-json', extensionMismatch: ext !== '.json', detail: 'FlowState workspace JSON' };
    }
    // Compensation matrix (FlowJo .mtx XML or square delimited spillover table; matrices are small)
    if (totalSize <= 2 << 20 && sniffMatrix(fileName, head)) {
      const expected = ext === '.mtx' || ext === '.comp' || ext === '.txt' || ext === '.csv' || ext === '.tsv' || ext === '.xml';
      return { kind: 'matrix', extensionMismatch: !expected, detail: 'Compensation matrix' };
    }
    // Delimited event table (CSV / TSV / TXT)
    if (looksLikeEventTable(text, totalSize > head.length)) {
      const expected = ext === '.csv' || ext === '.tsv' || ext === '.txt';
      return { kind: 'event-table', extensionMismatch: !expected, detail: 'Delimited event table' };
    }
    // Plain JSON fallback when extension is .json (gives FlowState's clear "Not a FlowState workspace" / JSON error)
    if (ext === '.json') {
      return { kind: 'flowstate-json', extensionMismatch: false, detail: 'JSON file' };
    }
    if (ext === '.wsp') {
      return { kind: 'flowjo-wsp', extensionMismatch: false, detail: 'WSP file' };
    }
    if (ext === '.xml') {
      return { kind: 'gatingml', extensionMismatch: false, detail: 'XML file' };
    }
  }

  // 6. Extension fallbacks for damaged/malformed files so downstream loaders report format-specific errors
  if (ext === '.json') return { kind: 'flowstate-json', extensionMismatch: false, detail: 'JSON extension fallback' };
  if (ext === '.zip') return { kind: 'zip', extensionMismatch: false, detail: 'ZIP extension fallback' };
  if (ext === '.wsp') return { kind: 'flowjo-wsp', extensionMismatch: false, detail: 'WSP extension fallback' };
  if (ext === '.flowjo') return { kind: 'flowjo-v11', extensionMismatch: false, detail: 'FlowJo v11 extension fallback' };
  if (ext === '.xml') return { kind: 'gatingml', extensionMismatch: false, detail: 'XML extension fallback' };
  if (ext === '.fcs' || ext === '.lmd') return { kind: 'fcs', extensionMismatch: false, detail: 'FCS/LMD extension fallback' };

  return { kind: 'unknown', extensionMismatch: false, detail: `Unrecognized file (${totalSize} bytes)` };
}
