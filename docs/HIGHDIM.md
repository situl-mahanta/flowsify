# High-Dimensional & Multiparameter Analysis (`src/highdim/`)

This document specifies the architecture, algorithms, defaults, limits, and validation for FlowState's browser-native high-dimensional analysis toolkit. All computations run 100% locally in Web Workers with zero external network calls and zero added runtime dependencies.

---

## 1. Architecture & Extensibility

### Plugin Registry (`src/highdim/registry.ts`)
Every algorithm implements `HighDimAlgorithm<TParams>` (`src/highdim/types.ts`):

```ts
interface HighDimAlgorithm<TParams> {
  id: string;
  name: string;
  category: 'prep' | 'dimred' | 'cluster';
  version: string;
  description: string;
  defaultParams: TParams;
  validate(params: TParams, ctx?: { nEvents?: number; nFeatures?: number }): string | null;
  run(input: HighDimInput, params: TParams, progress: ProgressCallback, signal: AbortSignal): DerivedResult | Promise<DerivedResult>;
}
```

Adding a new algorithm (UMAP, tSNE, FlowSOM, PhenoGraph, k-means, or future X-shift / SPADE / CITRUS / CytoNorm / EmbedSOM) only requires registering a pure module in `src/highdim/registry.ts`—no changes to core engine, gating, worker transport, or persistence.

### Web Worker Execution & Memory Guard (`src/workers/highdim.worker.ts`, `src/workers/highdimJobs.ts`)
- Every analysis runs in a dedicated Web Worker (`?worker&inline`).
- Large `Float32Array` inputs and derived outputs are transferred zero-copy via `postMessage(..., transferList)`.
- Live progress updates (`pct`, `stage`, optional `iteration`, `kl`, and transferable `preview2d`) stream back to the UI; cancelling immediately terminates the worker and rejects with `AbortError`.
- **Memory Guard**: before starting, `checkMemoryBudget` estimates working memory (`events × features × 4 bytes × overheadFactor`) and refuses / prompts confirmation when exceeding the configurable limit (default **1.5 GB**).

### Derived Parameters & Persistence
- Derived channel definitions are stored as `HighDimDerived` (`kind: 'highdim'`) inside `Workspace.derived` alongside full `AnalysisProvenance` (algorithm ID/version, seed, parameters, features, transform, scaling, metric, source sample/population, timing, warnings) and compact summary objects (`PcaSummary`, `DownsampleSummary`, `ConcatSummary`).
- Binary `Float32Array` columns live outside Immer workspace JSON inside `Engine.computedDerived` (`Map<defId, Map<sampleId, Float32Array[]>>`) so undo/redo snapshots remain lightweight.
- When saving a `.flowstate.zip` bundle or autosaving to IndexedDB (`kv` store under `hd:` keys, keeping schema v2 backwards-compatible), derived buffers are encoded in the lossless little-endian binary `FSHD` v1 format (`src/highdim/binary.ts`).
- Because `Engine.derivedOutputs` serves `HighDimDerived` directly, derived channels (`PC1`, `PC2`, `downsample_flag`, etc.) automatically appear in plot axis selectors, gate drawing/evaluation, statistics tables, and FCS 3.1 / CSV population exports.
- When an analysis runs on a gated subset, output arrays are scattered back onto the full sample event array with `NaN` for events outside the gate (`NaN` is excluded from stats/plots and exported as `FLOWSTATE_NOVALUE = -1` in FCS 3.1 or blank in CSV).

### Determinism & Provenance (`src/highdim/rng.ts`, `src/highdim/provenance.ts`)
- Every stochastic step uses a deterministic SplitMix32 → Xoshiro128** PRNG seeded from the run's `seed` (default `42`).
- `formatMethodsText(provenance)` generates a publication-ready methods paragraph recording algorithm version, transform/cofactors, scaling, distance metric, feature list, event counts, and seed.

---

## 2. Phase 1 Implemented Algorithms & Shared Maths

