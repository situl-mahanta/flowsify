// SPDX-License-Identifier: AGPL-3.0-only
// Main-thread runner for high-dimensional analysis jobs: enforces memory guard, streams progress,
// transfers ArrayBuffers zero-copy, and supports immediate cancel via worker.terminate().
import HighDimWorker from './highdim.worker?worker&inline';
import type { HighDimWorkerMessage, HighDimWorkerRequest } from './highdim.worker';
import { getHighDimAlgorithm } from '../highdim/registry';
import {
  checkMemoryBudget,
  DEFAULT_MEMORY_BUDGET_BYTES,
  type DerivedResult,
  type HighDimInput,
  type ProgressCallback,
} from '../highdim/types';

export interface RunHighDimOptions {
  progress?: ProgressCallback;
  signal?: AbortSignal;
  /** Configurable working-memory budget in bytes (default 1.5 GB). */
  memoryBudgetBytes?: number;
  /** Explicitly bypass the memory guard after user confirmation. */
  bypassMemoryGuard?: boolean;
  /** If true, input ArrayBuffers are owned exclusively by this call and transferred zero-copy. */
  transferInput?: boolean;
}

let nextJobId = 1;

function makeAbortError(): Error {
  const err = new Error('Analysis cancelled');
  err.name = 'AbortError';
  return err;
}

/**
 * Run any registered high-dimensional algorithm in a dedicated Web Worker (with graceful main-thread fallback
 * when Web Workers are unavailable, e.g. in unit tests or restricted CSP).
 */
export async function runHighDimJob(
  algorithmId: string,
  input: HighDimInput,
  params: Record<string, unknown>,
  opts: RunHighDimOptions = {},
): Promise<DerivedResult> {
  const alg = getHighDimAlgorithm(algorithmId);
  if (!alg) throw new Error(`Unknown high-dimensional algorithm "${algorithmId}".`);

  const valErr = alg.validate(params, { nEvents: input.nEvents, nFeatures: input.channels.length });
  if (valErr) throw new Error(valErr);

  if (!opts.bypassMemoryGuard) {
    const budget = opts.memoryBudgetBytes ?? DEFAULT_MEMORY_BUDGET_BYTES;
    const mem = checkMemoryBudget(input.nEvents, Math.max(1, input.channels.length), budget);
    if (!mem.ok) throw new Error(mem.message!);
  }

  if (opts.signal?.aborted) throw makeAbortError();

  // Try dedicated Web Worker when available
  if (typeof Worker !== 'undefined' && typeof Blob !== 'undefined') {
    let worker: Worker | null = null;
    try {
      worker = new HighDimWorker({ name: `flowstate-hd-${algorithmId}` });
    } catch {
      worker = null;
    }

    if (worker) {
      const w = worker;
      const id = nextJobId++;
      return new Promise<DerivedResult>((resolve, reject) => {
        let settled = false;
        const cleanup = () => {
          opts.signal?.removeEventListener('abort', onAbort);
          try {
            w.terminate();
          } catch {
            /* ignore */
          }
        };
        const finish = (fn: () => void) => {
          if (settled) return;
          settled = true;
          cleanup();
          fn();
        };
        const onAbort = () => {
          try {
            w.postMessage({ type: 'cancel', id } satisfies HighDimWorkerRequest);
          } catch {
            /* ignore */
          }
          finish(() => reject(makeAbortError()));
        };

        opts.signal?.addEventListener('abort', onAbort, { once: true });

        w.onmessage = (ev: MessageEvent<HighDimWorkerMessage>) => {
          const msg = ev.data;
          if (!msg || msg.id !== id) return;
          if (msg.type === 'progress') {
            opts.progress?.(msg.update);
          } else if (msg.type === 'done') {
            finish(() => resolve(msg.result));
          } else if (msg.type === 'error') {
            finish(() => {
              if (msg.aborted) reject(makeAbortError());
              else reject(new Error(msg.error));
            });
          }
        };

        w.onerror = (err) => {
          err.preventDefault?.();
          finish(() => reject(new Error(err.message || 'High-dimensional worker failed')));
        };

        // Transfer ArrayBuffers when exclusively owned by caller, else clone once to keep engine arrays intact
        const colsToSend = opts.transferInput ? input.columns : input.columns.map((c) => c.slice());
        const sampleIdsToSend = input.sampleIds ? (opts.transferInput ? input.sampleIds : input.sampleIds.slice()) : undefined;
        const groupIdsToSend = input.groupIds ? (opts.transferInput ? input.groupIds : input.groupIds.slice()) : undefined;

        const transfer: Transferable[] = [];
        const seen = new Set<ArrayBufferLike>();
        for (const c of colsToSend) {
          if (!seen.has(c.buffer)) {
            seen.add(c.buffer);
            transfer.push(c.buffer);
          }
        }
        if (sampleIdsToSend && !seen.has(sampleIdsToSend.buffer)) {
          seen.add(sampleIdsToSend.buffer);
          transfer.push(sampleIdsToSend.buffer);
        }
        if (groupIdsToSend && !seen.has(groupIdsToSend.buffer)) {
          seen.add(groupIdsToSend.buffer);
          transfer.push(groupIdsToSend.buffer);
        }

        const payload: HighDimInput = {
          ...input,
          columns: colsToSend,
          sampleIds: sampleIdsToSend,
          groupIds: groupIdsToSend,
        };

        try {
          w.postMessage({ type: 'run', id, algorithmId, input: payload, params } satisfies HighDimWorkerRequest, transfer);
        } catch (e) {
          finish(() => reject(e instanceof Error ? e : new Error(String(e))));
        }
      });
    }
  }

  // Fallback (tests / no Worker support): run asynchronously so UI/microtasks yield
  await new Promise<void>((r) => setTimeout(r, 0));
  const ac = new AbortController();
  const onAbort = () => ac.abort();
  opts.signal?.addEventListener('abort', onAbort, { once: true });
  try {
    return await alg.run(input, params, opts.progress ?? (() => {}), ac.signal);
  } finally {
    opts.signal?.removeEventListener('abort', onAbort);
  }
}
