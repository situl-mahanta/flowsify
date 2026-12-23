// SPDX-License-Identifier: AGPL-3.0-only
// FlowState — Proliferation plot creation and editable contiguous generation gate operations.
import { engine } from '../core/engine';
import {
  isDerivedChannel,
  isProlifBgControl,
  isProlifControlSample,
  isProlifUndividedControl,
  popById,
  uid,
  type GateGeom,
  type PlotItem,
  type Population,
  type Workspace,
} from '../core/model';
import { applies, inScopeChain, resolvePopFor } from '../core/scope';
import { isScatterOrTime } from '../core/transforms';
import {
  buildGenerationGatesFromControlG0,
  cascadeGenerationGatesFromG0,
  computeGenerationGateDefs,
  CONTROL_GUIDE_SIGMA,
  moveGenerationBoundary,
  type BoundaryState,
  type ProlifGenGateSpec,
} from '../proliferation/gates';
import { computeControlStats } from '../proliferation/model';
import { defaultPlotSize, newPlotItem, useStore } from '../state/store';
import { addItems, findFreeSlot } from './layoutOps';

/** Pick a likely proliferation dye channel (CFSE / CTV / FITC / BV421 / first fluorescence channel). */
export function pickProlifChannel(ws: Workspace): string {
  if (ws.proliferation?.channel) return ws.proliferation.channel;
  const all = ws.samples.flatMap((s) => s.channels);
  const seen = new Map<string, string>();
  for (const c of all) {
    if (!seen.has(c.name) && !isDerivedChannel(ws, c.name)) seen.set(c.name, c.label || c.name);
  }
  const names = [...seen.keys()];
  const dyeRe = /cfse|ctv|celltrace|violet|cpd|efluor|pk[h]|far\s*red/i;
  for (const n of names) {
    if (dyeRe.test(n) || dyeRe.test(seen.get(n) ?? '')) return n;
  }
  const fl = names.filter((n) => !isScatterOrTime(n) && !/-[HW]$/i.test(n));
  return fl[0] ?? names[0] ?? 'FSC-A';
}

/** Find sorted child proliferation generation gates (`prolifGen`) for a parent population & channel. */
export function findProlifGenGates(ws: Workspace, parentPopId: string | null, channel: string): Population[] {
  const parent = !parentPopId || parentPopId === 'root' ? null : parentPopId;
  return ws.populations
    .filter((p) => p.parentId === parent && !!p.prolifGen && p.gate.type === 'range' && p.gate.x === channel)
    .sort((a, b) => (a.prolifGen!.generation ?? 0) - (b.prolifGen!.generation ?? 0));
}

/** Find the G0 gate (`prolifGen.generation === 0`) for a control population & channel. */
export function findControlG0Gate(ws: Workspace, controlPopId: string | null, channel: string): Population | null {
  const gates = findProlifGenGates(ws, controlPopId, channel);
  return gates.find((g) => g.prolifGen?.generation === 0) ?? null;
}

/** Find all proliferation generation gate sets on `channel` grouped by their parentId. */
export function findAllProlifGenGroups(ws: Workspace, channel: string): { parentId: string | null; gates: Population[] }[] {
  const byParent = new Map<string, { parentId: string | null; gates: Population[] }>();
  for (const p of ws.populations) {
    if (!p.prolifGen || p.gate.type !== 'range' || p.gate.x !== channel) continue;
    const key = p.parentId ?? '__root__';
    let entry = byParent.get(key);
    if (!entry) {
      entry = { parentId: p.parentId, gates: [] };
      byParent.set(key, entry);
    }
    entry.gates.push(p);
  }
  for (const entry of byParent.values()) {
    entry.gates.sort((a, b) => (a.prolifGen!.generation ?? 0) - (b.prolifGen!.generation ?? 0));
  }
  return [...byParent.values()];
}

/**
 * Resolve the best parent population for `sampleId` on dye `channel`:
 * 1) `preferredPopId` if it applies to `sampleId`
 * 2) same-path sibling via `resolvePopFor` if applicable
 * 3) an existing histogram/prolif plot's parent population for `sampleId` on `channel` (e.g. Kaluza per-sample trees)
 * 4) 'root'
 */
export function inferParentPopForSample(
  ws: Workspace,
  sampleId: string,
  channel: string,
  preferredPopId: string | null | undefined,
  opts?: { discoverFromPlots?: boolean },
): string {
  const pref = !preferredPopId || preferredPopId === 'root' ? 'root' : preferredPopId;
  if (pref !== 'root') {
    if (applies(ws, sampleId, pref)) return pref;
    const resolved = resolvePopFor(ws, sampleId, pref);
    if (resolved !== pref && applies(ws, sampleId, resolved)) return resolved;
  } else if (!opts?.discoverFromPlots) {
    return 'root';
  }
  // Look for a histogram/prolif plot pinned to this sample on the dye channel
  for (const sh of ws.worksheets) {
    for (const it of sh.items) {
      if (it.kind !== 'plot') continue;
      if ((it.plotType === 'histogram' || it.plotType === 'prolif') && it.xParam === channel) {
        const l0 = it.layers[0];
        if (l0 && l0.sample === sampleId && l0.population && l0.population !== 'root' && applies(ws, sampleId, l0.population)) {
          return l0.population;
        }
      }
    }
  }
  return 'root';
}

