# Kaluza File Formats — Empirical Discovery Notes (Part B0)

> **Honesty Rule**: Everything in **Verified** sections below was directly observed in real Kaluza sample files and reproduced by `scripts/inspect-kaluza.ts`. Anything not observed in a real sample is explicitly marked **Unverified** and must not be guessed in parser code.

---

## 1. Sample Inventory

| File | Size | Format | Kaluza Manifest Ver | XML Ver | Cytometer | Embedded Datasets |
|---|---:|---|---|---|---|---|
| `samples/kaluza/CONTROL NILESH 15.5..2026.analysis` | 8,460,103 B | ZIP (method=0 store) | `1` (`000138.app`) | `201` (`000137.xml`) | DxFLEX | 4 (`000133.fcs`–`000136.fcs`) |

Not yet supplied (all **Unverified**):
- `.protocol`
- `.composite`
- `.compensation`
- Single-tube (non-composite) `.analysis`
- Ground-truth gate count table for the exact `CONTROL NILESH 15.5..2026.analysis` tubes (a Kaluza PDF export from the same `New Composite 2` template was also inspected and confirmed: 1-based `Data Set N` numbering, `LinearScale` scatter limits like `0..2000k`, `LogicleScale` negative ticks like `-2000`/`-10000`/`-20000`, 128-vertex `<P>` gates as smooth ellipses in Logicle space, inclusive linear gate bounds where adjacent `%Gated` sums can reach `100.02%`, and `TC`/`TH` sheet structure).

---

## 2. Verified Structure of `.analysis` (XML Version `201`)

### 2.1 Container & Manifest (`*.app`)

A `.analysis` file is a standard ZIP archive (`PK\x03\x04`, compression method `0` / store in the observed file) containing:
- Zero or more embedded standard FCS 3.0 files (`000133.fcs`, `000134.fcs`, `000135.fcs`, `000136.fcs`)
- One UTF-8 (with BOM `EF BB BF`) XML analysis document (`000137.xml`)
- One UTF-8 (with BOM) XML manifest (`000138.app`):

```xml
<Kaluza>
  <Version>1</Version>
  <Entries>
    <Entry>
      <Name>000133.fcs</Name>
      <Length>1150176</Length>
      <Checksum>609867d1</Checksum>
    </Entry>
    ...
  </Entries>
</Kaluza>
```

- **Verified**: `<Length>` is exact uncompressed byte length and `<Checksum>` is lowercase hex IEEE CRC-32 (`0xEDB88320`) matching every ZIP entry (`5/5` exact matches).

### 2.2 Worklist & Composite Hierarchy (`000137.xml`)

Root element: `<Analysis U="N" Version="201">`.

```text
Analysis
└─ Worklist
   └─ Entries
      └─ Entry (composite root; Protocol@N="New Composite 2")
         ├─ DataSet (empty placeholder on composite root)
         ├─ Protocol (shared Gates, GateConstraints, GateHistory, Sheets)
         └─ Children
            └─ Entries
               └─ Entry [0..3] (one per tube / sample)
                  ├─ DataSet (@N = sample display name)
                  │  ├─ Segments / Segment (@I="0", @N="000133.fcs")
                  │  ├─ Columns / Column (@N, @U, @ColumnType, Detector, Range, ...)
                  │  ├─ Metadata / Entry (Key/Value copies of FCS keywords)
                  │  └─ SourceCompensation (Autofluorescence, Spillover)
                  └─ Protocol (per-sample Detectors, Measurements+Scales, Compensation)
```

