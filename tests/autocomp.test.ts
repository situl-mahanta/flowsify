import { existsSync, readFileSync, readdirSync } from 'fs';
import { join } from 'path';
import { parseFcs, getSpillover } from '../src/core/fcs';
import { Engine } from '../src/core/engine';
import { emptyWorkspace } from '../src/core/model';
import { computeSpillover, guessControlChannel } from '../src/core/autocomp';

// reference single-stain controls (not part of the repository): skipped when the folder is missing
const DIR = '/home/claude/testdata/comp';
it.skipIf(!existsSync(DIR))('computes spillover close to the acquisition matrix', () => {
  const eng = new Engine();
  const ws = emptyWorkspace();
  const files = readdirSync(DIR).filter((f) => f.endsWith('.fcs'));
  let spill: ReturnType<typeof getSpillover> = null;
  for (const f of files) {
    const b = readFileSync(join(DIR, f));
    const ds = parseFcs(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer);
    const id = f;
    eng.addSample(id, ds);
    spill = spill ?? getSpillover(ds);
    ws.samples.push({ id, name: f.replace('.fcs', ''), fileName: f, fileSize: 0, eventCount: ds.eventCount, channels: ds.channels.map((c) => ({ name: c.name, label: c.label, range: c.range })), compId: null });
  }
  const fl = spill!.channels;
  const controls = ws.samples
    .filter((s) => !/Unstained/.test(s.name))
    .map((s) => ({ sampleId: s.id, channel: guessControlChannel(ws, eng, s.id, fl)! }));
  // every control is assigned to its own detector
  expect(controls.every((c) => !!c.channel)).toBe(true);
  expect(new Set(controls.map((c) => c.channel)).size).toBe(controls.length);
  const un = ws.samples.find((s) => /Unstained/.test(s.name))!.id;
  const res = computeSpillover(ws, eng, controls, { population: 'root', unstainedId: process.env.INTERNAL ? null : un });
  expect(res.warnings).toEqual([]);
  expect(res.channels.length).toBe(6);
  const diffs: string[] = [];
  res.channels.forEach((ch, k) => {
    const i = fl.indexOf(ch);
    expect(i).toBeGreaterThanOrEqual(0);
    res.channels.forEach((c2, j) => {
      const mine = res.matrix[k][j];
      const ref = spill!.matrix[i][fl.indexOf(c2)];
      if (k === j) {
        expect(mine).toBeCloseTo(1, 10);
        return;
      }
      expect(Number.isFinite(mine)).toBe(true);
      // the large spillovers (file >= 5 %) match the acquisition matrix within 3 percentage points
      if (ref >= 0.05) expect(Math.abs(mine - ref)).toBeLessThan(0.03);
      // all others within 12 points; the APC-Cy7 control (tandem, whole sample incl. debris) deviates most
      expect(Math.abs(mine - ref)).toBeLessThan(0.12);
      if (!/Cy7/.test(ch)) expect(Math.abs(mine - ref)).toBeLessThan(0.035);
      if (Math.abs(mine - ref) > 0.02) diffs.push(`${ch} -> ${c2}: ${mine.toFixed(3)} vs ${ref.toFixed(3)}`);
    });
  });
  // the controls' own detectors carry the expected main spillovers (AF700 -> APC-Cy7, APC -> AF700, FITC -> PE)
  const at = (a: string, b: string) => res.matrix[res.channels.indexOf(a)][res.channels.indexOf(b)];
  expect(at('Alexa Fluor 700-A', 'APC-Cy7-A')).toBeGreaterThan(0.2);
  expect(at('Alexa Fluor 647-A', 'Alexa Fluor 700-A')).toBeGreaterThan(0.3);
  expect(at('Alexa Fluor 488-A', 'PE-A')).toBeGreaterThan(0.15);
  if (diffs.length) console.log('largest differences to the acquisition matrix:\n' + diffs.join('\n'));
});

function makeSyntheticDataset(
  n: number,
  gen: (i: number) => { fsc: number; ssc: number; fitc: number; pe: number },
): import('../src/core/fcs').FcsDataset {
  const fsc = new Float32Array(n);
  const ssc = new Float32Array(n);
  const fitc = new Float32Array(n);
  const pe = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const e = gen(i);
    fsc[i] = e.fsc;
    ssc[i] = e.ssc;
    fitc[i] = e.fitc;
    pe[i] = e.pe;
  }
  const channels = [
    { index: 1, name: 'FSC-A', label: 'FSC-A', range: 262144, bits: 32, logDecades: 0, logOffset: 0, gain: 1, displayHint: 'lin' as const },
    { index: 2, name: 'SSC-A', label: 'SSC-A', range: 262144, bits: 32, logDecades: 0, logOffset: 0, gain: 1, displayHint: 'lin' as const },
    { index: 3, name: 'FITC-A', label: 'FITC', range: 262144, bits: 32, logDecades: 0, logOffset: 0, gain: 1, displayHint: 'log' as const },
    { index: 4, name: 'PE-A', label: 'PE', range: 262144, bits: 32, logDecades: 0, logOffset: 0, gain: 1, displayHint: 'log' as const },
  ];
  return {
    version: 'FCS3.1',
    eventCount: n,
    channels,
    data: [fsc, ssc, fitc, pe],
    keywords: {},
    warnings: [],
  };
}

