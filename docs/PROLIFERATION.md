# Proliferation (Dye Dilution Model)

> **Research use only** — Verify against raw data / another tool.

This document describes the mathematical model, numerical fitting procedure, goodness-of-fit diagnostics, Roederer (2011) proliferation indices, and practical limitations implemented in FlowState's **Proliferation (dye dilution model)** module (`src/proliferation/`).

---

## 1. Data Preparation and Scale Handling

The model operates on **linear-scale fluorescence intensities** $v_k$ for events in the selected gated population (obtained via FlowState's existing `Engine.raw()` and `Engine.population()` pipeline, which already applies compensation matrices, derived channels, and FCS `$PnE` / `$PnR` / `$PnG` scale conversion):

1. **Positive-value filtering**: Only finite events with $v_k > 0$ are retained; each valid event is transformed to $\log_{10}$ space:
   $$x_k = \log_{10}(v_k).$$
   Excluded non-positive/non-finite event counts are reported explicitly.
2. **Optional background floor ($x_{\text{bg}}$)**: If the user supplies an unstained control sample/gate (taking its $\log_{10}$ median) or a manual $x_{\text{bg}}$ value, events with $x_k < x_{\text{bg}}$ are excluded from the dividing-generation histogram and reported separately.
3. **Fixed-grid histogram**: The retained $x_k$ values are binned on a uniform grid of $B$ bins (default $B = 256$; selectable 64, 128, 256, 512) spanning the $[0.1\%, 99.9\%]$ empirical percentile interval padded by $0.15$ decades on each side. Edges are denoted $e_0, e_1, \dots, e_B$, bin counts $c_b$, and total modelled count $n = \sum_{b=0}^{B-1} c_b$.

---

## 2. Dye-Dilution Gaussian Mixture Model ($\log_{10}$ Space)

Under ideal symmetric dye partitioning during cell division, each division halves cellular dye fluorescence, shifting intensity downward by:
$$d = \log_{10}(2) \approx 0.30103 \text{ decades}.$$

For generations $i = 0, 1, \dots, G-1$ (default $G = 8$, configurable $G \in [3, 12]$):

- **Peak centres**:
  $$\mu_i = \mu_0 - i \cdot d$$
- **Peak widths ($\sigma_i$)**:
  - **Common width** (`"common"`): $\sigma_i = \sigma_0$
  - **Growing width** (`"growing"`): $\sigma_i = \sqrt{\sigma_0^2 + i \cdot s^2}, \quad s \ge 0$ (models cumulative partitioning noise across divisions)
- **Generation areas**: $A_i \ge 0$ represents the expected number of events in generation $i$.

### Exact Bin Integration
Rather than evaluating Gaussian densities at bin centres (which introduces discretization bias when peaks are narrow), expected counts per bin $b$ are computed by exact integration over each bin $[e_b, e_{b+1}]$:
$$m_b = \sum_{i=0}^{G-1} A_i \left[ \Phi\!\left(\frac{e_{b+1} - \mu_i}{\sigma_i}\right) - \Phi\!\left(\frac{e_b - \mu_i}{\sigma_i}\right) \right]$$
where $\Phi(z) = \frac{1}{2}\operatorname{erfc}(-z/\sqrt{2})$ is the standard normal CDF evaluated using W. J. Cody's rational Chebyshev approximation (`erf` / `erfc`, relative error $< 10^{-15}$ across double precision, avoiding catastrophic cancellation in extreme tails).

---

## 3. Fitting Algorithm (Variable Projection + Poisson NLL Polish)

For fixed nonlinear shape parameters $\theta = (\mu_0, \sigma_0 [, s])$, the expected counts $m_b = \sum_i M_{b,i}(\theta) A_i$ are strictly **linear** in the non-negative generation counts $A = (A_0, \dots, A_{G-1})^T$.

### Step A — Initial Guess ($\mu_{\text{init}}, \sigma_{\text{init}}$)
- **With undivided control**: $\mu_{\text{init}} = \operatorname{median}(x_{\text{ctrl}})$ and $\sigma_{\text{init}} = 1.4826 \cdot \operatorname{MAD}(x_{\text{ctrl}})$. If **"Lock generation 0"** is enabled, $\mu_0$ and $\sigma_0$ are held fixed at these values.
- **Without undivided control**: The histogram counts are smoothed with a Gaussian kernel ($\sigma = 2$ bins), and the brightest (right-most) local maximum exceeding $5\%$ of the global smoothed maximum is selected as $\mu_{\text{init}}$, with $\sigma_{\text{init}} = 0.06$ decades.

### Step B — Dynamic Range Constraint
If a background floor $x_{\text{bg}}$ is active, the maximum number of resolvable generations is constrained so that the dimmest peak centre satisfies:
$$\mu_{G-1} \ge x_{\text{bg}} + \sigma_0.$$
If the user requests more generations than supported by the dynamic range, $G$ is capped accordingly and a warning is emitted.

### Step C — Variable Projection Outer Loop
For any candidate $\theta$:
1. Assemble the $B \times G$ design matrix $M_{b,i}(\theta) = \Phi\!\left(\frac{e_{b+1}-\mu_i}{\sigma_i}\right) - \Phi\!\left(\frac{e_b-\mu_i}{\sigma_i}\right)$.
2. Solve the Poisson-weighted non-negative least squares problem using **Lawson-Hanson active-set NNLS** (`src/proliferation/nnls.ts`, with Householder QR for inner unconstrained solves):
   $$\hat{A}(\theta) = \arg\min_{A \ge 0} \sum_{b=0}^{B-1} w_b \left( c_b - \sum_{i=0}^{G-1} M_{b,i}(\theta) A_i \right)^2, \qquad w_b = \frac{1}{\max(c_b, 1)}.$$
3. Minimize the profile objective over $\theta$ via bounded **Nelder-Mead simplex search** across **5 deterministic multi-starts** (perturbing $\mu_{\text{init}}$ and $\sigma_{\text{init}}$) within box bounds:
   - $\mu_0 \in [\mu_{\text{init}} - 0.30,\ \mu_{\text{init}} + 0.30]$
   - $\sigma_0 \in [0.015,\ 0.20]$ decades ($\text{CV} = 10\% \approx 0.043$ decades)
   - $s \in [0,\ 0.10]$ decades (when `"growing"` is selected)

### Step D — Poisson Negative Log-Likelihood Polish
Starting from the variable-projection optimum $(\hat{\theta}, \hat{A})$, all parameters are jointly refined by minimizing the Poisson negative log-likelihood:
$$\operatorname{NLL} = \sum_{b=0}^{B-1} \left( m_b - c_b \ln \max(m_b, 10^{-9}) \right)$$
using bounded Nelder-Mead over $\theta$ coupled with inner multiplicative Poisson EM updates for $A \ge 0$ (and direct multiplicative EM refinement of $A$ when generation 0 is locked). The polished solution is accepted **only if** it strictly lowers $\operatorname{NLL}$.

---

## 4. Goodness of Fit, Auto-G Selection, and Reliability Flags

- **Reduced Pearson chi-squared**:
  $$\chi^2_{\text{red}} = \frac{1}{B - k} \sum_{b=0}^{B-1} \frac{(c_b - m_b)^2}{\max(m_b, 1)}$$
  where $k$ is the number of free parameters ($G$ areas + free shape parameters: $2$ for unlocked common, $3$ for unlocked growing, $0$ for locked common, $1$ for locked growing).
- **Standardized Pearson residuals**: $r_b = (c_b - m_b) / \sqrt{\max(m_b, 1)}$, plotted in an aligned strip below the histogram with reference lines at $0$ and $\pm 2$.
- **Coefficient of determination ($R^2$)**: $R^2 = 1 - \frac{\sum_b (c_b - m_b)^2}{\sum_b (c_b - \bar{c})^2}$.
- **Automatic $G$ selection (BIC)**: When enabled, the model is fitted for $G = 3, \dots, G_{\max}$ and the model minimizing
  $$\operatorname{BIC} = 2 \cdot \operatorname{NLL} + k \ln(B)$$
  is selected; the full comparison table is shown in the UI.
- **Reliability flags**: A fit is explicitly flagged **UNRELIABLE** if any of the following hold:
  1. $\sigma_0$ (or $s$ in growing mode) hits a box bound,
  2. $\mu_0$ hits a box bound (when unlocked),
  3. $\chi^2_{\text{red}} > 5$,
  4. Generation 0 carries $< 1\%$ of total modelled mass when no undivided control was provided (undivided peak not reliably identified), or
  5. Degenerate input (e.g., identical fluorescence values or too few events).

---

## 5. Proliferation Indices (Roederer 2011)

Let $N_i = A_i$ be the modelled event count in generation $i$, and define the inferred original precursor cohort per generation as:
$$P_i = \frac{N_i}{2^i}, \qquad N_{\text{total}} = \sum_{i=0}^{G-1} N_i, \qquad P_{\text{total}} = \sum_{i=0}^{G-1} P_i.$$

Following Roederer (2011), *Cytometry Part A* 79A:95–101:

| Index | Formula | Interpretation |
|---|---|---|
| **Division Index (DI)** | $\dfrac{\sum_{i=0}^{G-1} i \cdot P_i}{P_{\text{total}}}$ | Average number of divisions undergone by an original precursor cell (including undivided cells) |
| **% Divided** | $100 \cdot \dfrac{\sum_{i \ge 1} P_i}{P_{\text{total}}}$ | Percentage of original precursor cells that entered division |
| **Proliferation Index (PI)** | $\dfrac{\sum_{i \ge 1} i \cdot P_i}{\sum_{i \ge 1} P_i}$ | Average number of divisions among *responding* cells only ($\text{DI} = \text{PI} \times \frac{\%\text{Divided}}{100}$) |
| **Expansion Index (EI)** | $\dfrac{N_{\text{total}}}{P_{\text{total}}}$ | Overall fold expansion of the culture |
| **Replication Index (RI)** | $\dfrac{\sum_{i \ge 1} N_i}{\sum_{i \ge 1} P_i}$ | Fold expansion of only the dividing cells |
| **% Dividing** | $100 \cdot \dfrac{\sum_{i \ge 1} N_i}{N_{\text{total}}}$ | Percentage of *final harvested* events that belong to divided generations ($i \ge 1$) |

When a denominator is zero (for example, an unstimulated population with $\sum_{i \ge 1} P_i = 0$ for PI and RI), the index evaluates cleanly to `NaN` with an explicit human-readable reason instead of producing `Infinity` or dividing by zero.

---

## 6. Optional Parametric Bootstrap Confidence Intervals

When triggered by the user, FlowState runs **200 parametric bootstrap replicates** asynchronously inside its inline Web Worker pool (`src/workers/compute.worker.ts`, `src/workers/prolifJobs.ts`) so the UI never freezes:
1. For each replicate, synthetic bin counts are drawn independently as $c_b^* \sim \operatorname{Poisson}(m_b)$ using a deterministic seeded PRNG (Mulberry32 + Knuth/Hörmann PTRS Poisson sampler).
2. The model is re-fitted on $c_b^*$ with the same settings.
3. The 2.5th and 97.5th percentiles across replicates are reported as 95% confidence intervals for **DI**, **% Divided**, and **PI**.

---

## 7. Assumptions and Known Limitations

1. **Exact 2-fold dye halving**: The model fixes peak spacing at $d = \log_{10}(2)$. Substantial asymmetric dye partitioning, active dye efflux, or dye toxicity/photobleaching that shifts spacing away from 2-fold will manifest as structured oscillations in the residual strip and elevated $\chi^2_{\text{red}}$.
2. **Log-normal peak shape**: Peaks are assumed Gaussian in $\log_{10}$ fluorescence. Skewed staining, doublet contamination, or heterogeneous subsets within the gate violate this assumption—gate live singlets carefully before fitting.
3. **Autofluorescence / background floor**: Once divided cells approach cellular autofluorescence, further divisions no longer halve total measured fluorescence because background contributes an additive constant in linear space. Always set an unstained background floor ($x_{\text{bg}}$) when dim peaks approach autofluorescence.
4. **No kinetic death/division-time modelling**: Precursor cohorts $P_i = N_i / 2^i$ assume equal survival across generations. Differential apoptosis among highly divided or undivided cells biases precursor-weighted indices (DI, % Divided, EI).
5. **Heavy peak overlap**: When peak width $\sigma_i \gtrsim 0.11$ decades (CV $\gtrsim 26\%$), adjacent peaks separated by $0.301$ decades overlap heavily; supplying an unstimulated undivided control (and locking generation 0 if staining is matched) greatly improves identifiability.
6. **Non-positive events**: Compensation spillover or baseline restoration can produce $v_k \le 0$ for dim/unstained events. Because $\log_{10}(v_k)$ is undefined for $v_k \le 0$, those events are excluded and reported.

---

## 8. Proliferation Plot Type & Editable Generation Gates

FlowState registers **`Proliferation (dye dilution)`** (`plotType: 'prolif'`) as a first-class 1D plot type alongside Dot, Pseudocolor, Density, Contour, Zebra, and Histogram plots (available in the **Plot** ribbon, the **Inspector**, batch **Repeat for samples**, and SVG/PDF/PNG/TIFF figure exports).

### Visual Elements
- Empirical dye histogram (unsmoothed count scale) with filled translucent per-generation Gaussian curves labelled `G0 … G(n−1)` and percentage shares.
- Solid summed model fit curve overlaid on the empirical data.
- Interactive vertical generation boundary lines (real FlowState `range` child populations under the plotted parent population).
- Optional dotted advisory undivided-control guide at $x_{\text{guide}} = \mu_c - 2.5\sigma_c$ (when an undivided control sample is configured).
- Optional aligned standardized Pearson residual strip below the histogram (`Show residual strip below`).
- Compact metrics legend (`DI`, `%Div`, `PI`, `EI`, $R^2$, plus reliability warnings).

### Model-Derived Contiguous Boundaries (`src/proliferation/gates.ts`)
Between adjacent generations $i$ (brighter, mean $\mu_i$) and $i+1$ (dimmer, mean $\mu_{i+1}$), the default boundary $t_i \in [\mu_{i+1}, \mu_i]$ solves the equal-weighted-density equation in $\log_{10}$ space:
$$A_i\,\frac{1}{\sigma_i}\phi\!\left(\frac{x - \mu_i}{\sigma_i}\right) = A_{i+1}\,\frac{1}{\sigma_{i+1}}\phi\!\left(\frac{x - \mu_{i+1}}{\sigma_{i+1}}\right)$$
using bisection on $[\mu_{i+1}, \mu_i]$ (falling back to the midpoint $\frac{1}{2}(\mu_i + \mu_{i+1})$ if either component has zero area or no sign change exists). Generation range gates are strictly contiguous and cover the full fluorescence axis:
- $G_0 = [10^{t_0}, +\infty)$
- $G_i = [10^{t_i}, 10^{t_{i-1}})$ for $0 < i < G-1$
- $G_{G-1} = [10^{x_{\text{bg}}}\text{ or }-\infty,\ 10^{t_{G-2}})$

### Interactive Editing, Controls, and Model vs Gate Indices
- **Contiguous boundary dragging**: Dragging any vertical boundary moves both neighbouring gates ($G_i$ lower edge and $G_{i+1}$ upper edge) simultaneously, snaps to histogram bin edges, and enforces a minimum gate width of $0.05$ decades. Holding **Alt** detaches the two edges so gaps or overlaps can be created intentionally.
- **Boundary states**: Each boundary tracks `'model'` vs `'manual'` state. Refitting the model updates `'model'` boundaries while preserving `'manual'` edits unless **"Reset all to model"** or per-boundary **Reset** is clicked. **"Lock gates"** prevents both model re-derivation and accidental dragging.
- **Undivided control coverage**: FlowState reports the percentage of valid undivided control events inside $G_0$ and warns when coverage drops below **95%**, with one-click **"Snap G0 to control"** and **"Control G0 → all samples"** actions. Per-sample gate overrides can also be copied across a group via **"Copy gates to group"**.
- **Indices from Model areas vs Gate counts**: Users can switch Roederer (2011) indices between fitted Gaussian areas (`Model areas`) and hard gate counts (`Gate counts`) in the Inspector, Proliferation view, and Statistics tables. Because hard gating cannot separate overlapping Gaussian tails, the Proliferation view displays `Gate Count`, `Model Area`, and `Gate − Model` side-by-side.

---

## 9. Compensation Sliders (`src/core/compensation.ts`, `src/ui/CompSlider.tsx`)

FlowState retains all existing numeric compensation matrix cells while adding interactive sliders using FlowState's exact spillover convention ($S_{i,j}$ = fraction of fluorochrome $i$ seen in detector $j$, $S_{i,i} = 1$, compensated events $c = r \cdot S^{-1}$, slider percentage $p = 100\,S_{i,j} \in [-10\%, 100\%]$ with track range $0\text{–}100\%$):

- **Three-mode slider control (`<CompSlider>`)**:
  1. **Thumb drag**: continuous sweep snapped to $0.01\%$ (double-click thumb resets to the loaded/initial value).
  2. **Track click** (away from thumb): steps $\pm 1\%$ toward the click (never jumps).
  3. **Fine tuners** (`<` / `>` at both ends): $0.01\%$ per click, $0.1\%$ with **Shift**, and hold-to-repeat after $400\text{ ms}$ (accelerating to $0.1\%$ at $1.5\text{ s}$). Full keyboard support (`Arrow` $0.01\%$, `Shift+Arrow` $0.1\%$, `Ctrl+Arrow` $1\%$, `Home`/`End` $0\%$/$100\%$, `Esc` revert) and editable numeric input (enabling negative values down to $-10\%$).
- **In-plot edge sliders**: Every 2D plot (`dot`, `pseudo`, `density`, `contour`, `zebra`) has a per-plot toggle (**Comp sliders**, default OFF) plus a global default in the Plot ribbon / Inspector. When enabled, the horizontal top slider edits $S[Y][X]$ and the vertical right slider edits $S[X][Y]$. Sliders are hidden for spectral-unmixing / derived channels and disabled with a tooltip if a plotted channel is not in the active spillover matrix.
- **Compensation view**: Clicking any off-diagonal cell in `CompView` attaches a full-width `<CompSlider>` above the matrix alongside **Reset cell**, **Reset all to loaded**, and a live **Compensated / Before (uncomp)** preview toggle.
- **Performance & numerical safety**: Every slider change checks $\operatorname{cond}_1(S) = \|S\|_1\|S^{-1}\|_1 \le 10^8$ via Gauss-Jordan elimination with partial pivoting (refusing singular/near-singular edits with a warning). During live dragging, only the displayed channels are recomputed ($c_j = \sum_k r_k (S^{-1})_{k,j}$ in `Float32Array`, throttled via `requestAnimationFrame` and offloaded to the inline Web Worker above $200\text{k}$ events); full compensation commits once after $150\text{ ms}$ debounce as a single undoable history entry.

---

## 10. Drag-to-Rescale Axes (`src/core/axisDrag.ts`)

All existing numeric controls in `AxisDialog` and Inspector remain unchanged. Additionally, users can directly manipulate X and Y axis regions on any plot:
- **Drag axis body**: pans the visible display interval $[a, b]$ while preserving span $L$.
- **Wheel over axis** or **Alt + drag**: zooms smoothly about the cursor position $u_0$ ($f = \operatorname{clamp}(\exp(k\cdot\Delta), 0.2, 5)$), keeping $u_0$ invariant. Enforces minimum span ($10^{-6}\times\text{dataSpan}$ for linear/logicle, $\ge 0.1$ decade for log) and $\pm 20\%$ channel limits.
- **Drag axis min/max ends** (`col-resize` / `row-resize`): scales only the dragged bound.
- **Shift + drag on logicle zero region**: exponentially adjusts biexponential linear width $W' = \operatorname{clamp}(W\exp(k\cdot\Delta p), 0, 2.0)$ while maintaining valid Parks-Roederer-Moore parameters ($2W < M$, $-W \le A \le M - 2W$).
- **Double-click axis**: auto-ranges the axis to the data via `fitChannel`.
- **Touch**: 1-finger pan and 2-finger pinch-zoom on the axis strip.
- **Undo & two-way numeric sync**: Every drag commits as a single `Ctrl+Z` undo entry, displays a live min/max HUD tooltip, and stays synchronized with `AxisDialog`.

---

## 11. References

- Roederer, M. (2011). *Interpretation of cellular proliferation data: Avoid the panglossian*. Cytometry Part A, 79A(2), 95–101.
- Lawson, C. L., & Hanson, R. J. (1974). *Solving Least Squares Problems*. Prentice-Hall (Chapter 23: Non-negative least squares).
- Cody, W. J. (1969). *Rational Chebyshev approximations for the error function*. Mathematics of Computation, 23(107), 631–637.
- Nelder, J. A., & Mead, R. (1965). *A simplex method for function minimization*. The Computer Journal, 7(4), 308–313.
- Parks, D. R., Roederer, M., & Moore, W. A. (2006). *A new "Logicle" display method avoids deceptive effects of logarithmic scaling for low signals and compensated data*. Cytometry Part A, 69A(6), 541–551.

