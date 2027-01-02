import { analyzePcf, pcfRules } from './app-pcf.mjs';
import { analyzeCanvas, canvasRules } from './app-canvas.mjs';
import { analyzeCodeApps, codeAppRules } from './app-code.mjs';

export const appRules = [...pcfRules, ...canvasRules, ...codeAppRules];

/** The findings after which the review of a domain is incomplete. */
export const INCOMPLETE_RULES = Object.freeze({
  pcf: ['APP-PCF-001'],
  canvas: ['APP-CANVAS-001', 'APP-CANVAS-004', 'APP-CANVAS-008'],
  'code-apps': ['APP-CODE-001', 'APP-DEPS-003'],
});

function inspectDomain(domain, scan, entries, emit) {
  const incompleteRules = INCOMPLETE_RULES[domain];
  let complete = true;
  const result = scan(entries, (ruleId, ...args) => {
    if (incompleteRules.includes(ruleId)) complete = false;
    emit(ruleId, ...args);
  });
  return { domain, ...result, complete };
}
/** Read already bounded source entries. Never compile, load project code, or contact an app host. */
export function analyzeApps(entries, emit) {
  return {
    domains: [
      inspectDomain('pcf', analyzePcf, entries, emit),
      inspectDomain('canvas', analyzeCanvas, entries, emit),
      inspectDomain('code-apps', analyzeCodeApps, entries, emit),
    ],
  };
}
