// SPDX-License-Identifier: AGPL-3.0-only
// Unit & workflow tests for FlowJo .wsp sample references, 3-tier FCS matching, extended count check,
// content sniffing (misleading extensions, Kaluza honest recognition), and ZIP-bomb protection.
import { strToU8, zipSync } from 'fflate';
import { writeFcs } from '../src/core/fcs';
import { engine } from '../src/core/engine';
import { extractWspSampleReferences, importFlowJo } from '../src/core/flowjo';
import { checkZipSafety, sniffFileBytes } from '../src/core/fileSniff';
import { evaluateCountCheck, matchFcsToReferences, type FcsMatchCandidate } from '../src/core/sampleMatch';
import { emptyWorkspace, type SampleRef } from '../src/core/model';
import { newBlankWorkspace, openFiles, serializeWorkspace } from '../src/io/files';
import { confirmSampleMatch, loadFcsFiles, resolvePendingMatch, useStore } from '../src/state/store';
import { tableMatrix } from '../src/ui/TablesView';

const NS =
  'xmlns:gating="http://www.isac-net.org/std/Gating-ML/v2.0/gating" xmlns:transforms="http://www.isac-net.org/std/Gating-ML/v2.0/transformations" xmlns:data-type="http://www.isac-net.org/std/Gating-ML/v2.0/datatypes"';

function makeWsp(
  samples: { id: number; uri: string; tot: number; kw?: Record<string, string>; gateCount?: number; groups?: string[] }[],
  channels: string[] = ['FSC-A', 'SSC-A', 'LIVE_DEAD Aqua-A'],
): string {
  const sampleXml = samples
    .map((s) => {
      const name = s.uri.split('/').pop()!;
      const kw: Record<string, string> = {
        $PAR: String(channels.length),
        $TOT: String(s.tot),
        ...(s.kw ?? {}),
      };
      channels.forEach((ch, idx) => {
        kw[`$P${idx + 1}N`] = ch;
        kw[`$P${idx + 1}R`] = '262144';
      });
      return `<Sample>
  <DataSet uri="${s.uri}" sampleID="${s.id}"/>
  <Keywords>${Object.entries(kw)
    .map(([k, v]) => `<Keyword name="${k}" value="${v}"/>`)
    .join('')}</Keywords>
  <SampleNode name="${name}" count="${s.tot}" sampleID="${s.id}">
    <Subpopulations>
      <Population name="HiFSC" count="${s.gateCount ?? -1}">
        <Gate><gating:RectangleGate eventsInside="1">
          <gating:dimension gating:min="1000"><data-type:fcs-dimension data-type:name="FSC-A"/></gating:dimension>
        </gating:RectangleGate></Gate>
      </Population>
    </Subpopulations>
  </SampleNode>
</Sample>`;
    })
    .join('\n');

  const groupNames = [...new Set(samples.flatMap((s) => s.groups ?? []))];
  const groupsXml = groupNames.length
    ? `<Groups>${groupNames
        .map(
          (g) =>
            `<GroupNode name="${g}"><Group><SampleRefs>${samples
              .filter((s) => s.groups?.includes(g))
              .map((s) => `<SampleRef sampleID="${s.id}"/>`)
              .join('')}</SampleRefs></Group></GroupNode>`,
        )
        .join('')}</Groups>`
    : '';

  return `<?xml version="1.0"?><Workspace version="20.0" flowJoVersion="10.8.1" ${NS}>${groupsXml}<SampleList>${sampleXml}</SampleList></Workspace>`;
}

function makeFcsBytes(n: number, channels: string[] = ['FSC-A', 'SSC-A', 'LIVE/DEAD Aqua-A'], base = 0, kw: Record<string, string> = {}): Uint8Array {
  const data = channels.map((_, ci) => Float32Array.from({ length: n }, (__, i) => (ci === 0 ? base + i : i)));
  return writeFcs({
    channels: channels.map((name) => ({ name, range: 262144 })),
    data,
    keywords: kw,
  });
}

function sampleRef(partial: Partial<SampleRef> & { id: string; fileName: string; eventCount: number }): SampleRef {
  return {
    name: partial.fileName.replace(/\.fcs$/i, ''),
    fileSize: 0,
    channels: [
      { name: 'FSC-A', label: '', range: 262144 },
      { name: 'SSC-A', label: '', range: 262144 },
      { name: 'LIVE_DEAD Aqua-A', label: '', range: 262144 },
    ],
    compId: null,
    ...partial,
  };
}