### 2.1 Feature Selection, Transforms & Scaling (`src/highdim/prep.ts`)
- **Feature selection**: defaults to all measured fluorescence channels (excluding scatter, time, and derived parameters). Warns when `< 3` or `> 60` features are selected.
- **Input values**: always reads compensated/unmixed linear values from `Engine.raw`.
- **Transforms**:
  - **Arcsinh**: $y = \operatorname{asinh}(x / c) = \ln\!\left(\frac{x}{c} + \sqrt{(x/c)^2 + 1}\right)$ with editable default cofactor ($c = 150$ for conventional/spectral flow, $c = 5$ for mass/CyTOF) and per-channel overrides.
  - **Logicle**: reuses FlowState's existing `makeScale` workspace display transform.
  - **None**: raw compensated linear values.
- **Scaling**: `zscore` ($z = (y - \mu)/\sigma$), `center` ($y - \mu$), `minmax` ($[0, 1]$), or `none`. Constant features ($\sigma = 0$) map safely to $0$.
- **Distance metrics**: Euclidean (default), cosine ($1 - \cos\theta$), and Manhattan ($L_1$).

### 2.2 k-Nearest Neighbours (`src/highdim/knn.ts`)
- For $n \le 20{,}000$: exact brute-force search using max-heaps of size $k$, returning flat `Int32Array(n * k)` indices and `Float32Array(n * k)` distances.
- For $n > 20{,}000$ (or `forceApproximate`): seeded random-projection forest initialization followed by NN-Descent local join refinement (Dong et al., 2011).
- Measures empirical recall against exact brute-force on a seeded random subset (up to 1,000 points; target recall $\ge 0.90$) and reports it in the summary.

### 2.3 DownSample (`src/highdim/downsample.ts`)
Non-destructive subsampling—never deletes events. Outputs a categorical `downsample_flag` (`0`/`1`) derived channel and optionally creates a standard FlowState `range` gate (`[0.5, 1.5)`) under the source population:
- **Random**: seeded partial Fisher-Yates shuffle without replacement.
- **Density-dependent**: estimates local density $\rho_i \propto d_k(i)^{-D_{\text{eff}}}$ from the $k$-th nearest-neighbour distance ($k = 10$ default) with effective dimension $D_{\text{eff}} = \min(p, 10)$ to prevent underflow in high dimensions. Solves for the target threshold $T$ by log-space bisection so $\sum_i \min(1, T / \rho_i) = m$, yielding uniform-in-density sampling that enriches rare populations.
- **Stratified**: equal-$N$ seeded sampling per `sample_id` (when run on a concatenated sample) or uniform interval stride on a single sample.

### 2.4 Concatenate (`src/highdim/concat.ts`)
- Merges $\ge 2$ loaded samples (and optional gating population) into a new compensated linear pseudo-sample (`compId: null`).
- Intersects parameters by `$PnN` and warns on dropped mismatched channels.
- Appends integer `sample_id` ($1 \dots S$) and `group_id` ($0 \dots G$) channels and optional seeded equal-$N$ per sample.
- Retains a reversible `ConcatIndexMap` (`sampleIdx`, `eventIdx`) in `Engine` so any derived channel computed on the concatenated pseudo-sample can be pushed back onto its original constituent samples (`NaN` for excluded events).

### 2.5 PCA (`src/highdim/pca.ts`)
- Streams through the data in cache-friendly blocks (`16,384` rows) to accumulate the exact `Float64Array` covariance matrix $C = \frac{1}{n - 1} X^\top X$ without materializing a full double-precision matrix—enabling 1M × 30 PCA in well under 5 seconds.
- Computes eigendecomposition via cyclic symmetric Jacobi rotations for $p \le 128$ (or randomized symmetric subspace iteration for $p > 128$), enforcing a deterministic sign convention (largest-magnitude loading per component is positive).
- Projects scores $Z = X V$ into `PC1..PCk` derived channels and produces eigenvalues, % variance, cumulative % variance, loadings table, Canvas scree plot, and Canvas biplot.
- **Measured benchmark (Node/V8, single thread)**: `1,000,000 events × 30 features` (5 PCs, z-score + blocked 4-way unrolled covariance + Jacobi + score projection) completes in **~2.2–3.4 s** (well within the `< 5 s` budget).