function gateGeomForSample(pop: Population, sampleId: string | null): GateGeom {
  return (sampleId && pop.overrides?.[sampleId]) || pop.gate;
}

function gatherVals(src: Float32Array, idx: Uint32Array): Float32Array {
  if (idx.length === src.length) return src;
  const out = new Float32Array(idx.length);
  for (let i = 0; i < idx.length; i++) out[i] = src[idx[i]];
  return out;
}

function defaultControlG0Linear(ws: Workspace, controlSampleId: string, controlPopId: string | null, channel: string): number | null {
  if (!engine.has(controlSampleId)) return null;
  const raw = engine.raw(ws, controlSampleId, channel);
  if (!raw) return null;
  const pop = !controlPopId || controlPopId === 'root' ? 'root' : controlPopId;
  const idx = engine.population(ws, controlSampleId, pop);
  const stats = computeControlStats(gatherVals(raw, idx));
  if (stats.nValid < 5 || !Number.isFinite(stats.mu)) return null;
  const sig = Number.isFinite(stats.sigma) && stats.sigma > 1e-4 ? stats.sigma : 0.05;
  return Math.pow(10, stats.mu - CONTROL_GUIDE_SIGMA * sig);
}

/** Whether `parentPopId` is already restricted exclusively to `sampleId` (e.g. Kaluza per-sample gate). */
function isParentRestrictedToSample(ws: Workspace, parentPopId: string | null, sampleId: string): boolean {
  if (!parentPopId) return false;
  let p = popById(ws, parentPopId);
  const seen = new Set<string>();
  while (p && !seen.has(p.id)) {
    seen.add(p.id);
    if (p.scope) {
      const onlyThis =
        (!p.scope.groups || p.scope.groups.length === 0) &&
        p.scope.samples?.length === 1 &&
        p.scope.samples[0] === sampleId;
      if (onlyThis) return true;
    }
    p = p.parentId ? popById(ws, p.parentId) : undefined;
  }
  return false;
}

/**
 * Control-first synchronization: set/update the G0 gate on the unstimulated control tube
 * and cascade contiguous 2-fold generation gates (G0..G(n-1)) onto the stimulated target
 * population(s) (and any other existing generation gate sets on the same channel).
 *
 * Handles BOTH shared gating trees (`controlPopId === stimPopId`, where `scope.ts` shows
 * only G0 on the control and G0..Gn on stimulated tubes) AND per-sample scoped trees
 * (e.g. Kaluza, where the control has its own parent gate `controlPopId !== stimPopId`).
 */