beforeEach(() => {
  newBlankWorkspace();
  useStore.getState().setUI({ toasts: [] } as never);
});

describe('Part A1: FlowJo .wsp sample reference extraction', () => {
  it('captures sourceUri, GUID, $FIL, $TOT, ordered $PnN, groups, and gate counts on missing samples', () => {
    const xml = makeWsp([
      {
        id: 10,
        uri: 'file:/C:/exp/Tube_A.fcs',
        tot: 400,
        kw: { $FIL: 'Tube_A_orig.fcs', $GUID: 'abc-123-guid' },
        gateCount: 150,
        groups: ['Stim'],
      },
      {
        id: 11,
        uri: 'file:/C:/exp/Tube_B.fcs',
        tot: 600,
        kw: { $FIL: 'Tube_B_orig.fcs' },
        gateCount: 200,
        groups: ['Control'],
      },
    ]);
    const res = importFlowJo(xml, { name: 'exp' });
    expect(res.workspace.samples).toHaveLength(2);
    expect(res.workspace.samples[0].sourceUri).toBe('file:/C:/exp/Tube_A.fcs');
    expect(res.workspace.samples[0].guid).toBe('abc-123-guid');
    expect(res.workspace.samples[0].dataSource).toBe('missing');

    const refs = extractWspSampleReferences(res.workspace);
    expect(refs).toHaveLength(2);
    expect(refs[0]).toMatchObject({
      fileName: 'Tube_A.fcs',
      sourceUri: 'file:/C:/exp/Tube_A.fcs',
      guid: 'abc-123-guid',
      fil: 'Tube_A_orig.fcs',
      eventCount: 400,
      channels: ['FSC-A', 'SSC-A', 'LIVE_DEAD Aqua-A'],
      groups: ['Stim'],
      gateCount: 1,
    });
    expect(refs[1].groups).toEqual(['Control']);
  });
});

describe('Part A2: 3-tier FCS-to-sample-reference matching (pure)', () => {
  it('follows strict priority: (1) exact filename -> (2) GUID / $FIL -> (3) $TOT + ordered $PnN (probable)', () => {
    const waiting = [
      sampleRef({ id: 's1', fileName: 'Tube1.fcs', eventCount: 500 }),
      sampleRef({ id: 's2', fileName: 'Tube2.fcs', eventCount: 600, guid: 'GUID-222', info: { File: 'orig_two.fcs' } }),
      sampleRef({ id: 's3', fileName: 'Tube3.fcs', eventCount: 700, info: { File: 'orig_three.fcs' } }),
      sampleRef({ id: 's4', fileName: 'Tube4.fcs', eventCount: 800 }),
    ];
    const cands: FcsMatchCandidate[] = [
      // Tier 1: exact filename (case-insensitive)
      { key: 'c0', fileName: 'tube1.FCS', eventCount: 500, channels: ['FSC-A', 'SSC-A', 'LIVE/DEAD Aqua-A'] },
      // Tier 2a: renamed file matched by GUID
      { key: 'c1', fileName: 'renamed_x.fcs', eventCount: 600, guid: 'guid-222', channels: ['FSC-A', 'SSC-A', 'LIVE/DEAD Aqua-A'] },
      // Tier 2b: renamed file matched by $FIL
      { key: 'c2', fileName: 'renamed_y.fcs', eventCount: 700, fil: 'C:\\data\\ORIG_THREE.FCS', channels: ['FSC-A', 'SSC-A', 'LIVE/DEAD Aqua-A'] },
      // Tier 3: renamed file without matching GUID/$FIL, matched by exact $TOT + exact ordered $PnN (with FlowJo '/' -> '_' normalization) -> probable
      { key: 'c3', fileName: 'completely_renamed.fcs', eventCount: 800, channels: ['FSC-A', 'SSC-A', 'LIVE/DEAD Aqua-A'] },
    ];
    const plan = matchFcsToReferences(cands, waiting);
    expect(plan.outcomes[0]).toMatchObject({ sampleId: 's1', confidence: 'exact' });
    expect(plan.outcomes[1]).toMatchObject({ sampleId: 's2', confidence: 'guid' });
    expect(plan.outcomes[2]).toMatchObject({ sampleId: 's3', confidence: 'guid' });
    expect(plan.outcomes[3]).toMatchObject({ sampleId: 's4', confidence: 'probable' });
    expect(plan.ambiguous).toHaveLength(0);
    expect(plan.unmatched).toHaveLength(0);
  });

  it('never matches on weaker evidence silently (different $PnN order or $TOT mismatch stays unmatched; ties are ambiguous)', () => {
    const waiting = [
      sampleRef({ id: 's1', fileName: 'A.fcs', eventCount: 500 }),
      sampleRef({ id: 's2', fileName: 'B.fcs', eventCount: 500 }),
    ];
    // Reordered channels: must NOT match silently even with identical $TOT
    const reordered = matchFcsToReferences(
      [{ key: 'c0', fileName: 'other.fcs', eventCount: 500, channels: ['SSC-A', 'FSC-A', 'LIVE/DEAD Aqua-A'] }],
      [waiting[0]],
    );
    expect(reordered.outcomes[0].sampleId).toBeUndefined();
    expect(reordered.unmatched).toEqual([0]);

    // Same $TOT + ordered $PnN against TWO samples -> ambiguous, never guessed silently
    const tied = matchFcsToReferences(
      [{ key: 'c0', fileName: 'other.fcs', eventCount: 500, channels: ['FSC-A', 'SSC-A', 'LIVE/DEAD Aqua-A'] }],
      waiting,
    );
    expect(tied.outcomes[0].sampleId).toBeUndefined();
    expect(tied.ambiguous).toHaveLength(1);
    expect(tied.ambiguous[0].sampleIds.sort()).toEqual(['s1', 's2']);
  });
});

