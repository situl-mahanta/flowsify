// SPDX-License-Identifier: AGPL-3.0-only
// In-plot edge compensation sliders attached to 2D plots (dot / pseudocolor / density / contour / zebra).
// Vertical right edge: S[X][Y] (spill of X into Y).
// Horizontal top edge: S[Y][X] (spill of Y into X).
// Hidden for spectral-unmixing / derived channels; disabled (greyed) for non-matrix channels.
import { useMemo } from 'react';
import { engine } from '../core/engine';
import { channelDisplayName, isDerivedChannel, type PlotItem } from '../core/model';
import { isScatterOrTime } from '../core/transforms';
import { plotSampleId } from '../render/plot';
import { useStore } from '../state/store';
import { CompSlider, useLiveCompEditor } from './CompSlider';
import './plotControls.css';

interface Props {
  item: PlotItem;
}

export function PlotCompSliders({ item }: Props) {
  const ws = useStore((s) => s.ws);
  const activeSampleId = useStore((s) => s.ui.activeSampleId);
  const sampleId = plotSampleId(item, activeSampleId);

  // Spectral-unmixing / derived data: conventional matrix sliders do not apply -> hide completely
  const hasUnmixChannel = isDerivedChannel(ws, item.xParam) || isDerivedChannel(ws, item.yParam);

  const comp = useMemo(() => (sampleId ? engine.compFor(ws, sampleId) : null), [ws, sampleId]);
  const xIdx = comp ? comp.channels.indexOf(item.xParam) : -1;
  const yIdx = comp ? comp.channels.indexOf(item.yParam) : -1;
  const validPair = !!comp && xIdx >= 0 && yIdx >= 0 && xIdx !== yIdx && !isScatterOrTime(item.xParam) && !isScatterOrTime(item.yParam);

  const previewChannels = useMemo(() => [item.xParam, item.yParam], [item.xParam, item.yParam]);
  const liveXY = useLiveCompEditor(comp, sampleId, xIdx, yIdx, previewChannels);
  const liveYX = useLiveCompEditor(comp, sampleId, yIdx, xIdx, previewChannels);

  const loadedMatrix = useMemo(() => {
    if (!comp) return null;
    if (comp.initialMatrix && comp.initialMatrix.length === comp.channels.length) return comp.initialMatrix;
    const fComp = sampleId ? engine.fileCompOf(sampleId) : null;
    if (fComp && fComp.channels.length === comp.channels.length && fComp.channels.every((c, k) => c === comp.channels[k])) {
      return fComp.matrix;
    }
    return comp.channels.map((_, i) => comp.channels.map((__, j) => (i === j ? 1 : 0)));
  }, [comp, sampleId]);

  if (hasUnmixChannel) return null;

  const xShort = channelDisplayName(ws, item.xParam, 'short');
  const yShort = channelDisplayName(ws, item.yParam, 'short');
  const users = comp ? ws.samples.filter((s) => s.compId === comp.id).length : 0;
  const scopeText = !comp
    ? 'No comp matrix assigned'
    : users <= 1
      ? `Scope: per-sample (${comp.name})`
      : `Scope: shared (${comp.name} · ${users} samples)`;

  const disabledReason = !comp
    ? 'Assign a compensation matrix to this sample in Compensation view to edit spillover.'
    : !validPair
      ? `Disabled: ${xShort} or ${yShort} is not a fluorescence channel in "${comp.name}".`
      : undefined;

  const valXY = validPair ? comp!.matrix[xIdx][yIdx] * 100 : 0;
  const valYX = validPair ? comp!.matrix[yIdx][xIdx] * 100 : 0;
  const loadedXY = validPair && loadedMatrix ? loadedMatrix[xIdx][yIdx] * 100 : undefined;
  const loadedYX = validPair && loadedMatrix ? loadedMatrix[yIdx][xIdx] * 100 : undefined;

  return (
    <>
      {/* Horizontal top edge: S[Y][X] (spill of Y into X) */}
      <div className="plot-comp-top" onDoubleClick={(e) => e.stopPropagation()} onWheel={(e) => e.stopPropagation()}>
        <CompSlider
          compact
          orientation="horizontal"
          label={`${yShort} → ${xShort}`}
          valuePct={valYX}
          loadedValuePct={loadedYX}
          disabled={!validPair}
          title={disabledReason}
          undoKey={`plot-cs:${comp?.id ?? 'none'}:${yIdx}:${xIdx}`}
          warning={liveYX.warn}
          onInteractionStart={liveYX.start}
          onInteractionEnd={liveYX.end}
          onPreview={(pct) => liveYX.previewNow(pct, `plot-cs:${comp?.id ?? 'none'}:${yIdx}:${xIdx}`)}
          onCommit={(pct, key) => liveYX.commitNow(pct, key)}
          onRevert={(startPct) => liveYX.revert(startPct, `plot-cs:${comp?.id ?? 'none'}:${yIdx}:${xIdx}`)}
        />
        <div className="plot-comp-scope" title={scopeText}>
          {scopeText}
        </div>
      </div>

      {/* Vertical right edge: S[X][Y] (spill of X into Y) */}
      <div className="plot-comp-right" onDoubleClick={(e) => e.stopPropagation()} onWheel={(e) => e.stopPropagation()}>
        <CompSlider
          compact
          orientation="vertical"
          label={`${xShort} → ${yShort}`}
          valuePct={valXY}
          loadedValuePct={loadedXY}
          disabled={!validPair}
          title={disabledReason}
          undoKey={`plot-cs:${comp?.id ?? 'none'}:${xIdx}:${yIdx}`}
          warning={liveXY.warn}
          onInteractionStart={liveXY.start}
          onInteractionEnd={liveXY.end}
          onPreview={(pct) => liveXY.previewNow(pct, `plot-cs:${comp?.id ?? 'none'}:${xIdx}:${yIdx}`)}
          onCommit={(pct, key) => liveXY.commitNow(pct, key)}
          onRevert={(startPct) => liveXY.revert(startPct, `plot-cs:${comp?.id ?? 'none'}:${xIdx}:${yIdx}`)}
        />
      </div>
    </>
  );
}