export function syncControlG0AndGenerations(opts: {
  controlSampleId: string;
  controlPopId: string | null;
  stimPopIds?: (string | null)[];
  channel: string;
  g0MinLinear: number;
  generations?: number;
  state?: BoundaryState;
  historyKey?: string;
}): boolean {
  const { controlSampleId, channel, g0MinLinear } = opts;
  if (!(g0MinLinear > 0) || !Number.isFinite(g0MinLinear) || !channel) return false;
  const st = useStore.getState();
  const ws = st.ws;
  const ctrlParent = !opts.controlPopId || opts.controlPopId === 'root' ? null : opts.controlPopId;
  const cfg = ws.proliferation;
  const generations = Math.max(2, Math.min(12, Math.round(opts.generations ?? cfg?.generations ?? 8)));
  const bgFloor =
    cfg?.bgMode === 'manual' && typeof cfg.bgManual === 'number' && Number.isFinite(cfg.bgManual)
      ? cfg.bgManual
      : null;

  const specs = buildGenerationGatesFromControlG0(Math.log10(g0MinLinear), generations, {
    backgroundFloorLog10: bgFloor,
    state: opts.state ?? 'manual',
  });
  if (!specs.length) return false;

  // Determine all stimulated parent populations that should carry full G0..G(n-1)
  const existingGroups = findAllProlifGenGroups(ws, channel);
  const existingGroupId = existingGroups[0]?.gates[0]?.prolifGen?.groupId ?? uid('pgen');

  const stimParentSet = new Set<string | null>();
  if (opts.stimPopIds && opts.stimPopIds.length > 0) {
    for (const id of opts.stimPopIds) stimParentSet.add(!id || id === 'root' ? null : id);
  } else {
    const defaultStim = !cfg?.population || cfg.population === 'root' ? null : cfg.population;
    stimParentSet.add(defaultStim);
  }
  // Also keep any existing multi-generation groups on this channel in sync
  for (const grp of existingGroups) {
    if (grp.gates.length >= 2) stimParentSet.add(grp.parentId);
  }

  // If the control parent is shared with a stimulated parent (common case for regular FCS),
  // a single G0..G(n-1) set under that parent shows ONLY G0 on the control (via scope.ts)
  // and ALL G0..G(n-1) on stimulated tubes.
  const ctrlIsSharedWithStim = stimParentSet.has(ctrlParent);

  if (!opts.historyKey) st.breakGroup();
  st.update((w) => {
    const upsertFullSet = (parentId: string | null) => {
      const cur = w.populations
        .filter((p) => p.parentId === parentId && !!p.prolifGen && p.gate.type === 'range' && p.gate.x === channel)
        .sort((a, b) => (a.prolifGen!.generation ?? 0) - (b.prolifGen!.generation ?? 0));

      if (cur.length > specs.length) {
        const dropIds = new Set(cur.slice(specs.length).map((p) => p.id));
        w.populations = w.populations.filter((p) => !dropIds.has(p.id));
      }

      for (const sp of specs) {
        const match = cur[sp.generation];
        const geom: GateGeom = { type: 'range', x: channel, min: sp.minLinear, max: sp.maxLinear };
        if (match) {
          match.gate = geom;
          // Clear per-sample overrides so stimulated tubes immediately reflect the new control G0
          if (match.overrides) delete match.overrides;
          match.color = sp.color;
          match.prolifGen = {
            groupId: existingGroupId,
            generation: sp.generation,
            totalGenerations: specs.length,
            loState: sp.loState,
            hiState: sp.hiState,
            locked: match.prolifGen?.locked ?? false,
            modelLo: sp.modelLoLinear,
            modelHi: sp.modelHiLinear,
          };
        } else {
          w.populations.push({
            id: uid('pop'),
            name: sp.name,
            parentId,
            gate: geom,
            color: sp.color,
            prolifGen: {
              groupId: existingGroupId,
              generation: sp.generation,
              totalGenerations: specs.length,
              loState: sp.loState,
              hiState: sp.hiState,
              locked: false,
              modelLo: sp.modelLoLinear,
              modelHi: sp.modelHiLinear,
            },
          });
        }
      }
    };

    for (const spId of stimParentSet) {
      upsertFullSet(spId);
    }

    // If the control has its own separate parent population (e.g. Kaluza per-sample gate BC vs BE),
    // place ONLY G0 under ctrlParent so the control plot clearly displays G0 without G1..Gn!
    if (!ctrlIsSharedWithStim) {
      const g0Spec = specs[0];
      const curCtrl = w.populations
        .filter((p) => p.parentId === ctrlParent && !!p.prolifGen && p.gate.type === 'range' && p.gate.x === channel)
        .sort((a, b) => (a.prolifGen!.generation ?? 0) - (b.prolifGen!.generation ?? 0));
      // Remove any G1..Gn mistakenly placed on a control-only parent
      const dropDiv = new Set(curCtrl.filter((p) => (p.prolifGen?.generation ?? 0) > 0).map((p) => p.id));
      if (dropDiv.size) w.populations = w.populations.filter((p) => !dropDiv.has(p.id));

      const g0Match = curCtrl.find((p) => p.prolifGen?.generation === 0);
      const geom: GateGeom = { type: 'range', x: channel, min: g0Spec.minLinear, max: g0Spec.maxLinear };
      const needScope = !isParentRestrictedToSample(w, ctrlParent, controlSampleId);
      if (g0Match) {
        g0Match.gate = geom;
        if (g0Match.overrides) delete g0Match.overrides;
        g0Match.color = g0Spec.color;
        if (needScope) g0Match.scope = { samples: [controlSampleId] };
        g0Match.prolifGen = {
          groupId: existingGroupId,
          generation: 0,
          totalGenerations: specs.length,
          loState: g0Spec.loState,
          hiState: 'model',
          locked: g0Match.prolifGen?.locked ?? false,
          modelLo: g0Spec.modelLoLinear,
          modelHi: Infinity,
        };
      } else {
        w.populations.push({
          id: uid('pop'),
          name: 'G0',
          parentId: ctrlParent,
          gate: geom,
          color: g0Spec.color,
          ...(needScope ? { scope: { samples: [controlSampleId] } } : {}),
          prolifGen: {
            groupId: existingGroupId,
            generation: 0,
            totalGenerations: specs.length,
            loState: g0Spec.loState,
            hiState: 'model',
            locked: false,
            modelLo: g0Spec.modelLoLinear,
            modelHi: Infinity,
          },
        });
      }
    }
  }, opts.historyKey);
  return true;
}

/** Extract current ProlifGenGateSpec[] from workspace populations for a sample. */
export function currentProlifSpecs(gates: Population[], sampleId: string | null): ProlifGenGateSpec[] {
  return gates.map((p, idx) => {
    const g = gateGeomForSample(p, sampleId);
    const minLinear = g.type === 'range' ? g.min : -Infinity;
    const maxLinear = g.type === 'range' ? g.max : Infinity;
    const minLog10 = Number.isFinite(minLinear) && minLinear > 0 ? Math.log10(minLinear) : -Infinity;
    const maxLog10 = Number.isFinite(maxLinear) && maxLinear > 0 ? Math.log10(maxLinear) : Infinity;
    return {
      generation: p.prolifGen?.generation ?? idx,
      name: p.name,
      minLinear,
      maxLinear,
      minLog10,
      maxLog10,
      color: p.color,
      loState: p.prolifGen?.loState ?? 'model',
      hiState: p.prolifGen?.hiState ?? 'model',
      modelLoLinear: p.prolifGen?.modelLo ?? minLinear,
      modelHiLinear: p.prolifGen?.modelHi ?? maxLinear,
    };
  });
}

/**
 * Derive or re-derive contiguous generation range gates (G0..G(n-1)) from the proliferation model
 * for `(sampleId, parentPopId, channel)`.
 * - Preserves manual boundaries unless `resetManual` is true.
 * - Skips locked gates unless `resetManual` is true.
 * - Uses sample overrides when `perSample` is true and gates already exist.
 */