---

## 3. Phase 2 Implemented Algorithms — Nonlinear Dimensionality Reduction

### 3.1 t-SNE (`src/highdim/tsne.ts`)
- **High-D affinities $P$**:
  - For $n \le 2{,}000$: exact all-pairs conditional probabilities $p_{j|i} = \exp(-\beta_i d_{ij}^2) / \sum_{k \ne i} \exp(-\beta_i d_{ik}^2)$ with bisection on $\beta_i = 1/(2\sigma_i^2)$ to match $\log_2(\text{Perp})$ (calibrated to `< 1e-4` perplexity error).
  - For $n > 2{,}000$: sparse $P$ built over the $\lceil 3 \cdot \text{Perp} \rceil$ nearest neighbours via `findKnn`.
  - Symmetrized into undirected edges $p_{ij} = (p_{j|i} + p_{i|j}) / (2n)$.
- **Low-D Student-$t$ optimization & Barnes-Hut**:
  - Exact all-pairs repulsion for $n \le 600$ or $\theta = 0$; flat typed-array **Barnes-Hut Quadtree (2D) and Octree (3D)** ($\theta = 0.5$ default, max depth 40 for coincident points) for $n > 600$.
  - **opt-SNE style controls**: default learning rate $\eta = \max(200, n / \alpha / 4)$, early exaggeration $\alpha = 12$ for the first 250 iterations, momentum $0.5 \to 0.8$, Jacobs adaptive per-parameter gains (`+0.2` when step agrees with velocity, `× 0.8` min `0.01` when oscillating), PCA initialization scaled to $\sigma = 10^{-4}$ (or seeded Gaussian random).
  - **Early stopping & live streaming**: stops early after exaggeration if $|\text{KL}_t - \text{KL}_{t-1}| < 10^{-7}$ for 50 consecutive iterations; streams live `KL(iter)` curve points and a downsampled 2D embedding preview every 25 iterations.
- **Quantitative caveat**: t-SNE preserves local neighbourhoods only—inter-cluster distances and apparent cluster sizes in t-SNE space are **not quantitative** (displayed in UI, summary, and provenance warnings).

### 3.2 UMAP (`src/highdim/umap.ts`)
- **Smooth kNN & fuzzy simplicial set**: finds $k = n_{\text{neighbors}} - 1$ neighbours via `findKnn` (exact for $n \le 20\text{k}$, RP-forest + NN-Descent with empirical 1k-point recall check for $n > 20\text{k}$); solves local connectivity $\rho_i$ and bandwidth $\sigma_i$ by bisection so $\sum_j \exp(-\max(0, d_{ij} - \rho_i)/\sigma_i) = \log_2(n_{\text{neighbors}})$; constructs the symmetric fuzzy set union $w_{ij} = \mu_{j|i} + \mu_{i|j} - \mu_{j|i}\mu_{i|j}$.
- **Low-D curve fit**: fits $(a, b)$ in $\phi(d) = (1 + a d^{2b})^{-1}$ to the piecewise `(spread, min_dist)` target via Levenberg-Marquardt nonlinear least squares (e.g. `spread = 1.0, min_dist = 0.1` → `a ≈ 1.577, b ≈ 0.895`).
- **Initialization**: normalized-Laplacian spectral embedding via deterministic subspace iteration + Rayleigh-Ritz on $M = I + D^{-1/2} W D^{-1/2}$ orthogonal to $D^{1/2}\mathbf{1}$; automatically falls back to deterministic PCA (or seeded random) when the kNN graph has multiple connected components, recording `initUsed` in `UmapSummary`.
- **Optimization**: cross-entropy SGD with edge sampling schedule `maxWeight / w_e`, negative sampling (`negative_sample_rate = 5`), gradient clipping to $[-4, 4]$, linear learning-rate annealing, and live 2D preview streaming. Supports 2D (`UMAP1`, `UMAP2`) and 3D (`UMAP1`, `UMAP2`, `UMAP3`).

