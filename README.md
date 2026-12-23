# Flowsify

**Minimalist, plot-first flow cytometry analysis right in your browser.**
A calm, spacious workspace featuring an interactive 3D flow cytometer home screen, five color themes, and full local-first analysis — gating, compensation, spectral unmixing, EV size (Mie) and MESF calibration, statistics, plates, and publication-ready figures. No installation and no uploads: your FCS files never leave your computer.

[![License: AGPL-3.0](https://img.shields.io/badge/license-AGPL--3.0-blue)](LICENSE)
![Runs in the browser](https://img.shields.io/badge/runs%20in-the%20browser-2b5b9e)
![Works offline](https://img.shields.io/badge/works-offline-2b5b9e)

> Built on [FlowState](https://github.com/RueMGross/flowstate) (`AGPL-3.0-only`).
> Redesigned by [Situl Mahanta](https://github.com/situl-mahanta) · [situlmahanta@gmail.com](mailto:situlmahanta@gmail.com).
> For research use only, not for diagnostic procedures or clinical decisions.

<p align="center">
  <img src="docs/images/flowsify-analysis.png" alt="Flowsify minimalist analysis workspace with floating gating toolbar, slim Samples and Gates rail, and live statistics table" width="900">
</p>

## Highlights

### Interactive 3D Home Screen
One uncluttered screen centered on a 3D flow cytometer you can drag or scroll to rotate. Hover any module to reveal its role and click straight into your workflow:
- **Sample tube (FACS tube)** — start a new analysis and upload FCS/LMD files with live progress
- **Analysis screen** — reopen or delete earlier analyses saved privately in your browser
- **Laser & optics** — open a concise *How it works* overview

<p align="center">
  <img src="docs/images/flowsify-home-ivory.png" alt="Flowsify 3D flow cytometer home screen in the Ivory theme" width="48%">
  &nbsp;
  <img src="docs/images/flowsify-home-midnight.png" alt="Flowsify 3D flow cytometer home screen in the Midnight theme" width="48%">
</p>

### Five Color Themes
Switch instantly between **Ivory** (default), **Sage**, **Lavender Mist**, **Ocean**, and **Midnight**. Your choice persists across every view and session while keeping plot colormaps crisp and readable.

<p align="center">
  <img src="docs/images/flowsify-theme-sage.png" alt="Flowsify analysis workspace in the Sage theme" width="48%">
  &nbsp;
  <img src="docs/images/flowsify-analysis-midnight.png" alt="Flowsify analysis workspace in the Midnight theme" width="48%">
</p>

### Minimalist, Plot-First Analysis Workspace
- **Maximum canvas room:** slim collapsible left rail for **Samples & Gates**, minimal top bar (file name, live autosave status, undo, redo, **Views** menu, **Export**, theme switcher), and full toolbar tucked away unless toggled on.
- **Contextual Settings panel:** click any plot or gate to open its settings on the right; click anywhere else on the sheet to close it automatically. Advanced controls stay collapsed until needed.
- **Left-click & drag plot creation:** drag anywhere on the empty worksheet to draw a box and choose the plot type (*Pseudocolor, Dot plot, Density, Contour, Zebra, Histogram,* or *Proliferation*).
- **Exact size matching:** plots snap to match any existing plot's width or height while dragging or resizing (hold `Alt` to bypass), with one-click **Match size** options in the creation popup, right-click menu, and Inspector.
- **Floating gating toolbar:** fast access to Select, Rectangle, Polygon, Ellipse, Quadrant, more tools, and one-click **Apply all** to propagate gates across samples.
- **Direct axis controls:** click any X or Y axis label to change its parameter or switch between **Lin**, **Log**, **Biex**, and custom bounds.
- **Live statistics dock:** collapsible table directly beneath the plot updating counts, `% Parent`, and `% Total` in real time. Double-click a gate to open its cells in a new plot; right-click for rename, copy, or delete.
- **Responsive layout:** works smoothly on laptop and tablet screens with touch-friendly controls and drawer panels.

<p align="center">
  <img src="docs/images/flowsify-analysis-inspector.png" alt="Flowsify contextual Gate and Plot settings panel opened when selecting a plot" width="900">
</p>

## Full Analysis Capabilities

All core scientific engines remain intact and verified:

- **Gating:** Polygon, rectangle, ellipse, quadrant, range, split, and Boolean (`AND`, `OR`, `NOT`) gates; semi-automated **Auto gate** with live tightness slider; gate trees per group or per sample; full undo/redo history.
- **Publication figures:** Millimetre-accurate layouts (85, 120, 180 mm journal widths, A4, 16:9 slides), panel letters, repeating plots across samples, 20 colormaps (including viridis, magma), backgating, and export to **PDF, SVG, PNG, and TIFF** (up to 1200 dpi).
- **Statistics & plates:** `% parent`, `% total`, `% ancestor`, counts, events/µL, median, mean, geometric mean, SD, CV, robust CV, percentiles, mode; CSV/Excel export; 96/384-well plate heatmaps and layouts.
- **Compensation & spectral unmixing:** Live spillover fine-tuning, single-stain computation, `.comp`/FlowJo/text matrix import; spectral unmixing (OLS, WLS, non-negative) with autofluorescence and similarity/spreading checks.
- **Nanoscale (EV & MESF):** Mie theory scatter-to-diameter calibration (spheres and core-shell particles) and fluorescence MESF/ERF/ABC bead calibration with saturation warnings and MIFlowCyt-EV style reports.
- **High-dimensional tools:** PCA, downsampling, and sample concatenation.
- **Proliferation:** Dye-dilution modeling with synchronized generation gates.
- **Interoperability:** FCS 2.0–3.2 and Beckman LMD import; FlowJo `.wsp` import with side-by-side count verification; Gating-ML 2.0 import/export; population export to FCS 3.1 or CSV.

## Privacy & Local Storage

FCS files, workspaces, and figures are processed **entirely in your browser** and are never uploaded. Autosaved analyses are stored locally in your browser's **IndexedDB** (`Saved` indicator in the top bar). You can reopen or delete saved analyses from the 3D home screen's Analysis screen module.

An optional AI assistant is off by default and only contacts an external service when you explicitly start an action, previewing exactly what will be sent beforehand.

## Run Locally

```bash
npm ci
npm run dev            # start development server on http://localhost:3000
npm test               # run unit tests (vitest)
npm run lint           # TypeScript typecheck
npm run build          # production build in dist/
npm run build:single   # standalone single-file HTML bundle (needs Python 3)
```

Built with React 18, TypeScript, Vite, Three.js, and Zustand. Additional technical documentation is available in [docs/DETAILS.md](docs/DETAILS.md).

## Contact

- **Email:** [situlmahanta@gmail.com](mailto:situlmahanta@gmail.com)
- **GitHub:** [github.com/situl-mahanta](https://github.com/situl-mahanta)

For upstream FlowState background and scientific validation details, see [docs/DETAILS.md](docs/DETAILS.md) and [CITATION.cff](CITATION.cff).

## License & Attribution

Flowsify is derived from **FlowState**, Copyright (C) 2026 Rüdiger Groß, Institute of Molecular Virology, Ulm University Medical Center.

This project is free software distributed under the GNU Affero General Public License, version 3 only (**`AGPL-3.0-only`**, see [LICENSE](LICENSE)). Any modified version shared or offered over a network must remain under `AGPL-3.0-only` with complete corresponding source code.

Third-party libraries keep their respective compatible licenses; see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md). Screenshots show only the built-in synthetic example dataset.

## Trademarks

Flowsify is an independent open-source project and is not affiliated with, endorsed by, or sponsored by Beckman Coulter, BD / FlowJo, LLC, Cytek Biosciences, Thermo Fisher Scientific, Inivai Technologies, De Novo Software, or any other vendor. Product names are trademarks of their respective owners and are used solely to describe file compatibility, instruments, and reagents.
