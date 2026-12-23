// Transient state for the Flowsify sample-tube upload & run overlay.
// Tracks real file-loading progress (files, bytes, events, errors) with zero artificial delays.
import { create } from 'zustand';

export type UploadPhase = 'inserting' | 'running' | 'done' | 'error';

export interface UploadRunState {
  active: boolean;
  skipped: boolean;
  phase: UploadPhase;
  filesTotal: number;
  filesDone: number;
  bytesTotal: number;
  bytesDone: number;
  eventsLoaded: number;
  currentFile: string;
  label: string;
  errors: string[];
  samplesBefore: number;
}

const INITIAL: UploadRunState = {
  active: false,
  skipped: false,
  phase: 'inserting',
  filesTotal: 0,
  filesDone: 0,
  bytesTotal: 0,
  bytesDone: 0,
  eventsLoaded: 0,
  currentFile: '',
  label: '',
  errors: [],
  samplesBefore: 0,
};

let finishTimer: ReturnType<typeof setTimeout> | null = null;

function clearFinishTimer() {
  if (finishTimer !== null) {
    clearTimeout(finishTimer);
    finishTimer = null;
  }
}

export const useUploadRun = create<UploadRunState>(() => ({ ...INITIAL }));

/** Start the upload-run overlay for a real user-initiated file upload. */
export function beginUploadRun(files: File[], samplesBefore = 0) {
  clearFinishTimer();
  const bytesTotal = files.reduce((sum, f) => sum + (f.size || 0), 0);
  useUploadRun.setState({
    active: true,
    skipped: false,
    phase: 'inserting',
    filesTotal: files.length,
    filesDone: 0,
    bytesTotal,
    bytesDone: 0,
    eventsLoaded: 0,
    currentFile: files[0]?.name ?? '',
    label: files.length === 1 ? `Loading ${files[0].name}…` : `Loading ${files.length} files…`,
    errors: [],
    samplesBefore,
  });
}

/** Advance real progress only when an upload run is currently active and not skipped. */
export function updateUploadProgress(patch: Partial<Pick<UploadRunState, 'phase' | 'filesDone' | 'bytesDone' | 'eventsLoaded' | 'currentFile' | 'label'>>) {
  const s = useUploadRun.getState();
  if (!s.active || s.skipped) return;
  useUploadRun.setState(patch);
}

/** Record a real file-loading or parsing error. */
export function recordUploadError(message: string) {
  const s = useUploadRun.getState();
  if (!s.active) return;
  useUploadRun.setState({ errors: [...s.errors, message] });
}

/** Close the overlay immediately (e.g. user clicked Skip, or a confirm dialog needs focus). */
export function skipUploadRun() {
  clearFinishTimer();
  useUploadRun.setState({ active: false, skipped: true });
}

/** Complete the upload run after real loading resolves. Returns true if an error screen is held open. */
export function finishUploadRun(samplesAfter: number, hadDialog = false): boolean {
  const s = useUploadRun.getState();
  if (!s.active || s.skipped) return false;

  // If a modal confirmation (e.g. "Replace workspace?") opened, step out of the way immediately.
  if (hadDialog) {
    skipUploadRun();
    return false;
  }

  const addedSamples = samplesAfter > s.samplesBefore;
  if (s.errors.length > 0 && !addedSamples) {
    // Stop animation immediately and display the clear error message.
    clearFinishTimer();
    useUploadRun.setState({
      phase: 'error',
      label: s.errors.length === 1 ? 'Could not load file' : `Could not load ${s.errors.length} files`,
    });
    return true;
  }

  // Successful load: snap to 100%, show brief completion beat (220ms) then transition to analysis.
  useUploadRun.setState({
    phase: 'done',
    filesDone: s.filesTotal,
    bytesDone: s.bytesTotal,
    label: s.errors.length > 0 ? 'Loaded with warnings' : 'Ready for analysis',
  });
  clearFinishTimer();
  finishTimer = setTimeout(() => {
    finishTimer = null;
    useUploadRun.setState({ active: false });
  }, s.errors.length > 0 ? 600 : 220);
  return false;
}

/** Dismiss an error state cleanly. */
export function dismissUploadRun() {
  clearFinishTimer();
  useUploadRun.setState({ ...INITIAL });
}