### 3.3 Large-$n$ Handling & Nearest-Neighbour Coordinate Inference (`src/highdim/embedUtils.ts`)
- Both t-SNE and UMAP enforce a configurable `maxEvents` cap (default **100,000**) via seeded Fisher-Yates downsampling, and can also be run on a gated DownSample population.
- Remaining unembedded events can be extended via `k = 5` nearest-neighbour mean coordinate interpolation (exact for $n_{\text{ref}} \le 8{,}000$; deterministic 6-tree RP-buckets for larger reference sets), either automatically at run time or on demand via **"Infer remaining events (k=5 NN)"**.
- Extended runs emit a categorical `*_inferred` derived channel (`0 = directly computed`, `1 = NN-inferred`), flag the coordinate outputs as `inferred`, color computed vs. inferred events distinctly in the preview, and record `inferredCount` in `AnalysisProvenance`.

---

## 4. Phase 3 Implemented Algorithms — Unsupervised Clustering

### 4.1 FlowSOM (`src/highdim/flowsom.ts`)
- **Self-Organizing Map (SOM)**: trains a rectangular grid (`gridX × gridY`, default `10 × 10 = 100` nodes) initialized from $M$ seeded events over `rlen` passes (default `10`) with linearly decaying learning rate (`alphaStart = 0.05` → `alphaEnd = 0.01`) and Gaussian neighbourhood kernel radius (`rStart = max(1.5, 2/3 · hypot(gridX - 1, gridY - 1))` → `rEnd = 0.5`). On datasets exceeding 100,000 events, the codebook trains on a seeded 100,000-event subset and maps **all** events to their exact Euclidean Best-Matching-Unit (BMU).
- **Minimum Spanning Tree (MST)**: computes the exact Prim MST (`nNodes - 1` edges) on the pairwise Euclidean codebook distance matrix, plus a deterministic Fruchterman-Reingold spring layout in $[-1, 1]^2$ for star/MST rendering.
- **Consensus Metaclustering (Monti et al., 2003)**: runs `consensusRuns` (default `20`) iterations of 80% seeded node subsampling + UPGMA average-linkage hierarchical clustering (`agglomerativeAverageLinkage` in `src/highdim/clusterUtils.ts`), builds the co-clustering consensus matrix $C$, and performs a final UPGMA cut on $1 - C$ into `nMetaclusters` (default `10`), deterministically numbered `1..K` by descending event count.
- **Derived outputs**: categorical `FlowSOM_metacluster` (`1..K`) and `FlowSOM_node` (`1..M`), plus `FlowSomSummary` (codebook, node medians/counts, MST edges & layout, metacluster abundance & median marker expression table with optional per-sample breakdown).
- **Extending to unselected events**: `assignToFlowSomCodebook` performs exact BMU assignment onto the trained SOM codebook (flagged in `FlowSOM_metacluster_inferred` / `FlowSOM_node_inferred`).

### 4.2 PhenoGraph (`src/highdim/phenograph.ts`)
- **kNN Jaccard Similarity Graph (Levine et al., 2015)**: computes the $k$-nearest-neighbour graph (`k = 30` default) via `findKnn` (exact for $n \le 20\text{k}$, RP-forest + NN-Descent above) and weights undirected edges by Jaccard neighbourhood overlap $w_{uv} = |N(u) \cap N(v)| / |N(u) \cup N(v)|$, connecting any isolated vertex to its nearest neighbour with minimal fallback weight.
- **Multi-level Louvain Community Detection (Blondel et al., 2008)**: maximizes Reichardt-Bornholdt modularity $Q = \frac{1}{2m} \sum_{ij} \left(A_{ij} - \gamma \frac{k_i k_j}{2m}\right) \delta(c_i, c_j)$ with configurable resolution parameter $\gamma$ (`resolution = 1.0` default; larger $\gamma$ yields finer clusters, smaller $\gamma$ yields coarser clusters) and graph coarsening across levels. Final communities are deterministically numbered `1..C` by descending size.
- **Large-$n$ Handling & $k=5$ NN Vote Inference**: caps direct graph clustering at `maxEvents` (default `100,000`) via seeded sampling and optionally extends labels to all remaining events via `inferLabelsByKnnVote` (`k = 5` majority vote, exact for $n_{\text{ref}} \le 8{,}000$, 6-tree RP-buckets above), emitting `PhenoGraph_cluster` and `PhenoGraph_cluster_inferred` (`0 = computed`, `1 = inferred`).

