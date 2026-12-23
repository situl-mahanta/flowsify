// SPDX-License-Identifier: AGPL-3.0-only
// Pure, side-effect-free FCS-to-sample-reference matching (3-tier priority) and gate count-check logic.
// No React, Zustand, or DOM imports.
import type { GateGeom, Population, SampleRef, Workspace } from './model';

/** Candidate FCS dataset metadata extracted from a dropped/selected file. */
export interface FcsMatchCandidate {
  /** Caller-defined stable index or identifier for this file/dataset */
  key: string;
  /** Base file name (e.g. "Tube_001.fcs") */
  fileName: string;
  /** Optional relative path (e.g. "plate1/A1.fcs") for path-suffix tie-breaking */
  relativePath?: string;
  /** Total event count ($TOT) */
  eventCount: number;
  /** $FIL keyword if present */
  fil?: string;
  /** Sample GUID ($GUID / GUID) if present */
  guid?: string;
  /** $DATE keyword if present */
  date?: string;
  /** $BTIM keyword if present */
  btim?: string;
  /** Ordered list of $PnN parameter names */
  channels: string[];
  /** Dataset index within a multi-dataset file (e.g. LMD / multi-dataset FCS) */
  datasetIndex?: number;
}

export type MatchConfidence = 'exact' | 'guid' | 'probable';

export interface SampleMatchOutcome {
  /** Candidate index in the input array */
  candidateIndex: number;
  /** Matched sample id (absent when ambiguous or unmatched) */
  sampleId?: string;
  /** Confidence tier when uniquely matched */
  confidence?: MatchConfidence;
  /** Human-readable explanation of why it matched (or why it is ambiguous) */
  reason?: string;
  /** Candidate sample IDs when ambiguous (requires user confirmation; never matched silently) */
  ambiguousSampleIds?: string[];
  /** True when the matched file's $TOT differs from the workspace sample's stored eventCount */
  eventCountMismatch?: boolean;
}

export interface SampleMatchPlan {
  outcomes: SampleMatchOutcome[];
  /** Sample IDs that were uniquely matched (exact, guid, or probable) */
  matchedBySampleId: Map<string, { candidateIndex: number; confidence: MatchConfidence; reason: string; eventCountMismatch: boolean }>;
  /** Candidates with ambiguous matches that require explicit user confirmation */
  ambiguous: { candidateIndex: number; sampleIds: string[]; reason: string }[];
  /** Candidates that did not match any waiting sample */
  unmatched: number[];
}

/** Normalize FlowJo slash replacements ("/" and "\" -> "_") for parameter comparison. */
const normChannel = (s: string) => s.trim().replace(/[/\\]/g, '_').toLowerCase();

/** Extract lower-case base filename ignoring directory separators and URI encoding. */
export function baseFileName(p: string): string {
  const cleaned = p.trim().replace(/^file:/i, '');
  const last = cleaned.split(/[\\/]+/).filter(Boolean).pop() ?? cleaned;
  try {
    return decodeURIComponent(last).trim().toLowerCase();
  } catch {
    return last.trim().toLowerCase();
  }
}

/** Lower-case path segments of a path or file URI. */
export function uriPathSegments(p: string, isUri = false): string[] {
  const segs = (isUri ? p.trim().replace(/^file:/i, '') : p).split(/[\\/]+/).filter(Boolean);
  return segs.map((x) => {
    let v = x;
    if (isUri) {
      try {
        v = decodeURIComponent(x);
      } catch {
        /* keep raw */
      }
    }
    return v.trim().toLowerCase();
  });
}

/** Number of trailing path segments shared by two segment arrays. */
export function trailingPathMatch(a: string[], b: string[]): number {
  let k = 0;
  while (k < a.length && k < b.length && a[a.length - 1 - k] === b[b.length - 1 - k]) k++;
  return k;
}

const normStr = (s: string | undefined): string => (s ?? '').trim().toLowerCase();

function sampleDatasetIndex(s: SampleRef): number | undefined {
  const raw = s.info?.['Data set'];
  if (!raw) return undefined;
  const n = parseInt(raw, 10);
  return Number.isFinite(n) ? n : undefined;
}

