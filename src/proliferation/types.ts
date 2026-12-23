// SPDX-License-Identifier: AGPL-3.0-only
// FlowState — Proliferation (dye dilution model) pure TypeScript types.
// No React or zustand imports: safe for Web Workers and standalone unit tests.

/** Peak-width parameterisation across generations (Section 2). */
export type WidthMode = 'common' | 'growing';

/** Fixed-grid log10 histogram built from positive linear fluorescence values (Section 1). */
export interface ProlifHistogram {
  /** Bin edges e_0..e_B in log10 fluorescence units (length = binCount + 1). */
  edges: Float64Array;
  /** Event counts c_b per bin (length = binCount). */
  counts: Float64Array;
  /** Number of histogram bins B. */
  binCount: number;
  /** Total modelled events n = sum_b c_b. */
  nModeled: number;
  /** Total events in the input gated population. */
  nInput: number;
  /** Events excluded because fluorescence v_k <= 0 or non-finite. */
  nExcludedNonPositive: number;
  /** Events excluded because log10(v_k) < backgroundFloor. */
  nExcludedBelowBg: number;
  /** Lower histogram edge e_0 (log10 decades). */
  minX: number;
  /** Upper histogram edge e_B (log10 decades). */
  maxX: number;
  /** True when all valid log10 values were identical (degenerate spread). */
  identicalValues: boolean;
}

/** Robust location and scale estimated from an undivided control population (Section 3). */
export interface UndividedControlStats {
  /** median(x_control) in log10 space. */
  mu: number;
  /** 1.4826 * MAD(x_control) in log10 space. */
  sigma: number;
  /** Number of valid positive events used. */
  nValid: number;
  /** Number of non-positive/non-finite events excluded from the control. */
  nExcludedNonPositive: number;
}

/** Fitting options for the dye-dilution proliferation model. */
export interface ProlifOptions {
  /** Number of generations G (3..12, default 8). Ignored when autoG is true. */
  generations?: number;
  /** Automatically select G in [3, maxGenerations] by minimum BIC (Section 4). */
  autoG?: boolean;
  /** Upper generation limit for autoG (default 12, clamped to 3..12). */
  maxGenerations?: number;
  /** Peak width model: common sigma_0 or growing sqrt(sigma_0^2 + i*s^2). */
  widthMode?: WidthMode;
  /** Number of histogram bins B (default 256). */
  bins?: number;
  /** Fix mu_0 and sigma_0 to the undivided control statistics when supplied. */
  lockGen0?: boolean;
  /** Optional undivided control statistics (unstimulated sample/gate). */
  control?: UndividedControlStats | null;
  /** Optional background floor x_bg in log10 fluorescence units (Section 3). */
  backgroundFloor?: number | null;
}

/** Fitted model parameters (Section 2). */
export interface ProlifModelParams {
  /** Generation 0 peak centre mu_0 (log10 fluorescence). */
  mu0: number;
  /** Generation 0 peak standard deviation sigma_0 (log10 decades). */
  sigma0: number;
  /** Per-division partitioning broadening parameter s >= 0 (0 in common mode). */
  s: number;
  /** Effective number of fitted generations G. */
  generations: number;
  /** Peak width mode used. */
  widthMode: WidthMode;
  /** True when mu_0 and sigma_0 were locked to an undivided control. */
  gen0Locked: boolean;
  /** Peak centres mu_i = mu_0 - i * log10(2), i = 0..G-1. */
  mu: number[];
  /** Peak standard deviations sigma_i, i = 0..G-1. */
  sigma: number[];
  /** Non-negative generation areas A_i (= modelled event counts N_i), i = 0..G-1. */
  areas: number[];
}

/** Per-generation breakdown table row (Section 5). */
export interface GenerationRow {
  /** Generation index i = 0..G-1. */
  generation: number;
  /** Peak centre mu_i in log10 fluorescence. */
  mu: number;
  /** Peak width sigma_i in log10 decades. */
  sigma: number;
  /** Modelled current cell count N_i = A_i. */
  count: number;
  /** Percentage of total modelled cells: 100 * N_i / N_total. */
  percentOfTotal: number;
  /** Precursor cohort P_i = N_i / 2^i. */
  precursors: number;
}