describe('Part A2 end-to-end: missing-FCS workflow, probable confirmation, ambiguous queue, and no-data preservation', () => {
  it('imports .wsp without FCS keeping gates, matches later dropped FCS by probable/ambiguous rules, and never fabricates table counts', async () => {
    const xml = makeWsp([
      { id: 1, uri: 'file:/exp/SampleA.fcs', tot: 250, gateCount: 250 },
      { id: 2, uri: 'file:/exp/SampleB.fcs', tot: 400, gateCount: 0 },
    ]);
    await openFiles([new File([xml], 'study.wsp')]);
    const st0 = useStore.getState();
    expect(st0.ws.samples).toHaveLength(2);
    expect(st0.ws.populations).toHaveLength(1);
    expect(st0.ui.missingFiles).toHaveLength(2);
    expect(st0.ui.importSummary?.missingCount).toBe(2);

    // Table matrix must not fabricate counts for missing samples
    const tbl = {
      id: 't1',
      name: 'Stats',
      sampleSet: 'all',
      columns: [{ id: 'c1', population: st0.ws.populations[0].id, stat: 'count' as const }],
    };
    expect(tableMatrix(st0.ws, tbl).rows).toHaveLength(0);

    // Drop a renamed FCS file matching SampleA via Priority 3 ($TOT=250 + ordered $PnN) -> probable
    const renamedFile = new File([makeFcsBytes(250, ['FSC-A', 'SSC-A', 'LIVE/DEAD Aqua-A'], 2000) as BlobPart], 'mystery_tube.fcs');
    await loadFcsFiles([renamedFile]);
    const sA = useStore.getState().ws.samples[0];
    expect(engine.has(sA.id)).toBe(true);
    expect(sA.matchConfidence).toBe('probable');
    expect(sA.dataSource).toBe('fcs');

    // User confirms probable match -> becomes 'manual'
    confirmSampleMatch(sA.id);
    expect(useStore.getState().ws.samples[0].matchConfidence).toBe('manual');
    // SampleB remains unloaded without losing its gate
    expect(engine.has(useStore.getState().ws.samples[1].id)).toBe(false);
    expect(useStore.getState().ws.populations).toHaveLength(1);
  });

  it('queues ambiguous matches in ui.pendingMatches and lets user assign them cleanly', async () => {
    const xml = makeWsp([
      { id: 1, uri: 'file:/exp/p1/Well.fcs', tot: 300 },
      { id: 2, uri: 'file:/exp/p2/Well.fcs', tot: 300 },
    ]);
    await openFiles([
      new File([xml], 'dup.wsp'),
      new File([makeFcsBytes(300, ['FSC-A', 'SSC-A', 'LIVE/DEAD Aqua-A'], 5000) as BlobPart], 'Well.fcs'),
      new File([makeFcsBytes(300, ['FSC-A', 'SSC-A', 'LIVE/DEAD Aqua-A'], 0) as BlobPart], 'Well.fcs'),
    ]);
    const st = useStore.getState();
    expect(st.ws.samples.every((s) => !engine.has(s.id))).toBe(true);
    expect(st.ui.pendingMatches).toHaveLength(2);

    const pm0 = st.ui.pendingMatches![0];
    await resolvePendingMatch(pm0.id, { kind: 'assign', sampleId: st.ws.samples[0].id });
    expect(engine.has(useStore.getState().ws.samples[0].id)).toBe(true);
    expect(useStore.getState().ws.samples[0].matchConfidence).toBe('manual');
    expect(useStore.getState().ui.pendingMatches).toHaveLength(1);
  });
});