/** True iff two ordered parameter lists have identical length and identical normalized $PnN names at every index. */
export function exactOrderedChannelsMatch(a: string[], b: string[]): boolean {
  if (a.length === 0 || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (normChannel(a[i]) !== normChannel(b[i])) return false;
  }
  return true;
}

/**
 * Resolve one-to-one mutual-best assignments from a set of candidate->sample score tuples.
 * - Any tie among best samples for a candidate, or best candidates for a sample, is NOT silently resolved;
 *   it is reported as ambiguous so the user can confirm.
 */
function resolveMutualUnique(
  candIndices: number[],
  sampleIndices: number[],
  scoreFn: (ci: number, si: number) => number[] | null,
): { pairs: [number, number][]; ambiguous: { ci: number; sis: number[] }[] } {
  const cmp = (a: number[], b: number[]) => {
    for (let k = 0; k < a.length; k++) if (a[k] !== b[k]) return a[k] - b[k];
    return 0;
  };
  const pairs: [number, number][] = [];
  let remC = [...candIndices];
  let remS = [...sampleIndices];

  for (;;) {
    const bestFor = <T,>(items: T[], getScore: (x: T) => number[] | null): { best: T | null; tied: T[] } => {
      let bestScore: number[] | null = null;
      let tied: T[] = [];
      for (const item of items) {
        const sc = getScore(item);
        if (!sc) continue;
        if (!bestScore) {
          bestScore = sc;
          tied = [item];
        } else {
          const d = cmp(sc, bestScore);
          if (d > 0) {
            bestScore = sc;
            tied = [item];
          } else if (d === 0) {
            tied.push(item);
          }
        }
      }
      return { best: tied.length === 1 ? tied[0] : null, tied };
    };

    const round: [number, number][] = [];
    for (const ci of remC) {
      const sBest = bestFor(remS, (si) => scoreFn(ci, si));
      if (sBest.best === null) continue;
      const cBest = bestFor(remC, (cj) => scoreFn(cj, sBest.best!));
      if (cBest.best === ci) round.push([ci, sBest.best]);
    }
    if (!round.length) break;
    for (const p of round) pairs.push(p);
    const usedC = new Set(round.map((p) => p[0]));
    const usedS = new Set(round.map((p) => p[1]));
    remC = remC.filter((ci) => !usedC.has(ci));
    remS = remS.filter((si) => !usedS.has(si));
  }

  // Remaining candidates that had >= 1 qualifying sample are ambiguous (tied with another sample or another candidate)
  const ambiguous: { ci: number; sis: number[] }[] = [];
  for (const ci of remC) {
    const sis = remS.filter((si) => scoreFn(ci, si) !== null);
    if (sis.length) ambiguous.push({ ci, sis });
  }
  return { pairs, ambiguous };
}

/**
 * Match dropped/selected FCS files against waiting (unloaded) workspace sample references using strict 3-tier priority:
 *   1. Exact file name (case-insensitive, ignoring directory path); multi-sample/file ties are broken by path suffix,
 *      $TOT, GUID/$FIL, $DATE, $BTIM, and remaining ties are returned as `ambiguous` (never silently picked).
 *   2. Sample GUID ($GUID / GUID) or $FIL keyword match (case-insensitive basename).
 *   3. Exact $TOT AND exact ordered $PnN channel list (flagged as `probable`).
 * Never matches on weaker evidence silently.
 */