export function syncProlifGenerationGates(
  sampleId: string | null,
  parentPopId: string | null,
  channel: string,
  opts: { resetManual?: boolean; perSample?: boolean } = {},
): boolean {
  const st = useStore.getState();
  const ws = st.ws;
  let sid = sampleId ?? st.ui.activeSampleId;
  const parent = !parentPopId || parentPopId === 'root' ? null : parentPopId;

  // Unstained background control never gets generation gates
  if (sid && isProlifBgControl(ws, sid)) {
    const exp = ws.samples.find((s) => !isProlifControlSample(ws, s.id) && engine.has(s.id));
    if (!exp) {
      st.toast('Select an undivided control or experimental sample to create generation gates.', 'info');
      return false;
    }
    sid = exp.id;
  }

  // If called directly on the undivided control sample, run control-first G0 setup
  // (places G0 on the control and cascades G0..G(n-1) onto stimulated target(s)).
  if (sid && isProlifUndividedControl(ws, sid)) {
    const g0Lin = defaultControlG0Linear(ws, sid, parent, channel);
    if (g0Lin === null) return false;
    const cfg = ws.proliferation;
    const stimTargets: (string | null)[] = [];
    if (cfg?.population && cfg.population !== 'root') stimTargets.push(cfg.population);
    else stimTargets.push(parent);
    for (const s of ws.samples) {
      if (isProlifControlSample(ws, s.id) || !engine.has(s.id)) continue;
      const pForS = inferParentPopForSample(ws, s.id, channel, cfg?.population ?? parent);
      stimTargets.push(pForS === 'root' ? null : pForS);
    }
    return syncControlG0AndGenerations({
      controlSampleId: sid,
      controlPopId: parent,
      stimPopIds: stimTargets,
      channel,
      g0MinLinear: g0Lin,
      generations: cfg?.generations ?? 8,
      state: 'model',
    });
  }

  if (!sid || !engine.has(sid)) return false;
  const fit = engine.proliferation(ws, sid, parent ?? 'root', channel);
  if (!fit || !fit.ok) return false;

  const existing = findProlifGenGates(ws, parent, channel);
  if (existing.length && existing.every((g) => g.prolifGen?.locked) && !opts.resetManual) {
    st.toast('Generation gates are locked. Unlock them to re-derive from model.', 'info');
    return false;
  }

  // Extract existing boundaries for preserving manual boundaries during model refit
  const existingBoundaries: { tLog10: number; state: BoundaryState }[] = [];
  for (let i = 0; i < existing.length - 1; i++) {
    const g = gateGeomForSample(existing[i], sid);
    const tLin = g.type === 'range' ? g.min : NaN;
    const tLog10 = Number.isFinite(tLin) && tLin > 0 ? Math.log10(tLin) : NaN;
    existingBoundaries.push({
      tLog10,
      state: existing[i].prolifGen?.loState ?? 'model',
    });
  }

  const cfg = ws.proliferation;
  const bgFloor =
    cfg?.bgMode === 'manual' && typeof cfg.bgManual === 'number' && Number.isFinite(cfg.bgManual)
      ? cfg.bgManual
      : null;

  const { gates: specs } = computeGenerationGateDefs(fit, {
    backgroundFloorLog10: bgFloor,
    existingBoundaries,
    preserveManual: !opts.resetManual && existing.length > 0,
  });

  const groupId = existing[0]?.prolifGen?.groupId ?? findAllProlifGenGroups(ws, channel)[0]?.gates[0]?.prolifGen?.groupId ?? uid('pgen');
  const ctrlSid = cfg?.controlSampleId && engine.has(cfg.controlSampleId) ? cfg.controlSampleId : null;
  const ctrlParent = ctrlSid
    ? (() => {
        const p = inferParentPopForSample(ws, ctrlSid, channel, cfg?.controlPopId ?? cfg?.population ?? parent);
        return p === 'root' ? null : p;
      })()
    : null;

  st.breakGroup();
  st.update((w) => {
    const cur = w.populations
      .filter((p) => p.parentId === parent && !!p.prolifGen && p.gate.type === 'range' && p.gate.x === channel)
      .sort((a, b) => (a.prolifGen!.generation ?? 0) - (b.prolifGen!.generation ?? 0));

    // If generation count changed and not per-sample override, replace old trailing generations
    if (!opts.perSample && cur.length > specs.length) {
      const dropIds = new Set(cur.slice(specs.length).map((p) => p.id));
      w.populations = w.populations.filter((p) => !dropIds.has(p.id));
    }

    for (const sp of specs) {
      const match = cur[sp.generation];
      const geom: GateGeom = { type: 'range', x: channel, min: sp.minLinear, max: sp.maxLinear };
      if (match) {
        const locked = !!match.prolifGen?.locked && !opts.resetManual;
        if (locked) continue;
        if (opts.perSample) {
          match.overrides = { ...(match.overrides ?? {}), [sid!]: geom };
        } else {
          match.gate = geom;
          if (match.overrides?.[sid!]) delete match.overrides[sid!];
        }
        match.color = sp.color;
        match.prolifGen = {
          groupId,
          generation: sp.generation,
          totalGenerations: specs.length,
          loState: sp.loState,
          hiState: sp.hiState,
          locked: false,
          modelLo: sp.modelLoLinear,
          modelHi: sp.modelHiLinear,
        };
      } else {
        w.populations.push({
          id: uid('pop'),
          name: sp.name,
          parentId: parent,
          gate: geom,
          color: sp.color,
          prolifGen: {
            groupId,
            generation: sp.generation,
            totalGenerations: specs.length,
            loState: sp.loState,
            hiState: sp.hiState,
            locked: false,
            modelLo: sp.modelLoLinear,
            modelHi: sp.modelHiLinear,
          },
        });
      }
    }

    // Always ensure the undivided control's own parent population also has G0 when ctrlParent !== parent
    if (ctrlSid && ctrlParent !== parent && specs.length > 0 && inScopeChain(w, ctrlSid, ctrlParent)) {
      const g0Spec = specs[0];
      const curCtrl = w.populations.filter(
        (p) => p.parentId === ctrlParent && p.prolifGen?.generation === 0 && p.gate.type === 'range' && p.gate.x === channel,
      );
      const geom: GateGeom = { type: 'range', x: channel, min: g0Spec.minLinear, max: Infinity };
      const needScope = !isParentRestrictedToSample(w, ctrlParent, ctrlSid);
      if (curCtrl[0]) {
        curCtrl[0].gate = geom;
        curCtrl[0].color = g0Spec.color;
        if (needScope) curCtrl[0].scope = { samples: [ctrlSid] };
        if (curCtrl[0].prolifGen) {
          curCtrl[0].prolifGen.groupId = groupId;
          curCtrl[0].prolifGen.loState = g0Spec.loState;
          curCtrl[0].prolifGen.modelLo = g0Spec.modelLoLinear;
        }
      } else {
        w.populations.push({
          id: uid('pop'),
          name: 'G0',
          parentId: ctrlParent,
          gate: geom,
          color: g0Spec.color,
          ...(needScope ? { scope: { samples: [ctrlSid] } } : {}),
          prolifGen: {
            groupId,
            generation: 0,
            totalGenerations: specs.length,
            loState: g0Spec.loState,
            hiState: 'model',
            locked: false,
            modelLo: g0Spec.modelLoLinear,
            modelHi: Infinity,
          },
        });
      }
    }
  });
  return true;
}

