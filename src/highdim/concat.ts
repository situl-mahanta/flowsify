// SPDX-License-Identifier: AGPL-3.0-only
// Concatenate multiple samples/populations into a single pseudo-sample with common $PnN channels,
// sample_id & group_id channels, optional equal-N subsampling, and a reversible event index map.
import type { FcsChannel, FcsDataset } from '../core/fcs';
import { seededSampleIndices } from './rng';
import type { ConcatIndexMap, ConcatSummary } from './types';

export interface ConcatSourceSample {
  sampleId: string;
  sampleName: string;
  groupIndex: number; // 0 if unassigned, else 1..G
  channels: FcsChannel[];
  /** Compensated (or raw) column arrays aligned with `channels`. */
  data: Float32Array[];
  /** Sorted event indices to include (e.g. gated population indices); omit for all events. */
  eventIndices?: Uint32Array;
}

export interface ConcatOptions {
  /** Optional equal-N events per sample (seeded Fisher-Yates without replacement). */
  equalN?: number;
  seed?: number;
  /** Output pseudo-sample name. */
  name?: string;
}

export interface ConcatResult {
  dataset: FcsDataset;
  indexMap: ConcatIndexMap;
  summary: ConcatSummary;
  warnings: string[];
}

/**
 * Merge selected samples (and optional per-sample population event subsets) into one FcsDataset.
 * Intersects parameter names ($PnN) across all sources, warns on dropped mismatched channels,
 * appends `sample_id` (1..S) and `group_id` (0..G), and returns an index map for pushing results back.
 */