describe('population-gated compensation', () => {
  const addSyntheticControls = () => {
    const eng = new Engine();
    const ws = emptyWorkspace();
    // Deterministic pseudo-random noise
    let seed = 1337;
    const rand = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 0xffffffff;
    };

    // Unstained control: 600 clean cells (FSC 50k..150k) + 400 noisy debris (FSC < 20k)
    const dsUn = makeSyntheticDataset(1000, (i) => {
      if (i < 600) {
        return { fsc: 60000 + rand() * 80000, ssc: 40000 + rand() * 40000, fitc: 100 + rand() * 60, pe: 120 + rand() * 60 };
      }
      return { fsc: 5000 + rand() * 10000, ssc: 5000 + rand() * 10000, fitc: 40000 + rand() * 40000, pe: 40000 + rand() * 40000 };
    });

    // FITC single-stain control: true spillover FITC -> PE = 0.25 on clean cells; debris has huge false PE
    const dsFitc = makeSyntheticDataset(1200, (i) => {
      if (i < 400) {
        // clean negative cells
        return { fsc: 60000 + rand() * 80000, ssc: 40000 + rand() * 40000, fitc: 100 + rand() * 60, pe: 120 + rand() * 60 };
      }
      if (i < 900) {
        // clean positive cells with spread (so regression fits cleanly)
        const sig = 5000 + rand() * 45000;
        return { fsc: 60000 + rand() * 80000, ssc: 40000 + rand() * 40000, fitc: 100 + sig, pe: 120 + 0.25 * sig + (rand() - 0.5) * 40 };
      }
      // debris with distorted 0.90 false spillover
      const sig = 20000 + rand() * 30000;
      return { fsc: 5000 + rand() * 10000, ssc: 5000 + rand() * 10000, fitc: 100 + sig, pe: 120 + 0.9 * sig };
    });

    // PE single-stain control: true spillover PE -> FITC = 0.15 on clean cells; debris has huge false FITC
    const dsPe = makeSyntheticDataset(1200, (i) => {
      if (i < 400) {
        return { fsc: 60000 + rand() * 80000, ssc: 40000 + rand() * 40000, fitc: 100 + rand() * 60, pe: 120 + rand() * 60 };
      }
      if (i < 900) {
        const sig = 5000 + rand() * 45000;
        return { fsc: 60000 + rand() * 80000, ssc: 40000 + rand() * 40000, fitc: 100 + 0.15 * sig + (rand() - 0.5) * 40, pe: 120 + sig };
      }
      const sig = 20000 + rand() * 30000;
      return { fsc: 5000 + rand() * 10000, ssc: 5000 + rand() * 10000, fitc: 100 + 0.85 * sig, pe: 120 + sig };
    });

    for (const [id, name, ds] of [
      ['un', 'Unstained', dsUn],
      ['cFitc', 'Comp_FITC', dsFitc],
      ['cPe', 'Comp_PE', dsPe],
    ] as const) {
      eng.addSample(id, ds);
      ws.samples.push({
        id,
        name,
        fileName: `${name}.fcs`,
        fileSize: 0,
        eventCount: ds.eventCount,
        channels: ds.channels.map((c) => ({ name: c.name, label: c.label, range: c.range })),
        compId: null,
      });
    }

    ws.populations.push(
      {
        id: 'pop_cells',
        name: 'Cells',
        parentId: null,
        color: '#2563eb',
        gate: { type: 'rect', x: 'FSC-A', y: 'SSC-A', xmin: 40000, xmax: 160000, ymin: 20000, ymax: 100000 },
      },
      {
        id: 'pop_debris',
        name: 'Debris',
        parentId: null,
        color: '#dc2626',
        gate: { type: 'rect', x: 'FSC-A', y: 'SSC-A', xmin: 0, xmax: 25000, ymin: 0, ymax: 25000 },
      },
      {
        id: 'pop_clean_bool',
        name: 'Not Debris',
        parentId: null,
        color: '#16a34a',
        gate: { type: 'bool', op: 'not', operands: ['pop_debris'] },
      },
    );

    return { eng, ws };
  };

  it('lists All Events plus all workspace populations including Boolean gates with event counts', async () => {
    const { listCompPopulations } = await import('../src/core/autocomp');
    const { eng, ws } = addSyntheticControls();
    const opts = listCompPopulations(ws, eng, 'cFitc');
    expect(opts.map((o) => o.id)).toEqual(['root', 'pop_cells', 'pop_debris', 'pop_clean_bool']);
    expect(opts[0]).toMatchObject({ id: 'root', label: 'All Events', count: 1200, applicable: true });
    expect(opts[1]).toMatchObject({ id: 'pop_cells', label: 'Cells', count: 900, applicable: true });
    expect(opts[2]).toMatchObject({ id: 'pop_debris', label: 'Debris', count: 300, applicable: true });
    expect(opts[3]).toMatchObject({ id: 'pop_clean_bool', label: 'Not Debris', count: 900, applicable: true });
  });

  it('computes accurate spillover on a selected scatter gate and on a Boolean gate while All Events includes debris', () => {
    const { eng, ws } = addSyntheticControls();
    const controls = [
      { sampleId: 'cFitc', channel: 'FITC-A' },
      { sampleId: 'cPe', channel: 'PE-A' },
    ];

    const gated = computeSpillover(ws, eng, controls, { population: 'pop_cells', unstainedId: 'un', method: 'median' });
    expect(gated.warnings).toEqual([]);
    expect(gated.matrix[0][1]).toBeCloseTo(0.25, 2);
    expect(gated.matrix[1][0]).toBeCloseTo(0.15, 2);

    const boolGated = computeSpillover(ws, eng, controls, { population: 'pop_clean_bool', unstainedId: 'un', method: 'median' });
    expect(boolGated.warnings).toEqual([]);
    expect(boolGated.matrix[0][1]).toBeCloseTo(0.25, 2);
    expect(boolGated.matrix[1][0]).toBeCloseTo(0.15, 2);

    // On All Events, noisy bright debris contaminates the median spillover
    const allEv = computeSpillover(ws, eng, controls, { population: 'root', unstainedId: null, method: 'median' });
    expect(allEv.matrix[0][1]).toBeGreaterThan(0.30);
    expect(allEv.matrix[1][0]).toBeGreaterThan(0.18);
  });

  it('resolves same-path scoped populations across control samples and warns when a scoped gate does not apply', () => {
    const { eng, ws } = addSyntheticControls();
    ws.populations = [
      {
        id: 'cells_fitc',
        name: 'Cells',
        parentId: null,
        color: '#2563eb',
        scope: { samples: ['cFitc', 'un'] },
        gate: { type: 'rect', x: 'FSC-A', y: 'SSC-A', xmin: 40000, xmax: 160000, ymin: 20000, ymax: 100000 },
      },
      {
        id: 'cells_pe',
        name: 'Cells',
        parentId: null,
        color: '#2563eb',
        scope: { samples: ['cPe'] },
        gate: { type: 'rect', x: 'FSC-A', y: 'SSC-A', xmin: 40000, xmax: 160000, ymin: 20000, ymax: 100000 },
      },
      {
        id: 'only_fitc',
        name: 'FITC Only Gate',
        parentId: null,
        color: '#9333ea',
        scope: { samples: ['cFitc'] },
        gate: { type: 'rect', x: 'FSC-A', y: 'SSC-A', xmin: 40000, xmax: 160000, ymin: 20000, ymax: 100000 },
      },
    ];

    const controls = [
      { sampleId: 'cFitc', channel: 'FITC-A' },
      { sampleId: 'cPe', channel: 'PE-A' },
    ];

    // Selecting cells_fitc resolves to cells_pe on cPe via same-path lookup
    const resolved = computeSpillover(ws, eng, controls, { population: 'cells_fitc', unstainedId: 'un', method: 'median' });
    expect(resolved.warnings).toEqual([]);
    expect(resolved.matrix[0][1]).toBeCloseTo(0.25, 2);
    expect(resolved.matrix[1][0]).toBeCloseTo(0.15, 2);

    // Selecting a gate with no matching path on cPe or un produces clear warnings and falls back gracefully
    const scopedWarn = computeSpillover(ws, eng, controls, { population: 'only_fitc', unstainedId: 'un', method: 'median' });
    expect(scopedWarn.warnings.some((w) => w.includes('Unstained control') && w.includes('does not apply'))).toBe(true);
    expect(scopedWarn.warnings.some((w) => w.includes('PE-A') && w.includes('does not apply'))).toBe(true);
    expect(scopedWarn.matrix[0][1]).toBeCloseTo(0.25, 2);
  });
});