/**
 * Drag a shared boundary of a proliferation generation gate.
 * Moves both Gi (lower edge) and G(i+1) (upper edge) simultaneously so gates remain contiguous,
 * unless `detach` (Alt key) is true. Enforces minimum width 0.05 decade and optional bin snapping.
 */
export function dragProlifBoundary(
  parentPopId: string | null,
  channel: string,
  sampleId: string | null,
  movedPopId: string,
  handle: 'min' | 'max',
  newRawValue: number,
  opts: { detach?: boolean; historyKey: string; binEdges?: Float64Array | null },
): boolean {
  const st = useStore.getState();
  const ws = st.ws;
  const gates = findProlifGenGates(ws, parentPopId, channel);
  const idx = gates.findIndex((p) => p.id === movedPopId);
  if (idx < 0) return false;
  if (gates[idx].prolifGen?.locked) return false;
  if (!(newRawValue > 0) || !Number.isFinite(newRawValue)) return false;

  const isG0OnControl =
    isProlifUndividedControl(ws, sampleId) &&
    gates[idx].prolifGen?.generation === 0 &&
    handle === 'min' &&
    !opts.detach;

  if (isG0OnControl) {
    const t0Log10 = Math.log10(newRawValue);
    const allGroups = findAllProlifGenGroups(ws, channel);
    st.update((w) => {
      for (const grp of allGroups) {
        if (grp.gates.length === 1 && grp.gates[0].prolifGen?.generation === 0) {
          const p = w.populations.find((x) => x.id === grp.gates[0].id);
          if (!p) continue;
          p.gate = { type: 'range', x: channel, min: newRawValue, max: Infinity };
          if (p.overrides) delete p.overrides;
          if (p.prolifGen) p.prolifGen.loState = 'manual';
          continue;
        }
        if (grp.gates.length < 2) continue;
        const specs = currentProlifSpecs(grp.gates, null);
        const redesigned = cascadeGenerationGatesFromG0(specs, t0Log10, {
          binEdges: opts.binEdges,
        });
        for (let i = 0; i < grp.gates.length; i++) {
          const p = w.populations.find((x) => x.id === grp.gates[i].id);
          const sp = redesigned[i];
          if (!p || !sp) continue;
          p.gate = { type: 'range', x: channel, min: sp.minLinear, max: sp.maxLinear };
          // Clear stale per-sample overrides so every stimulated tube immediately updates
          if (p.overrides) delete p.overrides;
          if (p.prolifGen) {
            p.prolifGen.loState = sp.loState;
            p.prolifGen.hiState = sp.hiState;
          }
        }
      }
    }, opts.historyKey);
    return true;
  }

  if (gates.length < 2) return false;

  // Map (generation index, handle) to shared boundary index i between Gi (min) and G(i+1) (max)
  const boundaryIdx = handle === 'min' ? idx : idx - 1;
  if (boundaryIdx < 0 || boundaryIdx >= gates.length - 1) return false;

  const specs = currentProlifSpecs(gates, sampleId);

  const moved = moveGenerationBoundary(specs, boundaryIdx, Math.log10(newRawValue), {
    binEdges: opts.binEdges,
    detach: opts.detach,
    side: handle === 'min' ? 'hi' : 'lo',
  });

  const hiId = gates[boundaryIdx].id;
  const loId = gates[boundaryIdx + 1].id;
  const spHi = moved[boundaryIdx];
  const spLo = moved[boundaryIdx + 1];

  st.update((w) => {
    const applyOne = (id: string, sp: ProlifGenGateSpec) => {
      const p = w.populations.find((x) => x.id === id);
      if (!p) return;
      const geom: GateGeom = { type: 'range', x: channel, min: sp.minLinear, max: sp.maxLinear };
      if (sampleId && p.overrides?.[sampleId]) p.overrides[sampleId] = geom;
      else p.gate = geom;
      if (p.prolifGen) {
        p.prolifGen.loState = sp.loState;
        p.prolifGen.hiState = sp.hiState;
      }
    };
    if (!opts.detach || handle === 'min') applyOne(hiId, spHi);
    if (!opts.detach || handle === 'max') applyOne(loId, spLo);
  }, opts.historyKey);
  return true;
}