export function concatenateSamples(sources: ConcatSourceSample[], opts: ConcatOptions = {}): ConcatResult {
  if (sources.length < 2) {
    throw new Error('Select at least 2 samples to concatenate.');
  }
  const seed = opts.seed ?? 42;
  const warnings: string[] = [];

  // Intersect channel names ($PnN) preserving first sample's order
  const allChannelNames = new Set<string>();
  for (const s of sources) for (const c of s.channels) allChannelNames.add(c.name);
  const perSampleSets = sources.map((s) => new Set(s.channels.map((c) => c.name)));
  const commonNames = sources[0].channels
    .map((c) => c.name)
    .filter((name) => perSampleSets.every((set) => set.has(name)));

  const droppedChannels = [...allChannelNames].filter((name) => !commonNames.includes(name));
  if (droppedChannels.length) {
    warnings.push(
      `Dropped ${droppedChannels.length} channel${droppedChannels.length === 1 ? '' : 's'} not shared by all samples: ${droppedChannels.slice(0, 8).join(', ')}${droppedChannels.length > 8 ? `, +${droppedChannels.length - 8} more` : ''}.`,
    );
  }
  if (!commonNames.length) {
    throw new Error('Selected samples have no common parameters ($PnN) to concatenate.');
  }

  // Determine exact event indices taken from each source sample
  const chosenPerSample: Uint32Array[] = [];
  const counts: number[] = [];
  let totalEvents = 0;

  for (let si = 0; si < sources.length; si++) {
    const s = sources[si];
    const baseLen = s.data[0]?.length ?? 0;
    const baseIdx = s.eventIndices ?? (() => {
      const a = new Uint32Array(baseLen);
      for (let i = 0; i < baseLen; i++) a[i] = i;
      return a;
    })();

    let picked: Uint32Array;
    if (opts.equalN !== undefined && opts.equalN > 0) {
      const want = Math.floor(opts.equalN);
      if (baseIdx.length <= want) {
        if (baseIdx.length < want) {
          warnings.push(`${s.sampleName}: only ${baseIdx.length.toLocaleString()} events available (< ${want.toLocaleString()}); included all.`);
        }
        picked = baseIdx;
      } else {
        const sub = seededSampleIndices(baseIdx.length, want, seed + si * 7919, true);
        picked = new Uint32Array(sub.length);
        for (let j = 0; j < sub.length; j++) picked[j] = baseIdx[sub[j]];
      }
    } else {
      picked = baseIdx;
    }

    chosenPerSample.push(picked);
    counts.push(picked.length);
    totalEvents += picked.length;
  }

  if (totalEvents === 0) {
    throw new Error('No events available in the selected samples/population to concatenate.');
  }

  // Allocate common columns + sample_id + group_id
  const nCommon = commonNames.length;
  const outData: Float32Array[] = commonNames.map(() => new Float32Array(totalEvents));
  const sampleIdCol = new Float32Array(totalEvents);
  const groupIdCol = new Float32Array(totalEvents);

  const sampleIdx = new Int32Array(totalEvents);
  const eventIdx = new Int32Array(totalEvents);

  let offset = 0;
  for (let si = 0; si < sources.length; si++) {
    const s = sources[si];
    const picked = chosenPerSample[si];
    const m = picked.length;
    const colIndexByName = new Map<string, number>();
    s.channels.forEach((c, ci) => colIndexByName.set(c.name, ci));

    for (let ci = 0; ci < nCommon; ci++) {
      const srcCol = s.data[colIndexByName.get(commonNames[ci])!];
      const dstCol = outData[ci];
      for (let j = 0; j < m; j++) dstCol[offset + j] = srcCol[picked[j]];
    }
    const sidVal = si + 1;
    const gidVal = s.groupIndex;
    for (let j = 0; j < m; j++) {
      const pos = offset + j;
      sampleIdCol[pos] = sidVal;
      groupIdCol[pos] = gidVal;
      sampleIdx[pos] = si;
      eventIdx[pos] = picked[j];
    }
    offset += m;
  }

  outData.push(sampleIdCol, groupIdCol);

  const firstChanByName = new Map(sources[0].channels.map((c) => [c.name, c]));
  const outChannels: FcsChannel[] = commonNames.map((name, idx) => {
    const base = firstChanByName.get(name)!;
    // Use max range across sources so scale stays consistent
    let maxRange = base.range;
    for (const s of sources) {
      const match = s.channels.find((c) => c.name === name);
      if (match && match.range > maxRange) maxRange = match.range;
    }
    return { ...base, index: idx + 1, range: maxRange };
  });

  // Avoid collision if a source already had sample_id / group_id
  const sampleIdName = commonNames.includes('sample_id') ? 'concat_sample_id' : 'sample_id';
  const groupIdName = commonNames.includes('group_id') ? 'concat_group_id' : 'group_id';
  outChannels.push(
    {
      index: outChannels.length + 1,
      name: sampleIdName,
      label: 'Sample ID',
      range: sources.length + 1,
      bits: 32,
      logDecades: 0,
      logOffset: 0,
      gain: 1,
      displayHint: 'lin',
    },
    {
      index: outChannels.length + 2,
      name: groupIdName,
      label: 'Group ID',
      range: Math.max(2, ...sources.map((s) => s.groupIndex + 1)),
      bits: 32,
      logDecades: 0,
      logOffset: 0,
      gain: 1,
      displayHint: 'lin',
    },
  );

  const dataset: FcsDataset = {
    version: 'FCS3.1',
    eventCount: totalEvents,
    channels: outChannels,
    data: outData,
    keywords: {
      $FIL: `${opts.name ?? 'Concatenated'}.fcs`,
      $TOT: String(totalEvents),
      $PAR: String(outChannels.length),
      FLOWSTATE_CONCAT: '1',
      FLOWSTATE_CONCAT_SAMPLES: sources.map((s) => s.sampleName).join('|'),
    },
    warnings: [...warnings],
  };

  const indexMap: ConcatIndexMap = {
    sourceSampleIds: sources.map((s) => s.sampleId),
    sourceSampleNames: sources.map((s) => s.sampleName),
    sampleIdx,
    eventIdx,
    counts,
    totalEvents,
  };

  const summary: ConcatSummary = {
    kind: 'concat',
    sourceSampleIds: indexMap.sourceSampleIds,
    sourceSampleNames: indexMap.sourceSampleNames,
    commonChannels: commonNames,
    droppedChannels,
    totalEvents,
    perSampleCounts: counts,
    ...(opts.equalN ? { equalN: opts.equalN } : {}),
  };

  return { dataset, indexMap, summary, warnings };
}

/**
 * Push derived channel arrays computed on a concatenated pseudo-sample back to each original constituent sample.
 * Events in a source sample that were not included in the concatenation receive `NaN` (not fabricated).
 */
export function pushBackDerivedToSources(
  concatOutputs: Float32Array[],
  indexMap: ConcatIndexMap,
  sourceEventCounts: Map<string, number>,
): Map<string, Float32Array[]> {
  const result = new Map<string, Float32Array[]>();
  const nOut = concatOutputs.length;
  const perSource: (Float32Array[] | null)[] = indexMap.sourceSampleIds.map((sid) => {
    const nEv = sourceEventCounts.get(sid);
    if (nEv === undefined) return null;
    const cols = Array.from({ length: nOut }, () => {
      const arr = new Float32Array(nEv);
      arr.fill(NaN);
      return arr;
    });
    result.set(sid, cols);
    return cols;
  });

  const total = indexMap.totalEvents;
  for (let c = 0; c < nOut; c++) {
    const srcArr = concatOutputs[c];
    for (let i = 0; i < total; i++) {
      const target = perSource[indexMap.sampleIdx[i]];
      if (!target) continue;
      const ev = indexMap.eventIdx[i];
      if (ev >= 0 && ev < target[c].length) {
        target[c][ev] = srcArr[i];
      }
    }
  }
  return result;
}
