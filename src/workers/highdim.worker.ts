// SPDX-License-Identifier: AGPL-3.0-only
// Dedicated Web Worker for long-running high-dimensional analysis jobs (DownSample, PCA, UMAP, tSNE, clustering).
// Dispatches generically through src/highdim/registry so adding new algorithms requires zero worker edits.
import { getHighDimAlgorithm } from '../highdim/registry';
import type { DerivedResult, HighDimInput, ProgressUpdate } from '../highdim/types';

export type HighDimWorkerRequest =
  | { type: 'run'; id: number; algorithmId: string; input: HighDimInput; params: Record<string, unknown> }
  | { type: 'cancel'; id: number };

export type HighDimWorkerMessage =
  | { type: 'progress'; id: number; update: ProgressUpdate }
  | { type: 'done'; id: number; result: DerivedResult }
  | { type: 'error'; id: number; error: string; aborted?: boolean };

const activeControllers = new Map<number, AbortController>();

const post = (msg: HighDimWorkerMessage, transfer: Transferable[] = []) =>
  (self as unknown as { postMessage(m: unknown, t: Transferable[]): void }).postMessage(msg, transfer);

self.onmessage = async (e: MessageEvent<HighDimWorkerRequest>) => {
  const m = e.data;
  if (m.type === 'cancel') {
    activeControllers.get(m.id)?.abort();
    activeControllers.delete(m.id);
    return;
  }
  if (m.type !== 'run') return;

  const alg = getHighDimAlgorithm(m.algorithmId);
  if (!alg) {
    post({ type: 'error', id: m.id, error: `Unknown high-dimensional algorithm "${m.algorithmId}"` });
    return;
  }

  const ac = new AbortController();
  activeControllers.set(m.id, ac);

  try {
    const valErr = alg.validate(m.params, { nEvents: m.input.nEvents, nFeatures: m.input.channels.length });
    if (valErr) {
      post({ type: 'error', id: m.id, error: valErr });
      return;
    }

    const result = await alg.run(
      m.input,
      m.params,
      (update) => {
        const transfer: Transferable[] = [];
        if (update.preview2d) transfer.push(update.preview2d.buffer);
        post({ type: 'progress', id: m.id, update }, transfer);
      },
      ac.signal,
    );

    const transfer: Transferable[] = [];
    const seen = new Set<ArrayBufferLike>();
    for (const ch of result.channels) {
      if (!seen.has(ch.values.buffer)) {
        seen.add(ch.values.buffer);
        transfer.push(ch.values.buffer);
      }
    }
    post({ type: 'done', id: m.id, result }, transfer);
  } catch (err) {
    const aborted = err instanceof Error && err.name === 'AbortError';
    post({
      type: 'error',
      id: m.id,
      error: err instanceof Error ? err.message : String(err),
      aborted,
    });
  } finally {
    activeControllers.delete(m.id);
  }
};