/** Snap G0's lower edge (boundary t_0 between G0 and G1) to the advisory control guide mu_c - 2.5*sigma_c. */
export function snapG0ToControlGuide(sampleId: string | null, parentPopId: string | null, channel: string): boolean {
  const st = useStore.getState();
  const ws = st.ws;
  const sid = sampleId ?? st.ui.activeSampleId;
  if (!sid) return false;
  const ctrlSid = ws.proliferation?.controlSampleId ?? (isProlifUndividedControl(ws, sid) ? sid : null);
  const ctrlPop = ctrlSid ? inferParentPopForSample(ws, ctrlSid, channel, ws.proliferation?.controlPopId ?? parentPopId) : null;
  const summary = engine.prolifGateSummary(ws, sid, parentPopId, channel);
  const targetLinear =
    summary.controlGuide?.guideLinear ??
    (ctrlSid ? defaultControlG0Linear(ws, ctrlSid, ctrlPop, channel) : null);
  if (!(targetLinear && targetLinear > 0 && Number.isFinite(targetLinear))) return false;

  if (ctrlSid) {
    const stimTargets: (string | null)[] = [];
    const pNorm = !parentPopId || parentPopId === 'root' ? null : parentPopId;
    if (pNorm !== (ctrlPop === 'root' ? null : ctrlPop)) stimTargets.push(pNorm);
    const cfgPop = !ws.proliferation?.population || ws.proliferation.population === 'root' ? null : ws.proliferation.population;
    stimTargets.push(cfgPop);
    return syncControlG0AndGenerations({
      controlSampleId: ctrlSid,
      controlPopId: ctrlPop === 'root' ? null : ctrlPop,
      stimPopIds: stimTargets,
      channel,
      g0MinLinear: targetLinear,
      generations: ws.proliferation?.generations ?? 8,
      state: 'model',
    });
  }

  if (summary.gates.length < 2) return false;
  st.breakGroup();
  return dragProlifBoundary(parentPopId, channel, sid, summary.gates[0].id, 'min', targetLinear, {
    detach: false,
    historyKey: `prolif-snap-ctrl:${channel}`,
  });
}

/** Reset a single boundary `boundaryIdx` (between Gi and G(i+1)) back to its model-derived location. */
export function resetSingleProlifBoundary(
  sampleId: string | null,
  parentPopId: string | null,
  channel: string,
  boundaryIdx: number,
): boolean {
  const st = useStore.getState();
  const gates = findProlifGenGates(st.ws, parentPopId, channel);
  if (boundaryIdx < 0 || boundaryIdx >= gates.length - 1) return false;
  const gHi = gates[boundaryIdx];
  const gLo = gates[boundaryIdx + 1];
  const modelT = gHi.prolifGen?.modelLo;
  if (typeof modelT !== 'number' || !Number.isFinite(modelT) || !(modelT > 0)) return false;

  st.breakGroup();
  st.update((w) => {
    const pHi = w.populations.find((x) => x.id === gHi.id);
    const pLo = w.populations.find((x) => x.id === gLo.id);
    if (!pHi || !pLo) return;
    const gh = gateGeomForSample(pHi, sampleId);
    const gl = gateGeomForSample(pLo, sampleId);
    if (gh.type === 'range') {
      const ng: GateGeom = { ...gh, min: modelT };
      if (sampleId && pHi.overrides?.[sampleId]) pHi.overrides[sampleId] = ng;
      else pHi.gate = ng;
    }
    if (gl.type === 'range') {
      const ng: GateGeom = { ...gl, max: modelT };
      if (sampleId && pLo.overrides?.[sampleId]) pLo.overrides[sampleId] = ng;
      else pLo.gate = ng;
    }
    if (pHi.prolifGen) pHi.prolifGen.loState = 'model';
    if (pLo.prolifGen) pLo.prolifGen.hiState = 'model';
  });
  return true;
}

/** Toggle lock state on all child proliferation generation gates of `(parentPopId, channel)`. */
export function toggleLockProlifGates(parentPopId: string | null, channel: string): boolean {
  const st = useStore.getState();
  const gates = findProlifGenGates(st.ws, parentPopId, channel);
  if (!gates.length) return false;
  const nextLocked = !gates.every((g) => g.prolifGen?.locked);
  const ids = new Set(gates.map((g) => g.id));
  st.breakGroup();
  st.update((w) => {
    for (const p of w.populations) {
      if (ids.has(p.id) && p.prolifGen) p.prolifGen.locked = nextLocked;
    }
  });
  return nextLocked;
}