Observed child datasets (all 4 parsed cleanly by FlowState's `parseFcs()`):

| Child Index (`D`) | `DataSet@N` | ZIP Segment | FCS `$FIL` | `$TOT` | `$PAR` |
|---:|---|---|---|---:|---:|
| `0` | `CONTROL NILESH pha` | `000133.fcs` | `CONTROL NILESH pha.fcs` | 17,845 | 16 |
| `1` | `CONTROL NILESH unstain` | `000134.fcs` | `CONTROL NILESH unstain.fcs` | 27,728 | 16 |
| `2` | `CONTROL NILESH unstim` | `000135.fcs` | `CONTROL NILESH unstim.fcs` | 14,366 | 16 |
| `3` | `CONTROL NILESH cd3 cd28` | `000136.fcs` | `CONTROL NILESH cd3 cd28.fcs` | 66,682 | 16 |

### 2.3 Compensation (`Protocol/Compensation`)

Each child `<Entry>` carries its own independent `<Protocol><Compensation>`:

```xml
<Compensation>
  <Frozen>False</Frozen>
  <CompensatedDetectors size="5">
    <D>FL1</D><D>FL2</D><D>FL6</D><D>FL8</D><D>FL9</D>
  </CompensatedDetectors>
  <AF>
    <DA>0</DA>
    <AV D="FL1" V="0.00010683422725404664" />
    ...
  </AF>
  <S>
    <SV S="FL2" C="FL1" V="0.1963614" />
    <SV S="FL1" C="FL2" V="0.014285590000000004" />
    ...
  </S>
</Compensation>
```

**Mathematically verified spillover orientation** (cross-checked to 10 significant digits against both `$SPILLOVER` and `COMPA` inside `000134.fcs`):
- `C` = **Contributing / emitting fluorochrome** (row index in FCS `$SPILLOVER` and FlowState `Spillover.matrix`)
- `S` = **Receiving / signal detector** (column index in FCS `$SPILLOVER` and FlowState `Spillover.matrix`)
- `V` = **Spillover fraction** (not percent; e.g. `0.1963614` = 19.63614% of FITC `FL1` seen in PE `FL2`). Diagonal entries (`1.0`) and exact zeros are omitted from `<S>`.
- Therefore, in FlowState's `c = r · M⁻¹` convention (`M[source][detector]`):
  ```
  M[index(C)][index(S)] = parseFloat(V),   M[i][i] = 1
  ```
- Compensation is specified at the **Detector** level (`FL1`, `FL2`, `FL6`, `FL8`, `FL9`), whereas measurements are per signal type (`FL1-A`, `FL1-H`). Applying the detector spillover matrix separately to `-A` channels and `-H` channels maps cleanly onto FlowState's channel-based compensation matrix (a block-diagonal 10×10 matrix over `FL*-A` and `FL*-H`, or per-signal submatrix).
- **Per-sample independence verified**: All 4 children have distinct, manually tuned `<S>` values in this file (not copied from the FCS `$SPILLOVER` alone).
- **Autofluorescence (`<AF>`)**:
  - **Verified units** (to 7 significant digits on all 5 detectors):
    `AV[d] * $PnR == COMPAFA[d] * COMPGAINA[d]`
    (e.g. `FL1`: `0.000106834227254 * 16777215 = 1792.381 == 4.480952 * 400`).
  - **Unverified**: Whether Kaluza subtracts `AF` during live compensation (`(r - AF) · M⁻¹`) or stores it passively / behind a flag. On `CONTROL NILESH unstain`, gate `unstain` (`FL9-A:C`, `[-10438.18, 603.63]`) yields `7,838` events (`97.0%`) without AF subtraction vs `7,991` (`99.0%`) with AF subtraction. Without ground-truth counts from Kaluza, FlowState should apply standard `r · M⁻¹` by default and record an informational warning noting that `<AF>` values were detected in the file.

### 2.4 Gates (`Protocol/Gates`)

88 gates observed in the top composite `<Protocol><Gates>`, using 3 element tags:

| Tag | Count | Meaning | Geometry (`<P><P O="x,y" />`) |
|---|---:|---|---|
| `<P>` | 16 | Polygon (incl. 5 ellipses serialized as 128-vertex polygons) | `N` ordered vertices `(x, y)` |
| `<R>` | 33 | 2D Rectangle | 2 opposite corners `(x1, y1)`, `(x2, y2)` |
| `<L>` | 39 | 1D Linear range (histogram gate) | 2 endpoints `(x1, y_bar)`, `(x2, y_bar)` where `y_bar` is histogram bar display height |

**Verified attributes & children**:
- `@N`: Gate name (unique within a dataset `D`, e.g. `A`, `D`, `unstim`, `unstain`, `BD`).
- `@D`: 0-based child dataset index. **Important**: omitted when `D == 0` (must default to `0`).
- `@G`: Parent gate name (omitted for root gates).
- `@J`: Parent dataset index (defaults to `D`; `0` cross-dataset parents observed across all 88 gates).
- `@C`: Color string `S` + 8-digit ARGB hex (`SFFFF0000` → `#FF0000`).
- `<A><A M="<meas>" S="I|C" />`: Gate axis measurement(s):
  - `M`: Measurement name matching FCS `$PnN` (e.g. `FSC-A`, `FL6-A`, `FL9-A`).
  - `S`: `"I"` = uncompensated intensity; `"C"` = compensated.
- **Coordinate space (verified)**: All vertex coordinates `O="x,y"` are in **linear data units** (uncompensated for `S="I"`, compensated for `S="C"`), **not** transformed display coordinates. Direct evaluation against the 4 embedded FCS files gives biologically exact populations across every sample (e.g., `unstim` undivided T cells = 98.1%, `pha` divided CD8+ = 88.8% / undivided = 10.7%, `cd3 cd28` divided CD8+ = 87.9% / undivided = 11.9%, `unstain` FL9-negative = 97.0%).
- `<GateConstraints><Linked>`: 6 groups of linked gates across datasets/sheets (`<Gate G="name" J="dsIdx" />`), used in Kaluza to keep control/experimental range gates synchronized.

### 2.5 Measurements & Axis Scales (`Protocol/Measurements/Measurement/Scales`)

Each `<Measurement N="..." T="H|A|W|T|U">` carries three `<Scales>` definitions:
- `<LinearScale DR="1024" OFF="0" X="1999900" M="0" />` (`M` = min, `X` = max, `DR` = display resolution)
- `<LogScale D="6" DR="1024" X="1000000" M="100" />` (`D` = decades)
- `<LogicleScale D="7" DR="1024" W="0.2052987..." X="9886548.46..." M="-3033.0056..." />`
  - **Verified**: `M` is the exact lower axis bound (matches plot `<X W="M;Range" />` bit-for-bit across observed compensated fluorescence axes), `X` is upper bound / scale top, `D` is decades (`4` or `7`).
  - **Partially verified**: Kaluza's `W` parameter correlates monotonically with negative range `|M|`, but its exact closed-form relationship to Moore/Parks Logicle `W` differs from `W * D` (display-only; does not affect gate counts because gates are in linear data units). Mapping to FlowState's Moore/Parks `logicle` can solve `W` directly from `(T = max(Range, X), M = D, negativeBound = M_min)` for an accurate visual match.

### 2.6 Plot Sheets (`Protocol/Sheets/PlotSheet`)

Four sheets observed: `T` (14 plots), `COMPENSATION` (81 plots), `TC` (23 plots), `TH` (23 plots).
- Each `<Node I="id">` wraps either `<S ...>` (2D scatter/density) or `<H ...>` (1D histogram).
- `@D`: dataset index (defaults to `0`).
- `@G`, `@J`: parent population gate (omitted for ungated plots).
- `<G><Gate G="name" J="dsIdx" /></G>`: child gates drawn on that plot.
- `<X M="..." S="I|C" F="D" R="0" W="min;max" />` (and `<Y ...>` on `<S>`): plotted channels and linear display window.

---

## 3. Unverified / Not Yet Observed (Must Degrade Gracefully)

1. **Other Kaluza gate types**: Quadrant gates, hinged/bifurcated gates, Boolean/compound gate expressions, auto-gates, and non-polygon ellipses (if any exist in older/newer versions) were **not present** in this file. Unknown child tags under `<Gates>` must be skipped with an explicit import warning, never guessed.
2. **Non-composite (single-sample) `.analysis` files**: In this sample, all 4 datasets live under `Worklist/Entries/Entry/Children/Entries/Entry` while gates live on the composite root `Entry/Protocol/Gates`. Single-sample files may place `<DataSet>`, `<Gates>`, and `<Compensation>` directly on a top-level `<Entry>` — easy to support defensively, but not yet verified against a real single-tube file.
3. **`.protocol`, `.composite`, `.compensation` files**: No real sample files provided yet. Keep existing honest diagnostic behavior until samples are supplied and verified.
4. **Autofluorescence (`<AF>`) subtraction & gate boundary rules**: Whether Kaluza subtracts `<AF>` during compensation or evaluates polygons on a channel grid vs continuous coordinates cannot be verified without a ground-truth Kaluza count export for this file.
5. **Plot sheet absolute X/Y layout**: `@E="0;0;0,0;1.5,1.5"` encodes plot sizing (`1.5×1.5`, `2×1.875`, `2.5×2.5`), not freeform canvas coordinates; FlowState's grid layout will arrange imported plots cleanly.
6. **External/unembedded datasets**: In this file all 4 FCS files are embedded inside the ZIP. If a `.analysis` references a segment not present in the ZIP, it should integrate with FlowState's existing missing-FCS workflow (`sampleMatch.ts`).

---

## 4. Proposed Part B1 Implementation Plan (`.analysis` Importer)

1. **Pure module `src/core/kaluza.ts`** (side-effect-free, zero new dependencies, reuses `src/core/xml.ts`, `src/core/fcs.ts`, `src/core/compensation.ts`, `src/core/fileSniff.ts`):
   - Validate ZIP container (reusing existing ZIP-bomb guards in `src/io/files.ts`), verify `*.app` manifest lengths & CRC-32 (warn on mismatch, don't crash if absent).
   - Parse `<Analysis>` XML: extract worklist datasets (both composite children and direct top-level entries), parse embedded `.fcs` entries via `parseFcs()`, and fall back to missing-FCS placeholder samples if any referenced segment is absent from the ZIP.
   - Convert per-sample `<Protocol><Compensation>` (`<SV S C V>`) into FlowState `Spillover` matrices (expanding detector-level spillover to matching `-A` / `-H` channels); warn if `<AF>` autofluorescence values are present.
   - Convert `<P>` (polygon, including 128-vertex ellipses), `<R>` (rectangle), and `<L>` (1D range) gates with proper `D` default (`0`), parent hierarchy `(G, J)`, colors, and linear coordinates; record explicit warnings for any unrecognized gate tag.
   - Map `<LogicleScale>` / `<LinearScale>` / `<LogScale>` and `<PlotSheet>` `<S>`/`<H>` definitions (optional/summary plots, skipping the massive 81-plot `COMPENSATION` diagnostic sheet by default or grouping sheets cleanly).
   - Return a structured `KaluzaImportResult` with samples, gates, per-sample matrices, plots/sheets, warnings, and summary counts (feeding into the existing `ImportSummaryCard` with `source: 'kaluza'`).
2. **Router integration in `src/io/files.ts` & `src/core/fileSniff.ts`**:
   - Content-sniff Kaluza ZIP archives (`*.app` with `<Kaluza>` + `<Analysis>` XML) even if renamed to `.zip`, while keeping `.protocol`, `.composite`, `.compensation` honestly reported as awaiting verified samples.
   - Wire `.analysis` drop/open directly into `openFiles()` so dropping a `.analysis` file loads all embedded samples, per-sample compensation matrices, gates, and plots in one step.
3. **Unit tests `tests/kaluza.test.ts`**:
   - Synthetic ZIP fixtures (committed-safe, no patient data) covering: CRC-32 manifest verification, composite multi-sample `.analysis` with embedded FCS, per-sample `<SV S C V>` orientation proof, `<P>`/`<R>`/`<L>` gates with omitted `D="0"` and parent hierarchy, unknown gate tag graceful degradation, and missing embedded FCS fallback.
   - Optional local verification test (skipped when `samples/kaluza/` is absent) validating the real 4-tube `.analysis` file.