export function matchFcsToReferences(candidates: FcsMatchCandidate[], waiting: SampleRef[]): SampleMatchPlan {
  const outcomes: SampleMatchOutcome[] = candidates.map((_, i) => ({ candidateIndex: i }));
  const matchedBySampleId = new Map<string, { candidateIndex: number; confidence: MatchConfidence; reason: string; eventCountMismatch: boolean }>();
  const ambiguousList: { candidateIndex: number; sampleIds: string[]; reason: string }[] = [];

  const freeC = new Set<number>(candidates.map((_, i) => i));
  const freeS = new Set<number>(waiting.map((_, i) => i));

  const claim = (ci: number, si: number, confidence: MatchConfidence, reason: string) => {
    const c = candidates[ci];
    const s = waiting[si];
    const eventCountMismatch = s.eventCount > 0 && c.eventCount > 0 && c.eventCount !== s.eventCount;
    freeC.delete(ci);
    freeS.delete(si);
    outcomes[ci] = {
      candidateIndex: ci,
      sampleId: s.id,
      confidence,
      reason,
      eventCountMismatch,
    };
    matchedBySampleId.set(s.id, { candidateIndex: ci, confidence, reason, eventCountMismatch });
  };

  const markAmbiguous = (ci: number, sis: number[], reason: string) => {
    const ids = sis.map((si) => waiting[si].id);
    freeC.delete(ci);
    outcomes[ci] = {
      candidateIndex: ci,
      ambiguousSampleIds: ids,
      reason,
    };
    ambiguousList.push({ candidateIndex: ci, sampleIds: ids, reason });
  };

  const agree = (a?: string, b?: string, norm: (s: string) => string = normStr) => {
    const na = a ? norm(a) : '';
    const nb = b ? norm(b) : '';
    if (!na || !nb) return 0;
    return na === nb ? 1 : -1;
  };

  const datasetCompatible = (c: FcsMatchCandidate, s: SampleRef) => {
    const sds = sampleDatasetIndex(s);
    return c.datasetIndex === undefined || sds === undefined || c.datasetIndex === sds;
  };

  // ---------------- Priority 1: Exact file name (case-insensitive, ignoring path) ----------------
  const byBase = new Map<string, { cands: number[]; samples: number[] }>();
  for (const si of freeS) {
    const b = baseFileName(waiting[si].fileName || waiting[si].sourceUri || '');
    if (!b) continue;
    const g = byBase.get(b) ?? { cands: [], samples: [] };
    g.samples.push(si);
    byBase.set(b, g);
  }
  for (const ci of freeC) {
    const b = baseFileName(candidates[ci].fileName);
    const g = byBase.get(b);
    if (g) g.cands.push(ci);
  }
  for (const g of byBase.values()) {
    if (!g.cands.length || !g.samples.length) continue;
    const { pairs, ambiguous } = resolveMutualUnique(g.cands, g.samples, (ci, si) => {
      const c = candidates[ci];
      const s = waiting[si];
      if (!datasetCompatible(c, s)) return null;
      const cPath = uriPathSegments(c.relativePath || c.fileName, false);
      const sPath = uriPathSegments(s.sourceUri || s.fileName, !!s.sourceUri);
      const pathScore = trailingPathMatch(cPath, sPath);
      const guidScore = agree(c.guid, s.guid);
      const totScore = c.eventCount > 0 && s.eventCount > 0 ? (c.eventCount === s.eventCount ? 1 : -1) : 0;
      const kwScore = agree(c.fil, s.info?.['File'], baseFileName) + agree(c.date, s.info?.['Date']) + agree(c.btim, s.info?.['Start']);
      const chScore = exactOrderedChannelsMatch(c.channels, s.channels.map((x) => x.name)) ? 1 : 0;
      return [pathScore, guidScore, totScore, kwScore, chScore];
    });
    for (const [ci, si] of pairs) claim(ci, si, 'exact', 'exact file name');
    for (const a of ambiguous) {
      markAmbiguous(a.ci, a.sis, 'multiple samples share this file name and could not be told apart');
    }
  }

  // ---------------- Priority 2: Sample GUID or $FIL keyword ----------------
  if (freeC.size && freeS.size) {
    const { pairs, ambiguous } = resolveMutualUnique([...freeC], [...freeS], (ci, si) => {
      const c = candidates[ci];
      const s = waiting[si];
      if (!datasetCompatible(c, s)) return null;
      const guidHit = !!c.guid && !!s.guid && normStr(c.guid) === normStr(s.guid);
      const sFil = s.info?.['File'] ? baseFileName(s.info['File']) : '';
      const cFil = c.fil ? baseFileName(c.fil) : '';
      const filHit = !!cFil && !!sFil && cFil === sFil;
      if (!guidHit && !filHit) return null;
      // If dates or start times are both known and conflict, do not match via $FIL alone
      if (!guidHit && (agree(c.date, s.info?.['Date']) < 0 || agree(c.btim, s.info?.['Start']) < 0)) return null;
      const totScore = c.eventCount > 0 && s.eventCount > 0 ? (c.eventCount === s.eventCount ? 1 : -1) : 0;
      const dtScore = agree(c.date, s.info?.['Date']) + agree(c.btim, s.info?.['Start']);
      const chScore = exactOrderedChannelsMatch(c.channels, s.channels.map((x) => x.name)) ? 1 : 0;
      return [guidHit ? 2 : 1, totScore, dtScore, chScore];
    });
    for (const [ci, si] of pairs) {
      const c = candidates[ci];
      const s = waiting[si];
      const guidHit = !!c.guid && !!s.guid && normStr(c.guid) === normStr(s.guid);
      claim(ci, si, 'guid', guidHit ? 'sample GUID ($GUID)' : '$FIL keyword');
    }
    for (const a of ambiguous) {
      markAmbiguous(a.ci, a.sis, 'GUID / $FIL matches multiple samples');
    }
  }

  // ---------------- Priority 3: Exact $TOT AND exact ordered $PnN list (flagged "probable") ----------------
  if (freeC.size && freeS.size) {
    const { pairs, ambiguous } = resolveMutualUnique([...freeC], [...freeS], (ci, si) => {
      const c = candidates[ci];
      const s = waiting[si];
      if (!datasetCompatible(c, s)) return null;
      if (!(c.eventCount > 0) || s.eventCount !== c.eventCount) return null;
      const sCh = s.channels.map((x) => x.name);
      if (!exactOrderedChannelsMatch(c.channels, sCh)) return null;
      // Reject if $DATE or $BTIM are both known and contradict each other
      if (agree(c.date, s.info?.['Date']) < 0 || agree(c.btim, s.info?.['Start']) < 0) return null;
      const dtScore = agree(c.date, s.info?.['Date']) + agree(c.btim, s.info?.['Start']);
      return [1, dtScore];
    });
    for (const [ci, si] of pairs) {
      claim(ci, si, 'probable', 'probable ($TOT + ordered $PnN channels)');
    }
    for (const a of ambiguous) {
      markAmbiguous(a.ci, a.sis, 'probable match ($TOT + ordered $PnN) is ambiguous across multiple samples');
    }
  }

  const unmatched = [...freeC].sort((a, b) => a - b);
  return { outcomes, matchedBySampleId, ambiguous: ambiguousList, unmatched };
}

