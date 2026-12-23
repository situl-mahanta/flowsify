// SPDX-License-Identifier: AGPL-3.0-only
// FlowState — Fast partial-channel compensation for live slider interaction.
// Uses synchronous calculation for <= 200k events and offloads to FlowState's
// inline Web Worker pool when event count exceeds 200k.
import { compensateChannels, invertMatrixChecked } from '../core/compensation';
import { poolUsable, runInWorker, startPool } from './pool';

export const COMP_WORKER_THRESHOLD = 200_000;

export interface PartialCompResult {
  cond: number;
  /** Map from channel name -> newly compensated Float32Array */
  byName: Map<string, Float32Array>;
}

/**
 * Recompute ONLY the requested `targetNames` from raw sample data `rawData` and spillover matrix `spill`.
 * Throws synchronously (or rejects) if `spill` is singular or ill-conditioned (cond > 1e8).
 */
export async function computePartialComp(
  rawData: Float32Array[],
  channelIndex: Map<string, number>,
  matrixChannels: string[],
  spill: number[][],
  targetNames: string[],
  signal?: AbortSignal,
): Promise<PartialCompResult> {
  // Always validate invertibility & condition number up front (n <= ~30 is < 0.05 ms)
  const present: { matIdx: number; dsIdx: number; name: string }[] = [];
  for (let k = 0; k < matrixChannels.length; k++) {
    const di = channelIndex.get(matrixChannels[k]);
    if (di !== undefined && di >= 0) present.push({ matIdx: k, dsIdx: di, name: matrixChannels[k] });
  }
  if (present.length < 2) {
    return { cond: 1, byName: new Map() };
  }
  const sub = present.map((r) => present.map((c) => spill[r.matIdx][c.matIdx]));
  const { cond } = invertMatrixChecked(sub);

  const targetSet = new Set(targetNames);
  const targetCols: number[] = [];
  for (let i = 0; i < present.length; i++) {
    if (targetSet.has(present[i].name)) targetCols.push(i);
  }
  if (!targetCols.length) return { cond, byName: new Map() };

  const nEv = rawData[present[0].dsIdx]?.length ?? 0;
  const subIdx = present.map((p) => p.dsIdx);

  if (nEv > COMP_WORKER_THRESHOLD && poolUsable()) {
    const ok = await startPool();
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    if (ok) {
      const cols = present.map((p) => rawData[p.dsIdx]);
      const reply = await runInWorker({ type: 'compChannels', cols, spill: sub, targetCols }, [], signal);
      if (reply.compOut) {
        const byName = new Map<string, Float32Array>();
        for (const item of reply.compOut) {
          const p = present[item.col];
          if (p) byName.set(p.name, item.data);
        }
        return { cond: reply.cond ?? cond, byName };
      }
    }
  }

  const { channels } = compensateChannels(rawData, subIdx, sub, targetCols);
  const byName = new Map<string, Float32Array>();
  for (const p of present) {
    const arr = channels.get(p.dsIdx);
    if (arr) byName.set(p.name, arr);
  }
  return { cond, byName };
}
