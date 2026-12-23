// SPDX-License-Identifier: AGPL-3.0-only
// Analysis provenance formatting, publication-ready methods text, and structured JSON export.
import type { HighDimDerived } from '../core/derived';
import { APP_NAME, WORKSPACE_VERSION, type Workspace } from '../core/model';
import { TSNE_QUANTITATIVE_DISCLAIMER } from './tsne';
import type { AnalysisProvenance, HighDimSummary } from './types';

function formatTransform(p: AnalysisProvenance): string {
  const t = p.transform;
  if (t.kind === 'none') return 'none (compensated linear values)';
  if (t.kind === 'logicle') return 'Logicle display transform (Parks–Roederer–Moore)';
  const overrides = t.cofactors ? Object.entries(t.cofactors).filter(([, c]) => c !== t.defaultCofactor) : [];
  const base = `arcsinh(x / ${t.defaultCofactor})`;
  if (!overrides.length) return base;
  const extra = overrides
    .slice(0, 6)
    .map(([ch, c]) => `${ch}: ${c}`)
    .join(', ');
  return `${base} (per-channel cofactors: ${extra}${overrides.length > 6 ? `, +${overrides.length - 6} more` : ''})`;
}

function formatInferenceSentence(p: AnalysisProvenance): string {
  const n = (p.inferredCount ?? 0).toLocaleString('en-US');
  if (p.algorithmId === 'flowsom') {
    return `${n} unselected events were mapped to their exact best-matching SOM codebook node (BMU) and corresponding consensus metacluster (flagged as extended).`;
  }
  if (p.algorithmId === 'kmeans') {
    return `${n} unselected events were assigned to their exact nearest cluster centroid (flagged as extended).`;
  }
  if (p.algorithmId === 'phenograph') {
    return `${n} unselected events were assigned cluster labels via k = 5 nearest-neighbour majority vote and flagged as inferred.`;
  }
  if (p.algorithmId === 'umap') {
    return `${n} unselected events were embedded via inverse-distance weighted k = 5 nearest-neighbour interpolation and flagged as inferred.`;
  }
  if (p.algorithmId === 'tsne') {
    return `${n} unselected events were embedded via mean k = 5 nearest-neighbour interpolation and flagged as inferred.`;
  }
  return `${n} unselected events were assigned inferred values via nearest-neighbour mapping and flagged as inferred.`;
}

