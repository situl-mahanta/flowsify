// Web Worker for pure computations (no DOM, no workspace): spectral unmixing of event ranges.
// Built into the page as an inline string (src/workers/pool.ts); messages carry their typed arrays as transferables.
import { prepareUnmix, unmixRange, unmixWasmAvailable, type UnmixDef } from '../core/unmix';
import { compensateChannels } from '../core/compensation';
import { runParametricBootstrap, type BootstrapInput } from '../proliferation/fit';
import type { ProlifBootstrapCI } from '../proliferation/types';

export type WorkerRequest =
  | { id: number; type: 'ping' }
  | { id: number; type: 'unmix'; def: UnmixDef; cols: Float32Array[]; n: number }
  | { id: number; type: 'prolifBootstrap'; input: BootstrapInput }
  | { id: number; type: 'compChannels'; cols: Float32Array[]; spill: number[][]; targetCols: number[] };
export type WorkerReply =
  | { id: number; ok: true; wasm?: boolean; out?: Float32Array[]; bootstrap?: ProlifBootstrapCI; cond?: number; compOut?: { col: number; data: Float32Array }[] }
  | { id: number; ok: false; error: string };

const post = (m: WorkerReply, transfer: Transferable[] = []) => (self as unknown as { postMessage(m: unknown, t: Transferable[]): void }).postMessage(m, transfer);

self.onmessage = (e: MessageEvent<WorkerRequest>) => {
  const m = e.data;
  try {
    if (m.type === 'ping') {
      post({ id: m.id, ok: true, wasm: unmixWasmAvailable() });
      return;
    }
    if (m.type === 'unmix') {
      const pu = prepareUnmix(m.def);
      const out = pu.outNames.map(() => new Float32Array(m.n));
      unmixRange(pu, m.cols, out, 0, m.n);
      post({ id: m.id, ok: true, out }, out.map((o) => o.buffer));
      return;
    }
    if (m.type === 'prolifBootstrap') {
      const bootstrap = runParametricBootstrap(m.input);
      post({ id: m.id, ok: true, bootstrap });
      return;
    }
    if (m.type === 'compChannels') {
      const idx = m.cols.map((_, i) => i);
      const { cond, channels } = compensateChannels(m.cols, idx, m.spill, m.targetCols);
      const compOut: { col: number; data: Float32Array }[] = [];
      const transfer: Transferable[] = [];
      for (const [col, data] of channels.entries()) {
        compOut.push({ col, data });
        transfer.push(data.buffer);
      }
      post({ id: m.id, ok: true, cond, compOut }, transfer);
      return;
    }
    post({ id: (m as { id: number }).id, ok: false, error: 'unknown request' });
  } catch (err) {
    post({ id: m.id, ok: false, error: err instanceof Error ? err.message : String(err) });
  }
};

