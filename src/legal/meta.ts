// Project metadata shown in the About dialog and on the start screen.
import { version } from '../../package.json';

export const APP_VERSION: string = version;

/** Public product name shown in the UI. */
export const BRAND_NAME = 'Flowsify';

/** SPDX identifier of the license (full text: LICENSE). */
export const APP_LICENSE: string | null = 'AGPL-3.0-only';

/** Development stage, shown next to the name and version. */
export const APP_STAGE = 'Beta';

/** Upstream copyright line preserved under AGPL-3.0-only. */
export const APP_COPYRIGHT: string | null = 'Copyright (C) 2026 Rüdiger Groß, Institute of Molecular Virology, Ulm University Medical Center';

/** Public GitHub profile / repository URL. */
export const APP_GITHUB_URL = 'https://github.com/situl-mahanta';
export const APP_URL: string | null = APP_GITHUB_URL;

/** Upstream author and affiliation (preserved for AGPL-3.0 attribution). */
export const APP_AUTHOR = 'Dr. Rüdiger Groß';
/** Affiliation, one line each (About dialog, README). */
export const APP_AFFILIATION: readonly string[] = ['Institute of Molecular Virology', 'Ulm University Medical Center, Germany'];

/** Contact email for Flowsify. */
export const APP_CONTACT_EMAIL = 'situlmahanta@gmail.com';

/** mailto link to the contact address; the subject carries the version (useful for bug reports). */
export function contactMailto(topic = 'Feedback'): string {
  return `mailto:${APP_CONTACT_EMAIL}?subject=${encodeURIComponent(`${BRAND_NAME} ${APP_VERSION}: ${topic}`)}`;
}

/** Companies whose products Flowsify names (file formats, instruments, reagents); used in the trademark notice. */
export const NAMED_COMPANIES = [
  'Beckman Coulter',
  'Becton, Dickinson and Company (BD) and FlowJo, LLC',
  'Cytek Biosciences',
  'Thermo Fisher Scientific',
  'Inivai Technologies (FlowLogic)',
  'De Novo Software (FCS Express)',
  'Miltenyi Biotec',
  'Sony Biotechnology',
  'Apogee Flow Systems',
  'Spherotech',
  'Bangs Laboratories / Polysciences',
  'BioCytex / Stago',
];