function formatSummaryHighlights(summary: HighDimSummary | undefined): string | null {
  if (!summary) return null;
  if (summary.kind === 'pca') {
    const k = summary.nComponents;
    const cum = summary.cumulativePct[k - 1] ?? 0;
    const top2 = summary.variancePct
      .slice(0, 2)
      .map((v, i) => `PC${i + 1} ${v.toFixed(1)}%`)
      .join(', ');
    return `Result summary: ${k} principal components retained (${top2}; cumulative variance explained = ${cum.toFixed(1)}%).`;
  }
  if (summary.kind === 'tsne') {
    const kl = Number.isFinite(summary.finalKl) ? summary.finalKl.toFixed(4) : 'N/A';
    const recall = summary.knnRecall !== undefined ? `, approximate kNN 1k-point recall = ${(summary.knnRecall * 100).toFixed(1)}%` : '';
    return `Result summary: ${summary.dims}D embedding (${summary.iterationsRun} iterations${summary.earlyStopped ? ', early-stopped' : ''}, final KL divergence = ${kl}, Barnes-Hut theta = ${summary.theta}${recall}).`;
  }
  if (summary.kind === 'umap') {
    const recall = summary.knnRecall !== undefined ? `, approximate kNN 1k-point recall = ${(summary.knnRecall * 100).toFixed(1)}%` : '';
    return `Result summary: ${summary.dims}D embedding (fitted curve a = ${summary.a.toFixed(3)}, b = ${summary.b.toFixed(3)}, init = ${summary.initUsed}, epochs = ${summary.epochs}${recall}).`;
  }
  if (summary.kind === 'flowsom') {
    return `Result summary: ${summary.gridX}x${summary.gridY} SOM (${summary.nNodes} nodes, ${summary.rlen} training passes), Prim MST (${summary.mstEdges.length} edges), and ${summary.nMetaclusters} consensus metaclusters (${summary.consensusRuns} consensus restarts).`;
  }
  if (summary.kind === 'phenograph') {
    const recall = summary.knnRecall !== undefined ? `, approximate kNN 1k-point recall = ${(summary.knnRecall * 100).toFixed(1)}%` : '';
    return `Result summary: ${summary.nClusters} communities detected (k = ${summary.k}, resolution gamma = ${summary.resolution}, Louvain modularity Q = ${summary.modularity.toFixed(4)}${recall}).`;
  }
  if (summary.kind === 'kmeans') {
    return `Result summary: k = ${summary.k} clusters (best of ${summary.nInit} k-means++ restarts, ${summary.iterationsRun} Lloyd iterations, WCSS inertia = ${summary.inertia.toFixed(2)}).`;
  }
  if (summary.kind === 'downsample') {
    const extra = summary.mode === 'density' && summary.dEff !== undefined ? `, k = ${summary.k ?? 10}, D_eff = ${summary.dEff}` : '';
    const recall = summary.knnRecall !== undefined ? `, kNN recall = ${(summary.knnRecall * 100).toFixed(1)}%` : '';
    return `Result summary: ${summary.mode} downsampling kept ${summary.keptEvents.toLocaleString('en-US')} of ${summary.totalEvents.toLocaleString('en-US')} events (${extra ? extra.slice(2) : 'non-destructive flag channel ' + summary.flagChannel}${recall}).`;
  }
  return null;
}

/** Generate a clear, reproducible methods paragraph for manuscripts and lab notebooks. */
export function formatMethodsText(p: AnalysisProvenance, summary?: HighDimSummary): string {
  const paramEntries = Object.entries(p.params)
    .filter(([, v]) => v !== undefined && v !== null)
    .map(([k, v]) => `${k}=${typeof v === 'object' ? JSON.stringify(v) : String(v)}`)
    .join(', ');

  const lines: string[] = [];
  lines.push(
    `${p.algorithmName} (v${p.algorithmVersion}; ${APP_NAME} v${p.appVersion}) was performed on ${p.nEventsComputed.toLocaleString('en-US')} events` +
      (p.downsampled ? ` (downsampled from ${p.nEventsInput.toLocaleString('en-US')} input events)` : '') +
      ` from population "${p.sourcePopName}" across ${p.sourceSampleNames.length} sample${p.sourceSampleNames.length === 1 ? '' : 's'} (${p.sourceSampleNames.slice(0, 8).join(', ')}${p.sourceSampleNames.length > 8 ? `, +${p.sourceSampleNames.length - 8} more` : ''}).`,
  );
  if (p.features.length) {
    lines.push(
      `Compensated/unmixed linear values from ${p.features.length} feature channels (${p.features.join(', ')}) were transformed using ${formatTransform(p)}, scaling=${p.scaling}, distance metric=${p.metric}.`,
    );
  }
  lines.push(`Parameters: ${paramEntries || 'defaults'}; random seed=${p.seed}.`);
  const summaryText = formatSummaryHighlights(summary);
  if (summaryText) lines.push(summaryText);
  if (p.inferredCount && p.inferredCount > 0) {
    lines.push(formatInferenceSentence(p));
  }
  const notes = [...p.warnings];
  if (
    p.algorithmId === 'tsne' &&
    !notes.some((w) => /not quantitative|inter-cluster distances/i.test(w))
  ) {
    notes.push(TSNE_QUANTITATIVE_DISCLAIMER);
  }
  if (notes.length) {
    lines.push(`Notes/warnings: ${notes.join('; ')}.`);
  }
  return lines.join(' ');
}