export type IndexKey =
  | 'divisionIndex'
  | 'percentDivided'
  | 'proliferationIndex'
  | 'expansionIndex'
  | 'replicationIndex'
  | 'percentDividing';

/** Proliferation indices following Roederer (2011) definitions (Section 5). */
export interface ProlifIndices {
  /** Division Index (DI) = sum_i i*P_i / P_total. */
  divisionIndex: number;
  /** % Divided = 100 * sum_{i>=1} P_i / P_total. */
  percentDivided: number;
  /** Proliferation Index (PI) = sum_{i>=1} i*P_i / sum_{i>=1} P_i. */
  proliferationIndex: number;
  /** Expansion Index (EI) = N_total / P_total. */
  expansionIndex: number;
  /** Replication Index (RI) = sum_{i>=1} N_i / sum_{i>=1} P_i. */
  replicationIndex: number;
  /** % Dividing = 100 * sum_{i>=1} N_i / N_total. */
  percentDividing: number;
  /** Sum of generation counts N_total = sum_i N_i. */
  nTotal: number;
  /** Sum of precursor cohorts P_total = sum_i P_i. */
  pTotal: number;
  /** Per-generation summary table. */
  generations: GenerationRow[];
  /** Explicit reasons for any index that evaluated to NaN due to a zero denominator. */
  reasons: Partial<Record<IndexKey, string>>;
}

/** Single row in the Auto-G BIC model selection table (Section 4). */
export interface BicModelEntry {
  generations: number;
  paramCount: number;
  nll: number;
  bic: number;
  chi2Red: number;
  r2: number;
  unreliable: boolean;
}

/** 95% parametric bootstrap percentile interval [2.5%, 97.5%] (Section 6). */
export interface BootstrapInterval {
  low: number;
  high: number;
}

/** Parametric bootstrap confidence intervals for key proliferation indices (Section 6). */
export interface ProlifBootstrapCI {
  replicates: number;
  successful: number;
  divisionIndex: BootstrapInterval;
  percentDivided: BootstrapInterval;
  proliferationIndex: BootstrapInterval;
}

export type ProlifWarningCode =
  | 'empty_gate'
  | 'few_events'
  | 'identical_values'
  | 'non_positive_excluded'
  | 'below_background_excluded'
  | 'dynamic_range_limited'
  | 'sigma_at_bound'
  | 'mu0_at_bound'
  | 'high_chi2'
  | 'gen0_low_mass'
  | 'lock_gen0_without_control';

export interface ProlifWarning {
  code: ProlifWarningCode;
  severity: 'info' | 'warning' | 'unreliable';
  message: string;
}

/** Complete output of a dye-dilution proliferation fit. */
export interface ProlifFitResult {
  ok: boolean;
  error?: string;
  histogram: ProlifHistogram;
  params: ProlifModelParams;
  /** Expected total counts per bin m_b (length B). */
  expected: Float64Array;
  /** Expected per-generation counts per bin (length G, each length B). */
  generationCurves: Float64Array[];
  /** Standardized Pearson residuals (c_b - m_b) / sqrt(max(m_b, 1)) (length B). */
  residuals: Float64Array;
  /** Reduced Pearson chi-squared statistic (Section 4). */
  chi2Red: number;
  /** Coefficient of determination R^2 across histogram bins. */
  r2: number;
  /** Poisson negative log-likelihood (Section 3d). */
  nll: number;
  /** Bayesian Information Criterion: 2*NLL + k*ln(B) (Section 4). */
  bic: number;
  /** Total free parameter count k. */
  paramCount: number;
  /** True if any Section 4 reliability failure criterion triggered. */
  unreliable: boolean;
  /** Human-readable diagnostic, dynamic range, and reliability warnings. */
  warnings: ProlifWarning[];
  /** Roederer (2011) proliferation indices and per-generation table. */
  indices: ProlifIndices;
  /** Provenance of initial guess (undivided control vs smoothed right-most peak). */
  initSource: 'control' | 'auto';
  muInit: number;
  sigmaInit: number;
  bounds: {
    mu0: [number, number];
    sigma0: [number, number];
    s: [number, number];
  };
  /** Populated when autoG is enabled: all candidate G fits and their BIC values. */
  bicTable?: BicModelEntry[];
  /** Populated after optional parametric bootstrap completes. */
  bootstrap?: ProlifBootstrapCI;
}
