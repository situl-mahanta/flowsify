# Workspace Import, Sample Matching & Count Check

This document describes the local-only workspace interoperability workflow implemented in FlowState (Phase 1: FlowJo `.wsp` audit, Missing-FCS workflow, extended count check, and unified content-sniffing import foundation).

## 1. Content Sniffing & Safety (`src/core/fileSniff.ts`)

Dropped or selected files are routed by **content inspection**, not file extension alone:

- **FCS / LMD**: detected by binary magic header `FCS2.` / `FCS3.` regardless of extension (e.g., an FCS file renamed to `.dat` still opens as FCS).
- **FlowJo `.wsp` / `.xml`**: detected by `<Workspace ...>` XML header even if renamed to `.txt`.
- **FlowJo v11 `.flowjo` & ZIP bundles**: detected by `PK\x03\x04` magic and validated by `checkZipSafety()` before inflation.
  - **Zip-bomb guard**: inspects the ZIP End-of-Central-Directory and Central Directory headers before calling `unzipSync()`, rejecting archives with > 100:1 decompression ratio (above 10 MB) or > 2 GB total uncompressed size, as well as truncated/corrupt ZIP containers.
- **Gating-ML XML**, **FlowState `.json`**, **Compensation matrices** (`.mtx`, CytExpert NRBF `.comp`, square delimited tables), and **Delimited event tables** (`.csv`, `.tsv`, `.txt`) are all sniffed from header bytes.
- **Kaluza files** (`.analysis`, `.protocol`, `.composite`, `.compensation`): recognized cleanly so they are never misrouted to FCS; full parsing awaits real sample files in `/samples/kaluza/` (Part B0 discovery — see Honesty Rule below).

## 2. FlowJo `.wsp` Sample References & Missing-FCS Workflow (`src/core/flowjo.ts`, `src/core/sampleMatch.ts`)

A FlowJo `.wsp` contains no event data. On import:

1. FlowState builds a full sample reference for every sample in `<SampleList>`, capturing:
   - `fileName` and original `sourceUri`
   - `guid` (`$GUID` / `GUID` / `SAMPLE GUID` / attribute `guid`)
   - `$FIL` (`info['File']`), `$TOT` (`eventCount`), ordered `$PnN` parameter names (`channels`)
   - assigned compensation matrix (`compId`), groups, and gate tree (`populations`)
   - `dataSource: 'missing'` until events are linked.
2. Samples that remain unmatched keep all of their gate definitions and show `"no data"` placeholders in statistics tables and count checks. **No event counts are ever fabricated.**
3. Users can drop FCS files at any time (onto the main window or into **Sample matching & import summary**) and FlowState matches them against waiting references by strict 3-tier priority (`matchFcsToReferences`):
   - **Priority 1 (`exact`)**: exact base file name (case-insensitive, ignoring directory path). Multi-sample/multi-file ties are broken by trailing path segments, sample GUID, `$TOT`, `$FIL`/`$DATE`/`$BTIM`, and ordered channels. True ties are **never guessed silently** — they are queued for user confirmation.
   - **Priority 2 (`guid`)**: sample GUID (`$GUID`) or `$FIL` keyword match (rejecting contradicting `$DATE` / `$BTIM`).
   - **Priority 3 (`probable`)**: exact `$TOT` **and** exact ordered `$PnN` channel list (normalizing FlowJo's `/` → `_` replacement). These are flagged with a `probable` badge so the user can verify and confirm them.
   - Weaker evidence (e.g., `$TOT` alone or reordered channels) is never matched silently.
4. Ambiguous dropped files are stored in `ui.pendingMatches` and presented in the **Sample matching & import summary** dialog, where the user can assign each file to a specific sample, load it as a new sample, or dismiss it.
5. Any loaded or embedded sample can be exported as a standalone **FCS 3.1** file via **Export FCS 3.1** (in the Sample Matching dialog or sample context menu).

## 3. Extended FlowJo Count Check (`src/core/sampleMatch.ts`, `src/ui/Dialogs.tsx`)

`evaluateCountCheck()` compares FlowJo's stored gate counts against FlowState's computed counts per sample and population:

- Reports: **Sample**, **Population**, **Gate Type**, **Stored**, **Computed**, signed integer **Diff** (`computed - stored`), **Diff %**, and **Cause / Note**.
- **Exact-gate types** (`root`, `rect`, `range`, `split`, `quadrant`, `bool`) are flagged for any `|diff| > 0`.
- **Grid / approximated gates** (`polygon`, `ellipse`) are flagged above 1 % and explain FlowJo's 256/1024 display-grid evaluation and boundary-event inclusion.
- Unloaded samples display `no data` without fabricating counts.

## 4. Kaluza Status (Part B — Pending Real Samples)

Per the project's **Honesty Rule**, no Kaluza binary format layout is guessed or invented. Once real Kaluza sample files (`.analysis` + ground-truth FCS exports, `.protocol`, `.composite`, `.compensation`) are provided in `/samples/kaluza/`, Part B0 discovery will inspect the real files, produce `docs/KALUZA_FORMATS.md`, and implement verified decoders.