/**
 * Generate a complete, publication-ready Methods & Provenance report aggregating all
 * concatenated samples and High-Dimensional analysis runs in a workspace.
 */
export function formatWorkspaceMethodsReport(ws: Workspace): string {
  const hdRuns = (ws.derived ?? []).filter((d): d is HighDimDerived => d.kind === 'highdim');
  const concatSamples = ws.samples.filter((s) => !!s.concat);
  const out: string[] = [];

  out.push(`# ${APP_NAME} High-Dimensional Analysis Methods & Provenance Report`);
  out.push(`Workspace: ${ws.name}`);
  out.push(`Schema Version: ${WORKSPACE_VERSION}`);
  out.push(`Generated: ${new Date().toISOString()}`);
  out.push(`Total Samples: ${ws.samples.length} | High-Dim Runs: ${hdRuns.length}`);
  out.push('');

  if (concatSamples.length) {
    out.push('## Concatenated Pseudo-Samples');
    for (const s of concatSamples) {
      const c = s.concat!;
      out.push(
        `- ${s.name} (${s.eventCount.toLocaleString('en-US')} events): merged ${c.sourceSampleNames.length} samples [${c.sourceSampleNames.join(', ')}]` +
          (c.equalN ? ` with equal-N=${c.equalN} per sample` : '') +
          (c.droppedChannels?.length ? ` (dropped non-common channels: ${c.droppedChannels.join(', ')})` : '') +
          '.',
      );
    }
    out.push('');
  }

  if (!hdRuns.length) {
    out.push('No high-dimensional analyses have been computed in this workspace.');
    return out.join('\n');
  }

  out.push('## Analysis Methods');
  hdRuns.forEach((run, i) => {
    const channels = run.outputs.map((o) => o.name).join(', ');
    out.push(`### ${i + 1}. ${run.name} (${run.provenance.algorithmName})`);
    out.push(`Derived Channels: ${channels}`);
    out.push(`Timestamp: ${run.provenance.timestamp}`);
    out.push('');
    out.push(formatMethodsText(run.provenance, run.summary));
    out.push('');
  });

  out.push('## Reproducibility Summary');
  out.push('Run | Algorithm | Version | Seed | Transform | Scaling | Metric | Computed | Inferred | Timestamp');
  out.push('--- | --- | --- | --- | --- | --- | --- | --- | --- | ---');
  for (const run of hdRuns) {
    const p = run.provenance;
    out.push(
      [
        run.name,
        p.algorithmId,
        p.algorithmVersion,
        String(p.seed),
        formatTransform(p),
        p.scaling,
        p.metric,
        String(p.nEventsComputed),
        String(p.inferredCount ?? 0),
        p.timestamp,
      ].join(' | '),
    );
  }
  out.push('');
  return out.join('\n');
}

/** Build a structured JSON provenance archive of all High-Dim runs and concatenated samples. */
export function buildProvenanceJson(ws: Workspace): string {
  const hdRuns = (ws.derived ?? []).filter((d): d is HighDimDerived => d.kind === 'highdim');
  const payload = {
    app: APP_NAME,
    workspaceVersion: WORKSPACE_VERSION,
    workspaceName: ws.name,
    exportedAt: new Date().toISOString(),
    concatenatedSamples: ws.samples
      .filter((s) => !!s.concat)
      .map((s) => ({
        sampleId: s.id,
        name: s.name,
        eventCount: s.eventCount,
        concat: s.concat,
      })),
    runs: hdRuns.map((run) => ({
      id: run.id,
      name: run.name,
      algorithmId: run.algorithmId,
      samples: run.samples ?? [],
      outputs: run.outputs,
      inferredChannel: run.inferredChannel ?? null,
      provenance: run.provenance,
      methodsText: formatMethodsText(run.provenance, run.summary),
      summary: run.summary ?? null,
    })),
  };
  return JSON.stringify(payload, null, 2);
}
