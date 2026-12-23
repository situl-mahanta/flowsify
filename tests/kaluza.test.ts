// SPDX-License-Identifier: AGPL-3.0-only
// Unit & integration tests for Kaluza .analysis import (Part B1).
import fs from 'node:fs';
import { beforeEach, describe, expect, it } from 'vitest';
import { strToU8, zipSync } from 'fflate';
import { engine } from '../src/core/engine';
import { writeFcs } from '../src/core/fcs';
import { sniffFileBytes } from '../src/core/fileSniff';
import {
  crc32Hex,
  importKaluzaAnalysis,
  isKaluzaAnalysisZip,
  kaluzaLogicleToScale,
  parseKaluzaColor,
} from '../src/core/kaluza';
import { emptyWorkspace } from '../src/core/model';
import { Logicle } from '../src/core/transforms';
import { openFiles } from '../src/io/files';
import { useStore } from '../src/state/store';

function makeSynthFcs(opts: {
  fil: string;
  nEvents: number;
  seedOffset: number;
}): Uint8Array {
  const names = ['FSC-A', 'SSC-A', 'FL1-H', 'FL1-A', 'FL2-H', 'FL2-A', 'FL9-A'];
  const labels = ['FSC-A', 'SSC-A', 'CD69 FITC-H', 'CD69 FITC-A', 'CD4 PE-H', 'CD4 PE-A', 'CELLTRACE PB450-A'];
  const channels = names.map((name, i) => ({ name, label: labels[i], range: 16777215 }));
  const data = names.map(() => new Float32Array(opts.nEvents));
  for (let i = 0; i < opts.nEvents; i++) {
    // Half events inside lymph gate (FSC 20k..80k, SSC 20k..80k), half outside
    const inside = i < opts.nEvents / 2;
    data[0][i] = inside ? 50000 + (i % 10) * 100 : 180000 + i * 10;
    data[1][i] = inside ? 50000 + (i % 7) * 100 : 190000 + i * 10;
    // FL1 = 10000, FL2 = 2000 + 0.25 * FL1 (so after 25% FL1->FL2 comp, FL2 ≈ 2000)
    const fl1 = 10000 + opts.seedOffset;
    const fl2 = 2000 + 0.25 * fl1;
    data[2][i] = fl1;
    data[3][i] = fl1;
    data[4][i] = fl2;
    data[5][i] = fl2;
    data[6][i] = inside ? 100000 + i * 50 : 500;
  }
  return writeFcs({
    channels,
    data,
    keywords: { $FIL: opts.fil, $CYT: 'DxFLEX', $DATE: '19-May-2026' },
  });
}