// ------------------------------------------------------------------ Count-check evaluation

export type CountCheckGateKind = 'root' | GateGeom['type'];

export interface CountCheckRow {
  sampleId: string;
  sampleName: string;
  popId: string;
  path: string;
  gateType: CountCheckGateKind;
  /** True for exact algebraic gates (root, rect, range, split, quadrant, bool) where |diff| > 0 should be flagged */
  isExactGate: boolean;
  stored: number;
  computed: number | null;
  /** Signed difference: computed - stored (null when sample is unloaded) */
  diff: number | null;
  /** Relative difference in percent: 100 * (computed - stored) / stored */
  relDiffPct: number | null;
  /** Flagged when |diff| > 0 on exact-gate types, or |relDiffPct| > relTolPct on grid/approximated gates */
  flagged: boolean;
  /** Concise explanation of known cause when diff != 0 */
  note: string;
}

export interface CountCheckSummary {
  rows: CountCheckRow[];
  compared: number;
  unloaded: number;
  exactMismatches: number;
  flaggedCount: number;
}

const EXACT_GATE_TYPES = new Set<CountCheckGateKind>(['root', 'rect', 'range', 'split', 'quadrant', 'bool']);

export function isExactGateType(t: CountCheckGateKind): boolean {
  return EXACT_GATE_TYPES.has(t);
}