### 4.3 k-means (`src/highdim/kmeans.ts`)
- **k-means++ & Lloyd Optimization**: seeded $D^2$-weighted k-means++ initialization (Arthur & Vassilvitskii, 2007) followed by Lloyd iterations with farthest-point empty-cluster recovery, selecting the lowest within-cluster sum-of-squares (inertia) across `nInit` independent restarts (default `10`). Clusters are numbered `1..k` by descending size.
- **Derived outputs & extension**: categorical `kmeans_cluster` (`1..k`) plus `KMeansSummary` (centroids, inertia, iterations, abundance & median expression table). Extending to unselected events assigns every remaining event to its exact nearest centroid (`assignToNearestCentroid`).

### 4.4 Cluster-to-Gate Workflow (`src/state/highdimOps.ts`)
- Any cluster in FlowSOM, PhenoGraph, or k-means can be converted with one click (`+ Gate`) into a native FlowState `range` population `[id - 0.5, id + 0.5]` on its derived cluster channel under the analysis's source population—immediately available across plots, hierarchical gating, statistics tables, and FCS 3.1 / CSV exports.

---

## 5. Phase 4 Implemented Visualisations & Statistical Comparison

### 5.1 Derived-Parameter 2D Explorer & Overlays (`src/ui/highdimViz.tsx` — `DerivedScatterExplorer`)
- Plots any pair of derived or measured channels (auto-defaults to `UMAP1/2`, `tSNE1/2`, or `PC1/2`) for the active sample and gated population.
- **Color modes**: `Density` (2D binned pseudocolor/perceptual LUT), `Cluster channel` (discrete palette with optional cluster centroid badges), `Sample overlay` (discrete `sample_id` coloring on concatenated samples), `Marker expression` (display-transformed continuous intensity with 2nd–98th percentile auto-contrast, perceptual colormaps, and colorbar), and `Computed vs Inferred`.
- **Overlays & Gating**: toggleable **isodensity contour lines**, toggleable cluster/sample overlay visibility chips (`Shift+click` to hide/show), **click-cluster-to-gate** directly on the scatter canvas, and one-click **Add to Sheet**.

### 5.2 Zero-Dependency Interactive 3D Scatter (`src/ui/highdimViz.tsx` — `Scatter3dCanvas`)
- Pure Canvas 2D perspective-projected 3D scatter (zero WebGL/Three.js runtime dependency) supporting 3D `UMAP1–3`, `tSNE1–3`, `PC1–3`, or any 3 channels.
- Interactive pointer-drag orbit (yaw/pitch), scroll zoom, camera presets (`ISO`, `XY`, `XZ`, `YZ`), auto-spin toggle, 3D bounding wireframe with RGB axes, and painter's-algorithm depth sorting with subtle depth attenuation.

### 5.3 Cluster × Marker Expression Heatmap with Dual UPGMA Dendrograms (`src/highdim/stats.ts`, `ClusterHeatmapCanvas`)
- Renders cluster median or mean expression matrices normalized by **Column Z-score** (clamped to `±2.5`, diverging Blue–White–Red or perceptual LUT), **Per-marker [0, 1]**, or **Raw**.
- Runs UPGMA agglomerative hierarchical clustering (`agglomerativeAverageLinkage`) independently across rows (clusters) and columns (markers) to draw aligned left and top dendrograms, paired with a right-side cluster abundance % bar strip, interactive hover inspector, click-row-to-gate, and RFC-4180 CSV export.