/** Copy this sample's generation gate boundaries to every sample in `groupId` via FlowState's sample overrides. */
export function copyProlifGatesToGroup(
  fromSampleId: string,
  groupId: string,
  parentPopId: string | null,
  channel: string,
): number {
  const st = useStore.getState();
  const group = st.ws.groups.find((g) => g.id === groupId);
  const gates = findProlifGenGates(st.ws, parentPopId, channel);
  if (!group || !gates.length) return 0;
  const ids = new Set(gates.map((g) => g.id));
  st.breakGroup();
  st.update((w) => {
    for (const p of w.populations) {
      if (!ids.has(p.id)) continue;
      const srcGeom = p.overrides?.[fromSampleId] ?? p.gate;
      p.overrides = { ...(p.overrides ?? {}) };
      for (const sid of group.sampleIds) {
        p.overrides[sid] = { ...srcGeom };
      }
    }
  });
  return group.sampleIds.length;
}

/** Apply control G0 lower boundary (and cascade G1..Gn in 2-fold steps) across all samples. */
export function applyControlG0ToAllSamples(parentPopId: string | null, channel: string): boolean {
  const st = useStore.getState();
  const ws = st.ws;
  const sid = st.ui.activeSampleId ?? ws.samples[0]?.id ?? null;
  if (!sid) return false;
  const ctrlSid = ws.proliferation?.controlSampleId ?? (isProlifUndividedControl(ws, sid) ? sid : null);
  if (ctrlSid && engine.has(ctrlSid)) {
    const ctrlPop = inferParentPopForSample(ws, ctrlSid, channel, ws.proliferation?.controlPopId ?? parentPopId);
    const ctrlG0 = findControlG0Gate(ws, ctrlPop === 'root' ? null : ctrlPop, channel);
    const existingG0Min =
      ctrlG0 && ctrlG0.gate.type === 'range' && Number.isFinite(ctrlG0.gate.min) && ctrlG0.gate.min > 0
        ? ctrlG0.gate.min
        : null;
    const t0Lin = existingG0Min ?? defaultControlG0Linear(ws, ctrlSid, ctrlPop, channel);
    if (!(t0Lin && t0Lin > 0 && Number.isFinite(t0Lin))) return false;
    const stimTargets: (string | null)[] = [];
    const pNorm = !parentPopId || parentPopId === 'root' ? null : parentPopId;
    if (pNorm) stimTargets.push(pNorm);
    const cfgPop = !ws.proliferation?.population || ws.proliferation.population === 'root' ? null : ws.proliferation.population;
    stimTargets.push(cfgPop);
    for (const s of ws.samples) {
      if (isProlifControlSample(ws, s.id) || !engine.has(s.id)) continue;
      const pForS = inferParentPopForSample(ws, s.id, channel, cfgPop ?? pNorm);
      stimTargets.push(pForS === 'root' ? null : pForS);
    }
    return syncControlG0AndGenerations({
      controlSampleId: ctrlSid,
      controlPopId: ctrlPop === 'root' ? null : ctrlPop,
      stimPopIds: stimTargets,
      channel,
      g0MinLinear: t0Lin,
      generations: ws.proliferation?.generations ?? 8,
      state: ctrlG0?.prolifGen?.loState ?? 'model',
    });
  }

  const summary = engine.prolifGateSummary(ws, sid, parentPopId, channel);
  if (!summary.controlGuide || summary.gates.length < 2) return false;
  const t0Lin = summary.controlGuide.guideLinear;
  if (!(t0Lin > 0) || !Number.isFinite(t0Lin)) return false;
  const specs = currentProlifSpecs(summary.gates, null);
  const redesigned = cascadeGenerationGatesFromG0(specs, Math.log10(t0Lin));

  st.breakGroup();
  st.update((w) => {
    for (let i = 0; i < summary.gates.length; i++) {
      const p = w.populations.find((x) => x.id === summary.gates[i].id);
      const sp = redesigned[i];
      if (!p || !sp) continue;
      const geom: GateGeom = { type: 'range', x: channel, min: sp.minLinear, max: sp.maxLinear };
      p.gate = geom;
      if (p.overrides) {
        for (const k of Object.keys(p.overrides)) {
          p.overrides[k] = { ...geom };
        }
      }
      if (p.prolifGen) {
        p.prolifGen.loState = sp.loState;
        p.prolifGen.hiState = sp.hiState;
      }
    }
  });
  return true;
}