function makeSyntheticKaluzaZip(opts: {
  corruptCrc?: boolean;
  omitSecondFcs?: boolean;
  includeUnsupportedGate?: boolean;
  includeAf?: boolean;
} = {}): Uint8Array {
  const fcs0 = makeSynthFcs({ fil: 'tube_pha.fcs', nEvents: 40, seedOffset: 0 });
  const fcs1 = makeSynthFcs({ fil: 'tube_unstim.fcs', nEvents: 20, seedOffset: 500 });

  const afXml = opts.includeAf ? `<AV D="FL1" V="0.0001" />` : '';
  const badGateXml = opts.includeUnsupportedGate
    ? `<Q N="UnsupportedQuad" D="0" C="SFF00FF00"><A><A M="FL1-A" S="C" /><A M="FL2-A" S="C" /></A></Q>`
    : '';

  const xmlText = `<?xml version="1.0" encoding="utf-8"?>
<Analysis U="N" Version="201">
  <Worklist F="0" S="N">
    <Entries>
      <Entry F="1" L="0" U="NNO">
        <DataSet K="=DATASETNAME()" N="" L="False" U=""><Columns /><Metadata /><Segments /></DataSet>
        <Children F="0" S="N">
          <Entries>
            <Entry F="1" L="0" U="NNP">
              <DataSet N="Tube PHA">
                <Segments><Segment I="0" N="000101.fcs" /></Segments>
                <Columns>
                  <Column N="FSC-A"><Description>FSC-A</Description><Range>16777215</Range></Column>
                  <Column N="SSC-A"><Description>SSC-A</Description><Range>16777215</Range></Column>
                  <Column N="FL1-H"><Description>CD69 FITC-H</Description><Range>16777215</Range></Column>
                  <Column N="FL1-A"><Description>CD69 FITC-A</Description><Range>16777215</Range></Column>
                  <Column N="FL2-H"><Description>CD4 PE-H</Description><Range>16777215</Range></Column>
                  <Column N="FL2-A"><Description>CD4 PE-A</Description><Range>16777215</Range></Column>
                  <Column N="FL9-A"><Description>CELLTRACE PB450-A</Description><Range>16777215</Range></Column>
                </Columns>
                <Metadata><Entry><Key>$TOT</Key><Value>40</Value></Entry><Entry><Key>$FIL</Key><Value>tube_pha.fcs</Value></Entry></Metadata>
              </DataSet>
              <Protocol N="">
                <Detectors>
                  <Detector N="FS" ST="S" /><Detector N="SS" ST="S" />
                  <Detector N="FL1" ST="F" /><Detector N="FL2" ST="F" /><Detector N="FL9" ST="F" />
                </Detectors>
                <Measurements>
                  <Measurement N="FSC-A" T="A"><Detector>FS</Detector><Range>16777215</Range><Scales><LinearScale DR="1024" OFF="0" X="250000" M="0" /></Scales></Measurement>
                  <Measurement N="SSC-A" T="A"><Detector>SS</Detector><Range>16777215</Range><Scales><LinearScale DR="1024" OFF="0" X="250000" M="0" /></Scales></Measurement>
                  <Measurement N="FL1-H" T="H"><Detector>FL1</Detector><Range>16777215</Range></Measurement>
                  <Measurement N="FL1-A" T="A"><Detector>FL1</Detector><Range>16777215</Range><Scales><LogicleScale D="7" DR="1024" W="0.2" X="1000000" M="-3000" /></Scales></Measurement>
                  <Measurement N="FL2-H" T="H"><Detector>FL2</Detector><Range>16777215</Range></Measurement>
                  <Measurement N="FL2-A" T="A"><Detector>FL2</Detector><Range>16777215</Range><Scales><LogicleScale D="7" DR="1024" W="0.22" X="1000000" M="-5000" /></Scales></Measurement>
                  <Measurement N="FL9-A" T="A"><Detector>FL9</Detector><Range>16777215</Range><Scales><LogicleScale D="7" DR="1024" W="0.24" X="1000000" M="-10000" /></Scales></Measurement>
                </Measurements>
                <Compensation>
                  <Frozen>False</Frozen>
                  <CompensatedDetectors size="2"><D>FL1</D><D>FL2</D></CompensatedDetectors>
                  <AF><DA>0</DA>${afXml}</AF>
                  <S>
                    <SV S="FL2" C="FL1" V="0.25" />
                    <SV S="FL1" C="FL2" V="0.02" />
                  </S>
                </Compensation>
              </Protocol>
            </Entry>
            <Entry F="0" L="0" U="NNP">
              <DataSet N="Tube Unstim">
                <Segments><Segment I="0" N="000102.fcs" /></Segments>
                <Columns>
                  <Column N="FSC-A"><Description>FSC-A</Description><Range>16777215</Range></Column>
                  <Column N="SSC-A"><Description>SSC-A</Description><Range>16777215</Range></Column>
                  <Column N="FL1-H"><Description>CD69 FITC-H</Description><Range>16777215</Range></Column>
                  <Column N="FL1-A"><Description>CD69 FITC-A</Description><Range>16777215</Range></Column>
                  <Column N="FL2-H"><Description>CD4 PE-H</Description><Range>16777215</Range></Column>
                  <Column N="FL2-A"><Description>CD4 PE-A</Description><Range>16777215</Range></Column>
                  <Column N="FL9-A"><Description>CELLTRACE PB450-A</Description><Range>16777215</Range></Column>
                </Columns>
                <Metadata><Entry><Key>$TOT</Key><Value>20</Value></Entry><Entry><Key>$FIL</Key><Value>tube_unstim.fcs</Value></Entry></Metadata>
              </DataSet>
              <Protocol N="">
                <Detectors>
                  <Detector N="FS" ST="S" /><Detector N="SS" ST="S" />
                  <Detector N="FL1" ST="F" /><Detector N="FL2" ST="F" /><Detector N="FL9" ST="F" />
                </Detectors>
                <Measurements>
                  <Measurement N="FSC-A" T="A"><Detector>FS</Detector><Range>16777215</Range></Measurement>
                  <Measurement N="SSC-A" T="A"><Detector>SS</Detector><Range>16777215</Range></Measurement>
                  <Measurement N="FL1-H" T="H"><Detector>FL1</Detector><Range>16777215</Range></Measurement>
                  <Measurement N="FL1-A" T="A"><Detector>FL1</Detector><Range>16777215</Range></Measurement>
                  <Measurement N="FL2-H" T="H"><Detector>FL2</Detector><Range>16777215</Range></Measurement>
                  <Measurement N="FL2-A" T="A"><Detector>FL2</Detector><Range>16777215</Range></Measurement>
                  <Measurement N="FL9-A" T="A"><Detector>FL9</Detector><Range>16777215</Range></Measurement>
                </Measurements>
                <Compensation>
                  <Frozen>False</Frozen>
                  <CompensatedDetectors size="2"><D>FL1</D><D>FL2</D></CompensatedDetectors>
                  <AF><DA>0</DA></AF>
                  <S>
                    <SV S="FL2" C="FL1" V="0.18" />
                  </S>
                </Compensation>
              </Protocol>
            </Entry>
          </Entries>
        </Children>
        <Protocol N="Prolif Composite">
          <Gates>
            <P C="SFFFF0000" N="Lymph0"><A><A M="FSC-A" S="I" /><A M="SSC-A" S="I" /></A><P><P O="20000,20000" /><P O="90000,20000" /><P O="90000,90000" /><P O="20000,90000" /></P></P>
            <R C="SFF00FF00" G="Lymph0" J="0" N="FL2CompBox"><A><A M="FL1-A" S="C" /><A M="FL2-A" S="C" /></A><P><P O="8000,1500" /><P O="12000,2500" /></P></R>
            <L C="SFFCC00FF" G="FL2CompBox" J="0" N="BrightCTV"><A><A M="FL9-A" S="C" /></A><P><P O="50000,100" /><P O="500000,100" /></P></L>
            <P C="SFF0000FF" D="1" N="Lymph1"><A><A M="FSC-A" S="I" /><A M="SSC-A" S="I" /></A><P><P O="20000,20000" /><P O="90000,20000" /><P O="90000,90000" /><P O="20000,90000" /></P></P>
            ${badGateXml}
          </Gates>
          <GateConstraints><Linked><Gate G="BrightCTV" J="0" /></Linked></GateConstraints>
          <Sheets>
            <PlotSheet I="1" N="Analysis">
              <Node I="10"><S D="0"><X M="FSC-A" S="I" /><Y M="SSC-A" S="I" /></S></Node>
              <Node I="11"><S D="0" G="Lymph0" J="0"><X M="FL1-A" S="C" /><Y M="FL2-A" S="C" /></S></Node>
              <Node I="12"><H D="0" G="FL2CompBox" J="0"><X M="FL9-A" S="C" /></H></Node>
              <Node I="13"><S D="1"><X M="FSC-A" S="I" /><Y M="SSC-A" S="I" /></S></Node>
            </PlotSheet>
          </Sheets>
        </Protocol>
      </Entry>
    </Entries>
  </Worklist>
</Analysis>`;

  const xmlBytes = strToU8('\uFEFF' + xmlText);
  const manifestEntries = [
    `<Entry><Name>000101.fcs</Name><Length>${fcs0.byteLength}</Length><Checksum>${opts.corruptCrc ? 'deadbeef' : crc32Hex(fcs0)}</Checksum></Entry>`,
    ...(opts.omitSecondFcs
      ? []
      : [`<Entry><Name>000102.fcs</Name><Length>${fcs1.byteLength}</Length><Checksum>${crc32Hex(fcs1)}</Checksum></Entry>`]),
    `<Entry><Name>000103.xml</Name><Length>${xmlBytes.byteLength}</Length><Checksum>${crc32Hex(xmlBytes)}</Checksum></Entry>`,
  ].join('');
  const appBytes = strToU8(`\uFEFF<?xml version="1.0" encoding="utf-8"?><Kaluza><Version>1</Version><Entries>${manifestEntries}</Entries></Kaluza>`);

  const files: Record<string, Uint8Array> = {
    '000101.fcs': fcs0,
    ...(opts.omitSecondFcs ? {} : { '000102.fcs': fcs1 }),
    '000103.xml': xmlBytes,
    '000104.app': appBytes,
  };
  return zipSync(files, { level: 0 });
}

