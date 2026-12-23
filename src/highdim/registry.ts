// SPDX-License-Identifier: AGPL-3.0-only
// Extensible plugin registry for high-dimensional analysis algorithms.
// Adding a new algorithm (UMAP, tSNE, FlowSOM, PhenoGraph, k-means, X-shift, SPADE, etc.)
// requires only calling registerHighDimAlgorithm(...) without touching core engine or worker code.
import { downsampleAlgorithm } from './downsample';
import { flowsomAlgorithm } from './flowsom';
import { kmeansAlgorithm } from './kmeans';
import { pcaAlgorithm } from './pca';
import { phenographAlgorithm } from './phenograph';
import { tsneAlgorithm } from './tsne';
import { umapAlgorithm } from './umap';
import type { HighDimAlgorithm, HighDimCategory } from './types';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const REGISTRY = new Map<string, HighDimAlgorithm<any>>();

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function registerHighDimAlgorithm(alg: HighDimAlgorithm<any>): void {
  REGISTRY.set(alg.id, alg);
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function getHighDimAlgorithm(id: string): HighDimAlgorithm<any> | undefined {
  return REGISTRY.get(id);
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function listHighDimAlgorithms(category?: HighDimCategory): HighDimAlgorithm<any>[] {
  const all = [...REGISTRY.values()];
  return category ? all.filter((a) => a.category === category) : all;
}

// Built-in Phase (1), (2) & (3) algorithms
registerHighDimAlgorithm(downsampleAlgorithm);
registerHighDimAlgorithm(pcaAlgorithm);
registerHighDimAlgorithm(tsneAlgorithm);
registerHighDimAlgorithm(umapAlgorithm);
registerHighDimAlgorithm(flowsomAlgorithm);
registerHighDimAlgorithm(phenographAlgorithm);
registerHighDimAlgorithm(kmeansAlgorithm);