### 5.4 Interactive FlowSOM MST & Radial Star-Plot Viewer (`InteractiveFlowSomMst`)
- Pan-and-zoom interactive Minimum Spanning Tree supporting three coloring modes: **Metacluster**, **Marker expression** (continuous colormap + colorbar across SOM node medians), and **Radial Star Plot** (wedge radius scaled to normalized median expression of the top 4–8 highest-variance markers per node, ringed by metacluster color).
- Clicking any node opens an inspector with node ID, metacluster, event count/%, and one-click **`+ Gate Metacluster`** or **`+ Gate Node`**.

### 5.5 Cluster Abundance & Differential Comparison (`src/highdim/stats.ts`, `ClusterAbundancePanel`)
- Works seamlessly on concatenated multi-sample clustering runs (`perSamplePcts`) and on multi-sample workspaces where clustering channels have been pushed back to constituent samples.
- Displays a **Per-sample Stacked Composition Bar Chart**, interactive Group A vs Group B sample assignment (auto-seeded from `ws.groups` when available), a **Volcano / Effect-Size Plot** ($\log_2 \text{FC}$ with `0.05%` pseudocount vs $-\log_{10} p$), and a sortable statistics table with CSV export.
- **Statistics (`src/highdim/stats.ts`)**:
  - Two-sided **Mann-Whitney U (Wilcoxon rank-sum)** test using exact dynamic programming when untied and $n_A \cdot n_B \le 400$, and tie-corrected normal approximation with continuity correction (`erfc`) otherwise.
  - **Benjamini-Hochberg (1995) FDR** step-up $q$-values enforcing monotonicity across all tested clusters.

---

## 6. Phase (5) — Provenance, Persistence & End-to-End Verification

### 6.1 Analysis Provenance & Publication-Ready Methods (`src/highdim/provenance.ts`)
- Every High-Dimensional run stores an `AnalysisProvenance` record on its `HighDimDerived` workspace definition (algorithm ID & version, FlowState app version, timestamp, random seed, selected feature channels, transform + per-channel cofactors, scaling, distance metric, full parameter map, source sample(s)/population, computed vs. inferred event counts, and warnings).
- `formatMethodsText(provenance, summary)` generates an algorithm-aware reproducible methods paragraph including summary highlights (PCA variance %, t-SNE final KL & non-quantitative disclaimer, UMAP $(a, b)$ & init, FlowSOM grid & consensus restarts, PhenoGraph modularity $Q$, k-means WCSS inertia, approximate kNN 1k-point recall) and tailored extension wording (FlowSOM exact BMU mapping, k-means exact nearest centroid, PhenoGraph $k=5$ NN majority vote, UMAP inverse-distance $k=5$ NN interpolation, t-SNE mean $k=5$ NN interpolation).
- `formatWorkspaceMethodsReport(ws)` and `buildProvenanceJson(ws)` aggregate all concatenated pseudo-samples and High-Dim runs in the workspace into downloadable `.txt` (Methods & Reproducibility Summary table) and `.json` provenance archives directly from the High-Dim view.