/** Human-readable cause note for a non-zero count difference on a given gate type. */
export function explainCountDiff(gateType: CountCheckGateKind, diff: number, source: 'flowjo' | 'kaluza' = 'flowjo'): string {
  if (diff === 0) return '';
  if (gateType === 'root') {
    return 'Total event count differs from workspace — verify that the linked FCS file matches the original acquisition.';
  }
  if (gateType === 'polygon') {
    return source === 'flowjo'
      ? 'Small diffs can occur from FlowJo 256/1024 display-grid evaluation or boundary-event inclusion on polygon edges.'
      : 'Check polygon coordinate space (display vs raw) and boundary inclusion.';
  }
  if (gateType === 'ellipse') {
    return source === 'flowjo'
      ? 'FlowJo ellipse boundary math is undocumented (256-grid foci/edge approximation); minor differences are expected.'
      : 'Check ellipse transform parameters and boundary inclusion.';
  }
  if (gateType === 'bool') {
    return 'Boolean gate depends on child/ancestor gates; check flagged upstream gates first.';
  }
  return source === 'flowjo'
    ? 'Exact-gate mismatch (|diff| > 0): check compensation matrix, transform/time scaling, or whether the gate or FCS file changed.'
    : 'Exact-gate mismatch (|diff| > 0): check compensation, autofluorescence order, or coordinate transform.';
}

/**
 * Evaluate stored vs computed gate counts across a workspace's samples and populations.
 * Pure function: callers pass `getComputed(sampleId, popId)` returning a number when loaded or `null` when unloaded.
 */
export function evaluateCountCheck(
  ws: Workspace,
  storedCounts: Record<string, Record<string, number>>,
  getComputed: (sampleId: string, popId: string) => number | null,
  opts: { relTolPct?: number; source?: 'flowjo' | 'kaluza' } = {},
): CountCheckSummary {
  const relTol = opts.relTolPct ?? 1;
  const source = opts.source ?? 'flowjo';
  const popMap = new Map<string, Population>(ws.populations.map((p) => [p.id, p]));
  const pathOf = (pid: string): string => {
    if (pid === 'root') return 'All Events';
    const parts: string[] = [];
    const seen = new Set<string>();
    let cur = popMap.get(pid);
    while (cur && !seen.has(cur.id)) {
      parts.unshift(cur.name);
      seen.add(cur.id);
      cur = cur.parentId ? popMap.get(cur.parentId) : undefined;
    }
    return parts.join(' / ');
  };

  const rows: CountCheckRow[] = [];
  let compared = 0;
  let unloaded = 0;
  let exactMismatches = 0;
  let flaggedCount = 0;

  for (const s of ws.samples) {
    const sc = storedCounts[s.id];
    if (!sc) continue;
    for (const pid of ['root', ...ws.populations.map((p) => p.id)]) {
      const stored = sc[pid];
      if (stored === undefined || stored < 0) continue;
      const pop = pid === 'root' ? undefined : popMap.get(pid);
      if (pid !== 'root' && !pop) continue;
      const g = pop ? pop.overrides?.[s.id] ?? pop.gate : undefined;
      const gateType: CountCheckGateKind = pid === 'root' ? 'root' : g!.type;
      const exact = isExactGateType(gateType);
      const computed = getComputed(s.id, pid);
      if (computed === null) {
        unloaded++;
        rows.push({
          sampleId: s.id,
          sampleName: s.name,
          popId: pid,
          path: pathOf(pid),
          gateType,
          isExactGate: exact,
          stored,
          computed: null,
          diff: null,
          relDiffPct: null,
          flagged: false,
          note: 'no data (FCS not loaded)',
        });
        continue;
      }
      compared++;
      const diff = computed - stored;
      const relDiffPct = stored > 0 ? (100 * diff) / stored : computed === 0 ? 0 : Infinity;
      const flagged = exact ? Math.abs(diff) > 0 : Math.abs(relDiffPct) > relTol;
      if (exact && Math.abs(diff) > 0) exactMismatches++;
      if (flagged) flaggedCount++;
      rows.push({
        sampleId: s.id,
        sampleName: s.name,
        popId: pid,
        path: pathOf(pid),
        gateType,
        isExactGate: exact,
        stored,
        computed,
        diff,
        relDiffPct,
        flagged,
        note: explainCountDiff(gateType, diff, source),
      });
    }
  }

  return { rows, compared, unloaded, exactMismatches, flaggedCount };
}