describe('Part A3: extended count check (exact-gate |diff|>0 flagging and cause notes)', () => {
  it('flags |diff| > 0 for exact gates (root, rect, range) and explains grid evaluation for polygons', () => {
    const ws = emptyWorkspace();
    ws.samples = [
      sampleRef({ id: 's1', fileName: 'A.fcs', eventCount: 1000 }),
      sampleRef({ id: 's2', fileName: 'B.fcs', eventCount: 1000 }),
    ];
    ws.populations = [
      { id: 'p_rect', name: 'RectPop', parentId: null, gate: { type: 'rect', x: 'FSC-A', y: 'SSC-A', xmin: 0, xmax: 100, ymin: 0, ymax: 100 }, color: '#1f77b4' },
      { id: 'p_poly', name: 'PolyPop', parentId: null, gate: { type: 'polygon', x: 'FSC-A', y: 'SSC-A', points: [[0, 0], [100, 0], [100, 100]] }, color: '#ff7f0e' },
    ];
    const stored = {
      s1: { root: 1000, p_rect: 500, p_poly: 400 },
      s2: { root: 1000, p_rect: 500, p_poly: 400 },
    };
    const computedMap: Record<string, Record<string, number>> = {
      // s1 loaded: exact gate off by 1 -> MUST be flagged; polygon off by 1 (0.25%) -> NOT flagged, with grid cause note
      s1: { root: 1000, p_rect: 501, p_poly: 401 },
      // s2 unloaded -> null
    };
    const res = evaluateCountCheck(ws, stored, (sid, pid) => computedMap[sid]?.[pid] ?? null);
    expect(res.compared).toBe(3);
    expect(res.unloaded).toBe(3);
    expect(res.exactMismatches).toBe(1);
    expect(res.flaggedCount).toBe(1);

    const rectRow = res.rows.find((r) => r.sampleId === 's1' && r.popId === 'p_rect')!;
    expect(rectRow.isExactGate).toBe(true);
    expect(rectRow.diff).toBe(1);
    expect(rectRow.flagged).toBe(true);
    expect(rectRow.note).toMatch(/Exact-gate mismatch/i);

    const polyRow = res.rows.find((r) => r.sampleId === 's1' && r.popId === 'p_poly')!;
    expect(polyRow.isExactGate).toBe(false);
    expect(polyRow.diff).toBe(1);
    expect(polyRow.flagged).toBe(false);
    expect(polyRow.note).toMatch(/256\/1024 display-grid/i);

    const missingRow = res.rows.find((r) => r.sampleId === 's2' && r.popId === 'p_rect')!;
    expect(missingRow.computed).toBeNull();
    expect(missingRow.diff).toBeNull();
    expect(missingRow.note).toMatch(/no data/i);
  });
});