### 6.2 Binary Persistence & Workspace Round-Trip (`src/highdim/binary.ts`, `src/io/files.ts`, `src/io/session.ts`)
- **`FSHD` v1 Binary Codec (`encodeDerivedBuffers` / `decodeDerivedBuffers`)**: Stores per-event `Float32Array[]` derived columns as compact little-endian IEEE-754 float32 blobs (16-byte header `"FSHD"`, version, output count, event count), preserving exact float values and `NaN` (unmapped/unselected events) without JSON bloat, including safe handling of non-4-byte-aligned views.
- **`.flowstate.zip` Bundles**: `saveWorkspaceBundle` embeds `derived/<defId>/<sampleId>.f32` alongside `workspace.flowstate.json`, FCS files, and a human-readable `highdim/METHODS.txt` when High-Dim runs exist. `openBundle` decodes and restores all `.f32` buffers into `engine` automatically.
- **IndexedDB Autosave & Recent History (`src/io/session.ts`)**: Stores `hd:<defId>|<sampleId>` binary blobs in the existing `kv` store (schema version unchanged at `VER = 2`), preserves them across Recent workspace archiving/reopening, includes them in `downloadSavedSession()`, and garbage-collects orphaned buffers once unreachable from current, undo/redo, and recent workspaces.
- **Templates & Workspace Repair**: `templateWorkspace(ws)` strips sample-bound `kind: 'highdim'` definitions while keeping instrument/calibration derived defs (`unmix`, `mesf`, `size`). `repairWorkspace` validates `HighDimDerived` metadata losslessly and drops malformed entries with clear repair notes.
- **FCS 3.1 & CSV Export**: Derived parameters are native columns in `engine.columns(ws, sampleId)` and are included automatically in population FCS 3.1 (`writeFcs`, encoding `NaN` with `FLOWSTATE_NOVALUE`) and CSV (`populationCsv`, encoding `NaN` as empty cells) exports.

### 6.3 Verification Suite
- `tests/highdim_phase1.test.ts` (15 tests): transforms, kNN recall, DownSample, Concatenate + push-back, PCA orthonormality/analytic 2D Gaussian + 1M×30 streaming benchmark.
- `tests/highdim_phase2.test.ts` (12 tests): t-SNE (perplexity calibration, KL decrease, Barnes-Hut 2D/3D, trustworthiness > 0.9, silhouette > 0.5, NN inference), UMAP (`(a, b)` fit < 1e-3, neighbourhood preservation > 0.6, spectral/PCA init, disconnected-graph warning, NN inference).
- `tests/highdim_phase3.test.ts` (12 tests): FlowSOM (SOM + Prim MST + consensus metaclustering + ARI + BMU extension), PhenoGraph (Jaccard + multi-level Louvain + resolution $\gamma$ + NN vote), k-means (k-means++ + Lloyd + ARI + centroid extension).
- `tests/highdim_phase4.test.ts` (6 tests): `erfc`, exact & tie-corrected Mann-Whitney U, Benjamini-Hochberg FDR, differential cluster abundance comparison, dual-dendrogram heatmap & CSV exports.
- `tests/highdim_phase5.test.ts` (5 integration suites): full multi-sample Concatenate → DownSample → PCA → UMAP → FlowSOM → PhenoGraph → Push-Back → Differential Abundance → Heatmap → FCS/CSV pipeline; `FSHD` & `.flowstate.zip` round-trip; `templateWorkspace` & `repairWorkspace`; tailored methods text & JSON provenance; 1.5 GB memory guard, `AbortSignal` cancellation across all 7 built-in algorithms, and custom plugin registration.

---

## 7. Extensibility Architecture (Future Algorithms)
Adding future algorithms — **X-shift**, **SPADE**, **CITRUS-style differential abundance**, **CytoNorm-style batch correction**, or **EmbedSOM** — requires **zero changes to `Engine`, `Worker`, or workspace persistence**:
1. Implement a side-effect-free module in `src/highdim/<name>.ts` exporting a `HighDimAlgorithm<Params>` (`{ id, name, version, category, defaultParams, validate, run }`).
2. Call `registerHighDimAlgorithm(myAlgorithm)` in `src/highdim/registry.ts` (imported by both the main thread and `src/workers/highdim.worker.ts`).
3. Outputs automatically flow through the Web Worker (with progress, cancel, memory guard, and zero-copy `ArrayBuffer` transfers), register as native `HighDimDerived` channels (plottable, gateable, exportable to FCS 3.1 / CSV), persist in `.flowstate.zip` & IndexedDB via `FSHD`, and record full reproducible `AnalysisProvenance`.

