// SPDX-License-Identifier: AGPL-3.0-only
// FlowState — Background Web Worker execution of proliferation parametric bootstrap
// with automatic main-thread fallback when workers are unavailable.

import { runParametricBootstrap, type BootstrapInput } from '../proliferation/fit';
import type { ProlifBootstrapCI, ProlifFitResult } from '../proliferation/types';
import { abortError, poolUsable, runInWorker, startPool } from './pool';

/** Build a structured-clone-friendly BootstrapInput from a fitted proliferation result. */
export function bootstrapInputFromFit(fit: ProlifFitResult, replicates = 200, seed = 0x5f3759df): BootstrapInput {
  return {
    edges: new Float64Array(fit.histogram.edges),
    expected: new Float64Array(fit.expected),
    generations: fit.params.generations,
    widthMode: fit.params.widthMode,
    gen0Locked: fit.params.gen0Locked,
    mu0: fit.params.mu0,
    sigma0: fit.params.sigma0,
    s: fit.params.s,
    muInit: fit.muInit,
    sigmaInit: fit.sigmaInit,
    initSource: fit.initSource,
    replicates,
    seed,
  };
}

/**
 * Run parametric bootstrap in FlowState's inline Web Worker pool so the UI never blocks.
 * Falls back to main-thread execution (yielded via setTimeout) if workers cannot start.
 */
export async function runProlifBootstrapJob(
  fit: ProlifFitResult,
  opts: { replicates?: number; seed?: number; signal?: AbortSignal } = {},
): Promise<ProlifBootstrapCI> {
  const { replicates = 200, seed = 0x5f3759df, signal } = opts;
  if (signal?.aborted) throw abortError();

  const input = bootstrapInputFromFit(fit, replicates, seed);

  if (poolUsable()) {
    const ok = await startPool();
    if (signal?.aborted) throw abortError();
    if (ok) {
      const reply = await runInWorker({ type: 'prolifBootstrap', input }, [], signal);
      if (reply.bootstrap) return reply.bootstrap;
    }
  }

  // Fallback when Web Workers are unavailable (e.g. restrictive CSP or Node test environment)
  return new Promise<ProlifBootstrapCI>((resolve, reject) => {
    setTimeout(() => {
      if (signal?.aborted) {
        reject(abortError());
        return;
      }
      try {
        resolve(runParametricBootstrap(input));
      } catch (e) {
        reject(e);
      }
    }, 0);
  });
}