describe('Part C: content sniffing, misleading extensions, Kaluza honest handling, and ZIP safety', () => {
  it('identifies file formats by content even when extensions are wrong', () => {
    const fcs = makeFcsBytes(20);
    expect(sniffFileBytes('misnamed.dat', fcs)).toMatchObject({ kind: 'fcs', extensionMismatch: true });

    const wspText = makeWsp([{ id: 1, uri: 'a.fcs', tot: 20 }]);
    expect(sniffFileBytes('workspace.txt', strToU8(wspText))).toMatchObject({ kind: 'flowjo-wsp', extensionMismatch: true });

    const gml = `<?xml version="1.0"?><gating:Gating-ML xmlns:gating="http://www.isac-net.org/std/Gating-ML/v2.0/gating"></gating:Gating-ML>`;
    expect(sniffFileBytes('gates.txt', strToU8(gml))).toMatchObject({ kind: 'gatingml', extensionMismatch: true });

    const wsJson = serializeWorkspace(emptyWorkspace());
    expect(sniffFileBytes('backup.txt', strToU8(wsJson))).toMatchObject({ kind: 'flowstate-json', extensionMismatch: true });

    const mtx = 'FITC-A\tPE-A\nFITC-A\t1\t0.15\nPE-A\t0.02\t1\n';
    expect(sniffFileBytes('spill.dat', strToU8(mtx))).toMatchObject({ kind: 'matrix', extensionMismatch: true });

    const csv = 'FSC-A,SSC-A\n100,200\n150,250\n200,300\n250,350\n';
    expect(sniffFileBytes('events.dat', strToU8(csv))).toMatchObject({ kind: 'event-table', extensionMismatch: true });
  });

  it('opens renamed .wsp (.txt) and renamed .fcs (.dat) via content sniffing end-to-end', async () => {
    const xml = makeWsp([{ id: 1, uri: 'file:/x/sample.fcs', tot: 50 }]);
    const fcs = makeFcsBytes(50, ['FSC-A', 'SSC-A', 'LIVE/DEAD Aqua-A'], 100);
    await openFiles([
      new File([xml], 'workspace_renamed.txt'),
      new File([fcs as BlobPart], 'sample.dat'),
    ]);
    const st = useStore.getState();
    expect(st.ws.samples).toHaveLength(1);
    expect(engine.has(st.ws.samples[0].id)).toBe(true);
    expect(st.ws.samples[0].matchConfidence).toBe('probable');
  });

  it('recognizes Kaluza extensions honestly without crashing or misrouting to FCS', async () => {
    const fakeBytes = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0, 0, 0, 0]);
    expect(sniffFileBytes('exp.analysis', fakeBytes).kind).toBe('kaluza-analysis');
    expect(sniffFileBytes('tpl.protocol', strToU8('<Protocol/>')).kind).toBe('kaluza-protocol');
    expect(sniffFileBytes('merged.composite', fakeBytes).kind).toBe('kaluza-composite');
    expect(sniffFileBytes('spill.compensation', strToU8('<Comp/>')).kind).toBe('kaluza-compensation');

    // Unverified formats (.protocol, .composite, .compensation) report honestly without guessing
    await openFiles([new File([strToU8('<Protocol/>')], 'tpl.protocol')]);
    expect(useStore.getState().ws.samples).toHaveLength(0);
    const msgs = useStore.getState().ui.toasts.map((t) => t.text).join('\n');
    expect(msgs).toMatch(/Kaluza/i);
    expect(msgs).toMatch(/real Kaluza sample files/i);

    // Truncated/corrupt .analysis is rejected cleanly with a clear Kaluza archive error
    await openFiles([new File([fakeBytes], 'exp.analysis')]);
    expect(useStore.getState().ws.samples).toHaveLength(0);
    const msgs2 = useStore.getState().ui.toasts.map((t) => t.text).join('\n');
    expect(msgs2).toMatch(/not a readable Kaluza \.analysis/i);
  });

  it('enforces ZIP-bomb decompression ratio and corruption checks before inflating', () => {
    const goodZip = zipSync({ 'hello.txt': strToU8('hello world') });
    expect(checkZipSafety(goodZip).ok).toBe(true);
    expect(checkZipSafety(new Uint8Array([0x50, 0x4b, 0x03, 0x04])).ok).toBe(false);

    // Patch a valid ZIP's central directory entry to claim 500 MB uncompressed from 11 bytes compressed (>100:1)
    const bomb = new Uint8Array(goodZip);
    const dv = new DataView(bomb.buffer, bomb.byteOffset, bomb.byteLength);
    // Find Central Directory Header 0x02014b50
    let cd = -1;
    for (let i = 0; i <= bomb.length - 46; i++) {
      if (dv.getUint32(i, true) === 0x02014b50) {
        cd = i;
        break;
      }
    }
    expect(cd).toBeGreaterThanOrEqual(0);
    dv.setUint32(cd + 20, 1000, true); // compressed = 1 KB
    dv.setUint32(cd + 24, 500 * 1024 * 1024, true); // uncompressed = 500 MB (500,000:1 ratio)
    const check = checkZipSafety(bomb);
    expect(check.ok).toBe(false);
    expect(check.reason).toMatch(/zip bomb/i);
  });
});