beforeEach(() => {
  for (const id of [...engine.samples.keys()]) engine.removeSample(id);
  useStore.getState().replaceWorkspace(emptyWorkspace());
  useStore.getState().setUI({ toasts: [], importSummary: null, pendingMatches: [], missingFiles: [] });
});

describe('Kaluza .analysis pure helpers', () => {
  it('computes standard IEEE CRC-32 hex and parses Kaluza ARGB colors', () => {
    expect(crc32Hex(strToU8('123456789'))).toBe('cbf43926');
    expect(parseKaluzaColor('SFFFF0000', 0)).toBe('#ff0000');
    expect(parseKaluzaColor('SFF9B15BC', 0)).toBe('#9b15bc');
    expect(parseKaluzaColor(undefined, 1)).toMatch(/^#[0-9a-f]{6}$/i);
  });

  it('maps Kaluza LogicleScale M_min accurately to Moore/Parks Logicle W', () => {
    const sc = kaluzaLogicleToScale(16777215, 7, -9053.5, 16777215);
    expect(sc.type).toBe('logicle');
    if (sc.type === 'logicle') {
      const s0 = new Logicle(sc.T, sc.W, sc.M, sc.A).inverse(0);
      expect(Math.abs(s0 - -9053.5)).toBeLessThan(15);
    }
  });
});

describe('Kaluza .analysis synthetic archive import', () => {
  it('verifies CRC-32 manifest, parses embedded FCS, per-sample spillover orientation, gates, and sheets', () => {
    const zipBytes = makeSyntheticKaluzaZip({ includeAf: true });
    expect(isKaluzaAnalysisZip(zipBytes)).toBe(true);
    expect(sniffFileBytes('renamed.zip', zipBytes.subarray(0, 64), { fullBytes: zipBytes }).kind).toBe('kaluza-analysis');

    const res = importKaluzaAnalysis(zipBytes, 'synth.analysis');
    expect(res.manifestVerified).toBe(true);
    expect(res.embeddedFiles).toHaveLength(2);
    expect(res.workspace.samples).toHaveLength(2);
    expect(res.workspace.samples[0].name).toBe('Tube PHA');
    expect(res.workspace.samples[0].dataSource).toBe('embedded');
    expect(res.workspace.samples[1].name).toBe('Tube Unstim');
    expect(res.hasAutofluorescence).toBe(true);
    expect(res.warnings.some((w) => /autofluorescence/i.test(w))).toBe(true);

    // Per-sample independent spillover matrices with exact C -> S orientation
    expect(res.workspace.compensations).toHaveLength(2);
    const comp0 = res.workspace.compensations.find((c) => c.id === res.workspace.samples[0].compId)!;
    expect(comp0.channels).toEqual(['FL1-A', 'FL2-A', 'FL1-H', 'FL2-H']);
    // <SV S="FL2" C="FL1" V="0.25" /> => M[source=FL1][target=FL2] = 0.25
    expect(comp0.matrix[0][1]).toBeCloseTo(0.25, 6);
    expect(comp0.matrix[1][0]).toBeCloseTo(0.02, 6);
    expect(comp0.matrix[2][3]).toBeCloseTo(0.25, 6);
    expect(comp0.matrix[3][2]).toBeCloseTo(0.02, 6);

    const comp1 = res.workspace.compensations.find((c) => c.id === res.workspace.samples[1].compId)!;
    expect(comp1.matrix[0][1]).toBeCloseTo(0.18, 6);
    expect(comp1.matrix[1][0]).toBeCloseTo(0, 6);

    // 4 gates imported with omitted D="0" resolved and parent chain preserved
    expect(res.workspace.populations).toHaveLength(4);
    const lymph0 = res.workspace.populations.find((p) => p.name === 'Lymph0')!;
    const box = res.workspace.populations.find((p) => p.name === 'FL2CompBox')!;
    const ctv = res.workspace.populations.find((p) => p.name === 'BrightCTV')!;
    const lymph1 = res.workspace.populations.find((p) => p.name === 'Lymph1')!;
    expect(lymph0.parentId).toBeNull();
    expect(lymph0.scope?.samples).toEqual([res.workspace.samples[0].id]);
    expect(box.parentId).toBe(lymph0.id);
    expect(ctv.parentId).toBe(box.id);
    expect(lymph1.scope?.samples).toEqual([res.workspace.samples[1].id]);
    expect(res.workspace.worksheets[0].name).toBe('Analysis');
    expect(res.workspace.worksheets[0].items).toHaveLength(4);
  });

  it('opens a Kaluza .analysis end-to-end via openFiles() and evaluates compensated gates accurately', async () => {
    const zipBytes = makeSyntheticKaluzaZip();
    await openFiles([new File([zipBytes as BlobPart], 'experiment.analysis')]);
    const st = useStore.getState();
    expect(st.ws.samples).toHaveLength(2);
    expect(st.ui.importSummary?.source).toBe('kaluza');
    expect(st.ui.importSummary?.embeddedCount).toBe(2);
    expect(st.ui.importSummary?.missingCount).toBe(0);

    // Verify FlowState engine evaluates compensated FL2 gate (raw FL2=4500, compensated FL2 ≈ 1960 -> inside [1500, 2500])
    const s0 = st.ws.samples[0];
    const lymph0 = st.ws.populations.find((p) => p.name === 'Lymph0')!;
    const box = st.ws.populations.find((p) => p.name === 'FL2CompBox')!;
    const ctv = st.ws.populations.find((p) => p.name === 'BrightCTV')!;
    expect(engine.count(st.ws, s0.id, lymph0.id)).toBe(20);
    expect(engine.count(st.ws, s0.id, box.id)).toBe(20);
    expect(engine.count(st.ws, s0.id, ctv.id)).toBe(20);
  });

  it('degrades gracefully on CRC mismatch, missing embedded FCS, and unsupported gate tags', () => {
    const zipBytes = makeSyntheticKaluzaZip({ corruptCrc: true, omitSecondFcs: true, includeUnsupportedGate: true });
    const res = importKaluzaAnalysis(zipBytes, 'partial.analysis');
    expect(res.manifestVerified).toBe(false);
    expect(res.warnings.some((w) => /CRC-32/i.test(w))).toBe(true);
    expect(res.embeddedFiles).toHaveLength(1);
    expect(res.workspace.samples[1].dataSource).toBe('missing');
    expect(res.unsupportedGates).toBe(1);
    expect(res.warnings.some((w) => /unsupported Kaluza gate/i.test(w))).toBe(true);
  });

  it('also opens a Kaluza .analysis archive when renamed to .zip', async () => {
    const zipBytes = makeSyntheticKaluzaZip();
    await openFiles([new File([zipBytes as BlobPart], 'renamed_kaluza.zip')]);
    expect(useStore.getState().ws.samples).toHaveLength(2);
    expect(useStore.getState().ui.importSummary?.source).toBe('kaluza');
  });
});

const REAL_SAMPLE = 'samples/kaluza/CONTROL NILESH 15.5..2026.analysis';
const hasRealSample = fs.existsSync(REAL_SAMPLE);

describe.skipIf(!hasRealSample)('Kaluza real sample verification (local only)', () => {
  it('imports all 4 embedded DxFLEX samples, 88 gates, independent matrices, and sheets from real .analysis', async () => {
    const bytes = new Uint8Array(fs.readFileSync(REAL_SAMPLE));
    await openFiles([new File([bytes as BlobPart], 'CONTROL NILESH 15.5..2026.analysis')]);
    const st = useStore.getState();

    expect(st.ws.samples).toHaveLength(4);
    expect(st.ws.samples.map((s) => s.eventCount)).toEqual([17845, 27728, 14366, 66682]);
    expect(st.ws.samples.every((s) => engine.has(s.id) && s.dataSource === 'embedded')).toBe(true);
    expect(st.ws.populations).toHaveLength(88);
    expect(st.ws.compensations).toHaveLength(4);
    // 3 analysis sheets (T, TC, TH); 81-plot COMPENSATION matrix sheet skipped cleanly
    expect(st.ws.worksheets.map((w) => w.name)).toEqual(['T', 'TC', 'TH']);

    // Verify biological gate counts via FlowState's real engine
    const unstimSample = st.ws.samples[2];
    const unstimGate = st.ws.populations.find((p) => p.name === 'unstim' && p.scope?.samples?.includes(unstimSample.id))!;
    const fGate = st.ws.populations.find((p) => p.id === unstimGate.parentId)!;
    const unstimCnt = engine.count(st.ws, unstimSample.id, unstimGate.id);
    const fCnt = engine.count(st.ws, unstimSample.id, fGate.id);
    expect(fCnt).toBeGreaterThan(3800);
    expect(unstimCnt / fCnt).toBeGreaterThan(0.95); // unstimulated T cells >95% undivided

    const cd3Sample = st.ws.samples[3];
    const cbGate = st.ws.populations.find((p) => p.name === 'CB' && p.scope?.samples?.includes(cd3Sample.id))!;
    const bzGate = st.ws.populations.find((p) => p.id === cbGate.parentId)!;
    const cbCnt = engine.count(st.ws, cd3Sample.id, cbGate.id);
    const bzCnt = engine.count(st.ws, cd3Sample.id, bzGate.id);
    expect(bzCnt).toBeGreaterThan(7500);
    expect(cbCnt / bzCnt).toBeGreaterThan(0.8); // CD3/CD28 stimulated >80% divided
  });
});