/** Create a new Proliferation (dye dilution) plot on `sheetId` and generate its editable generation gates. */
export function addProliferationPlot(
  sheetId: string,
  opts?: { popId?: string; channel?: string; sampleId?: 'active' | string },
): PlotItem | null {
  const st = useStore.getState();
  const ws = st.ws;
  const sheet = ws.worksheets.find((s) => s.id === sheetId);
  if (!sheet) return null;
  const ch = opts?.channel ?? pickProlifChannel(ws);
  const pop = opts?.popId ?? ws.proliferation?.population ?? st.ui.selectedPopId ?? 'root';
  const { w, h } = defaultPlotSize();
  const pos = findFreeSlot(sheet, w, h);
  const it = newPlotItem('prolif', ch, ch, pos.x, pos.y, w, h, pop, opts?.sampleId ?? 'active');
  it.options.histMode = 'count';
  it.options.prolifShowModel = false;
  it.options.prolifShowMetrics = false;
  it.options.prolifShowControlGuide = true;
  it.options.prolifShowResiduals = false;
  it.options.prolifIndicesSource = ws.proliferation?.indicesSource ?? 'model';
  addItems(sheetId, [it]);

  // Ensure workspace proliferation config tracks this channel/pop and auto-create editable generation gates
  st.update((wr) => {
    if (!wr.proliferation) {
      wr.proliferation = {
        population: pop,
        channel: ch,
        generations: 8,
        autoG: false,
        widthMode: 'common',
        bins: 256,
        lockGen0: false,
        bgMode: 'none',
        indicesSource: 'model',
      };
    } else {
      wr.proliferation.channel = ch;
      wr.proliferation.population = pop;
    }
  });
  const targetSample = opts?.sampleId && opts.sampleId !== 'active' ? opts.sampleId : st.ui.activeSampleId;
  if (targetSample) {
    syncProlifGenerationGates(targetSample, pop, ch, { resetManual: false });
  }
  return it;
}

/**
 * Add a clean side-by-side proliferation plot set to `sheetId`:
 * - First: the unstimulated control plot (showing original histogram + ONLY the G0 gate),
 * - Then: each stimulated sample plot (showing original histogram + all G0..G(n-1) gates).
 * All plots start with model curve overlay OFF (user can toggle it on/off in the Inspector).
 */
export function addProlifControlAndStimPlots(
  sheetId: string,
  opts: {
    channel: string;
    controlSampleId?: string;
    controlPopId?: string;
    stimSampleIds: string[];
    stimPopId: string;
    g0MinLinear?: number | null;
  },
): PlotItem[] {
  const st = useStore.getState();
  const ws = st.ws;
  const sheet = ws.worksheets.find((s) => s.id === sheetId);
  if (!sheet || !opts.channel) return [];

  const ch = opts.channel;
  const ctrlSid = opts.controlSampleId && engine.has(opts.controlSampleId) ? opts.controlSampleId : undefined;
  const ctrlPop = ctrlSid
    ? inferParentPopForSample(ws, ctrlSid, ch, opts.controlPopId ?? opts.stimPopId, { discoverFromPlots: true })
    : undefined;

  const stimEntries = opts.stimSampleIds
    .filter((id) => engine.has(id) && !isProlifControlSample(ws, id))
    .map((id) => ({
      sampleId: id,
      popId: inferParentPopForSample(ws, id, ch, opts.stimPopId, { discoverFromPlots: true }),
    }));

  // Ensure G0 exists on control AND G0..Gn exist on every stimulated parent population
  if (ctrlSid && ctrlPop) {
    const existingG0 = findControlG0Gate(ws, ctrlPop === 'root' ? null : ctrlPop, ch);
    const existingG0Min =
      existingG0 && existingG0.gate.type === 'range' && Number.isFinite(existingG0.gate.min) && existingG0.gate.min > 0
        ? existingG0.gate.min
        : null;
    const g0Lin = opts.g0MinLinear ?? existingG0Min ?? defaultControlG0Linear(ws, ctrlSid, ctrlPop, ch);
    if (g0Lin && g0Lin > 0) {
      syncControlG0AndGenerations({
        controlSampleId: ctrlSid,
        controlPopId: ctrlPop === 'root' ? null : ctrlPop,
        stimPopIds: stimEntries.length ? stimEntries.map((e) => (e.popId === 'root' ? null : e.popId)) : [opts.stimPopId === 'root' ? null : opts.stimPopId],
        channel: ch,
        g0MinLinear: g0Lin,
        generations: ws.proliferation?.generations ?? 8,
        state: existingG0?.prolifGen?.loState ?? 'model',
      });
    }
  } else if (stimEntries.length > 0) {
    for (const e of stimEntries) {
      syncProlifGenerationGates(e.sampleId, e.popId, ch, { resetManual: false });
    }
  }

  const { w, h } = defaultPlotSize();
  const gap = sheet.grid;
  const toBuild: { sampleId: string; popId: string; isControl: boolean }[] = [];
  if (ctrlSid && ctrlPop) toBuild.push({ sampleId: ctrlSid, popId: ctrlPop, isControl: true });
  for (const e of stimEntries) toBuild.push({ sampleId: e.sampleId, popId: e.popId, isControl: false });

  if (!toBuild.length) return [];

  const start = findFreeSlot(sheet, w, h);
  const perRow = Math.max(1, Math.floor((sheet.page.w - start.x - gap) / (w + gap)));
  const created: PlotItem[] = toBuild.map((entry, idx) => {
    const col = idx % perRow;
    const row = Math.floor(idx / perRow);
    const it = newPlotItem('prolif', ch, ch, start.x + col * (w + gap), start.y + row * (h + gap), w, h, entry.popId, entry.sampleId);
    it.options.histMode = 'count';
    it.options.prolifShowModel = false;
    it.options.prolifShowMetrics = false;
    it.options.prolifShowControlGuide = true;
    it.options.prolifShowResiduals = false;
    it.options.prolifIndicesSource = ws.proliferation?.indicesSource ?? 'model';
    return it;
  });

  addItems(sheetId, created);
  return created;
}
