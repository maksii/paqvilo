#!/usr/bin/env node
import { reportResult } from '../lense/cli-contract.mjs';
import { startedAsProgram, reportCliError } from './cli-output.mjs';
import { parseToolArgs } from './tool-options.mjs';
import { assertToolOptions, toolArguments } from './tool-registry.mjs';
import { fileIdentity, sameFile } from '../lense/file-identity.mjs';
import { readJsonOption } from './lib/path-options.mjs';
/**
 * golden-liquid conformance report for the Mirage Liquid engine.
 *
 *   node mirage/liquid-conformance.mjs --suite <golden_liquid.json> [--rules FILE]
 *        [--json | --markdown] [--out FILE] [--timeout MS]
 *
 * Runs every case of the MIT golden-liquid suite (github.com/jg-rp/golden-liquid, pinned in the
 * rules file; the suite is not vendored, see docs/liquid-parity.md) through the Mirage
 * renderer with the case's data and partial templates. A case passes when the output equals the
 * suite's Shopify Liquid expectation (or an error is raised where the suite expects one). Every
 * other case is classified by the rules file (default lib/liquid-conformance-rules.json):
 *   - platform-unsupported: a tag, filter or syntax that DotLiquid and Power Pages do not provide;
 *   - dotliquid-divergence: the Mirage renders what DotLiquid (or the Adxstudio filter that
 *     Power Pages registers over the DotLiquid one) renders, which differs from Shopify Liquid;
 *   - engine-gap: the Mirage differs from DotLiquid. A differing case without a rule is
 *     reported as an engine gap too. Gaps are listed, never hidden.
 * Rules match a case by exact name or by suite tag; `reason` is a key of the rules file's
 * `reasons` (or literal text) and `dotliquid` records the reference outputs per DotLiquid build.
 * Name rules for cases that now pass are reported as stale. Read-only and non-gating: the exit
 * code is 0 unless the suite or the rules cannot be read.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPortalRenderer } from './lib/liquid.mjs';
import { LiquidHash } from './lib/liquid-engine.mjs';
import { printableText } from '../lense/printable.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_RULES = path.join(HERE, 'lib', 'liquid-conformance-rules.json');
const CATEGORIES = ['platform-unsupported', 'dotliquid-divergence', 'engine-gap'];
/** DotLiquid reference builds, most relevant first (the engine follows `master`). */
const REFERENCES = ['master', '2.0.385', '2.0.64'];
const ERROR_CODES = new Set(['liquid-syntax-error', 'liquid-error', 'liquid-runtime-error']);

const withTimeout = (promise, ms) =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`render timed out after ${ms} ms`)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });

/** JSON objects of a case's data become Liquid hashes, as DotLiquid's Hash.FromDictionary does. */
const toLiquid = (value) => {
  if (Array.isArray(value)) return value.map(toLiquid);
  if (value && typeof value === 'object')
    return new LiquidHash(Object.fromEntries(Object.entries(value).map(([key, item]) => [key, toLiquid(item)])));
  return value;
};

/** Render one golden-liquid case. `raised` is true when the render reported a Liquid error. */
export async function runCase(test, { timeoutMs = 5000 } = {}) {
  const templates = {};
  for (const [name, source] of Object.entries(test.templates ?? {})) templates[name] = { id: name, name, source };
  const renderer = createPortalRenderer({
    templates,
    snippets: {},
    settings: {},
    pages: [],
    webFiles: [],
    records: [],
    weblinks: {},
    sitemarkers: {},
    website: {},
    pageTemplates: [],
  });
  const diagnostics = [];
  let output = null;
  let thrown = null;
  try {
    const data = Object.fromEntries(Object.entries(test.data ?? {}).map(([key, value]) => [key, toLiquid(value)]));
    output = await withTimeout(
      renderer.renderString(test.template, { ...data, __diagnostics: diagnostics }),
      timeoutMs,
    );
  } catch (error) {
    thrown = error;
  }
  const errors = diagnostics.filter((diagnostic) => ERROR_CODES.has(diagnostic.code));
  const raised = Boolean(thrown) || errors.length > 0;
  const pass = test.invalid ? raised : !raised && output === test.result;
  return { pass, output, raised, error: thrown ? String(thrown?.message ?? thrown) : (errors[0]?.message ?? null) };
}

/** The rule for a case: by exact name, else the first matching tag rule. */
export function classify(test, rules) {
  return (
    rules.find((rule) => rule.match?.name === test.name) ??
    rules.find((rule) => rule.match?.tag !== undefined && (test.tags ?? []).includes(rule.match.tag)) ??
    null
  );
}

// A named rule no difference used is stale. staleRules lists them all; passingRules and missingRules split them into
// rules whose case now passes and rules whose case is no longer in the suite.
function staleRuleLists(rules, used, tests) {
  const names = new Set(tests.map((test) => test.name));
  const staleRules = rules
    .filter((rule) => rule.match?.name !== undefined && !used.has(rule))
    .map((rule) => rule.match.name);
  return {
    staleRules,
    passingRules: staleRules.filter((name) => names.has(name)),
    missingRules: staleRules.filter((name) => !names.has(name)),
  };
}

export async function conformance({ suite, rules: rulesFile = DEFAULT_RULES, timeoutMs = 5000 }) {
  const document = await readJsonOption('suite', suite);
  if (!Array.isArray(document?.tests)) throw new Error(`Suite ${suite} has no tests array`);
  const tests = document.tests;
  const rulesDocument = await readJsonOption('rules', rulesFile);
  const rules = rulesDocument.rules ?? [];
  const reasons = rulesDocument.reasons ?? {};
  const used = new Set();
  const counts = { total: tests.length, expectError: tests.filter((test) => test.invalid).length, pass: 0, differ: 0 };
  for (const category of CATEGORIES) counts[category] = 0;
  const differences = [];
  for (const test of tests) {
    const result = await runCase(test, { timeoutMs });
    if (result.pass) {
      counts.pass++;
      continue;
    }
    const rule = classify(test, rules);
    counts.differ++;
    if (rule) used.add(rule);
    const category = CATEGORIES.includes(rule?.category) ? rule.category : 'engine-gap';
    counts[category]++;
    differences.push(differenceFor(test, result, rule, category, reasons));
  }
  return {
    suite: { path: suite, ...rulesDocument.suite },
    reference: rulesDocument.reference ?? null,
    rules: rulesFile,
    counts,
    ...staleRuleLists(rules, used, tests),
    differences,
  };
}

function differenceFor(test, result, rule, category, reasons) {
  let ruleMatch = null;
  if (rule) {
    if (rule.match.name !== undefined) ruleMatch = { name: rule.match.name };
    else ruleMatch = { tag: rule.match.tag };
  }
  return {
    name: test.name,
    tags: test.tags ?? [],
    category,
    rule: ruleMatch,
    reasonKey: rule && Object.hasOwn(reasons, rule.reason) ? rule.reason : null,
    reason: rule ? (reasons[rule.reason] ?? rule.reason) : 'No rule explains this difference.',
    want: test.invalid ? { error: true } : { output: test.result },
    mirage: result.raised ? { error: result.error ?? true } : { output: result.output },
    dotliquid: rule?.dotliquid ?? null,
  };
}

const ELLIPSIS = String.fromCodePoint(0x2026);
const BACKTICK = /\x60/g;
/** One value for a table cell: a JSON string for output (backticks escaped), "(error) Type" for a recorded .NET error. */
const show = (value) => {
  if (value == null) return '';
  if (typeof value === 'object' && 'error' in value)
    return typeof value.error === 'string' && /^\w+(?:Exception|Error)\b/.test(value.error)
      ? `(error) ${value.error.split(':')[0]}`
      : '(error)';
  const json = JSON.stringify(typeof value === 'object' ? value.output : value) ?? '';
  const text = json.length > 72 ? `${json.slice(0, 69)}${ELLIPSIS}"` : json;
  return text.replaceAll(BACKTICK, String.fromCodePoint(92) + '\x60');
};
/** The DotLiquid cell: one value when every reference build agrees, otherwise one per build. */
const showDotLiquid = (evidence) => {
  if (!evidence) return '';
  const values = REFERENCES.filter((reference) => reference in evidence).map((reference) => [
    reference,
    show(evidence[reference]),
  ]);
  if (!values.length) return '';
  if (values.length === REFERENCES.length && values.every(([, value]) => value === values[0][1]))
    return `${values[0][1]} (all)`;
  return values.map(([reference, value]) => `${reference}: ${value}`).join('; ');
};
const PIPE = /\|/g;
const cell = (value) =>
  String(value ?? '')
    .replaceAll(PIPE, String.fromCodePoint(92) + '|')
    .replace(/\r?\n/g, ' ');

function text(report) {
  const lines = [
    `golden-liquid conformance: ${report.counts.total} cases (${report.counts.expectError} expect an error)`,
    `pass ${report.counts.pass}, differ ${report.counts.differ}: ` +
      CATEGORIES.map((category) => `${category} ${report.counts[category]}`).join(', '),
  ];
  if (report.passingRules.length) lines.push(`stale rules (cases that now pass): ${report.passingRules.length}`);
  if (report.missingRules.length) lines.push(`stale rules (cases not in the suite): ${report.missingRules.length}`);
  for (const category of CATEGORIES) {
    const items = report.differences.filter((difference) => difference.category === category);
    if (!items.length) continue;
    lines.push('', `## ${category} (${items.length})`);
    for (const item of items) lines.push(`- ${item.name}: ${item.reason}`);
  }
  return lines.join('\n') + '\n';
}

/** The generated case tables of the conformance report (docs/liquid-parity.md). */
export function markdown(report) {
  const lines = [
    `Cases: ${report.counts.total} (${report.counts.expectError} expect an error). Pass: ${report.counts.pass}. Differ: ${report.counts.differ} (` +
      CATEGORIES.map((category) => `${category} ${report.counts[category]}`).join(', ') +
      ').',
  ];
  if (report.passingRules.length)
    lines.push('', `Stale rules (their cases now pass): ${report.passingRules.map(cell).join('; ')}.`);
  if (report.missingRules.length)
    lines.push('', `Stale rules (their cases are not in the suite): ${report.missingRules.map(cell).join('; ')}.`);
  for (const category of CATEGORIES) {
    const items = report.differences.filter((difference) => difference.category === category);
    lines.push('', `### ${category} (${items.length})`, '');
    if (!items.length) {
      lines.push('None.');
      continue;
    }
    if (category === 'platform-unsupported') appendPlatformRows(lines, items);
    else appendDifferenceRows(lines, items);
  }
  return lines.join('\n') + '\n';
}

function appendPlatformRows(lines, items) {
  // One row per rule: the missing feature, its evidence and the cases it accounts for.
  const groups = new Map();
  for (const item of items) {
    const key = item.rule?.tag ?? item.rule?.name ?? item.name;
    if (!groups.has(key)) groups.set(key, { reason: item.reason, names: [] });
    groups.get(key).names.push(item.name);
  }
  lines.push('| Feature | Cases | Evidence | Case names |', '| --- | --- | --- | --- |');
  for (const [key, group] of groups)
    lines.push(`| ${cell(key)} | ${group.names.length} | ${cell(group.reason)} | ${cell(group.names.join('; '))} |`);
}

function appendDifferenceRows(lines, items) {
  // The evidence of each shared reason once, then one row per case naming its reason.
  const shared = new Map();
  for (const item of items)
    if (item.reasonKey)
      shared.set(item.reasonKey, { reason: item.reason, count: (shared.get(item.reasonKey)?.count ?? 0) + 1 });
  if (shared.size) {
    lines.push('| Reason | Cases | Evidence |', '| --- | --- | --- |');
    for (const [key, { reason, count }] of shared) lines.push(`| \`${key}\` | ${count} | ${cell(reason)} |`);
    lines.push('');
  }
  lines.push('| Case | Expected (Shopify) | Mirage | DotLiquid | Reason |', '| --- | --- | --- | --- | --- |');
  for (const item of items) appendDifferenceRow(lines, item);
}

function appendDifferenceRow(lines, item) {
  const reasonCell = item.reasonKey ? '`' + item.reasonKey + '`' : cell(item.reason);
  lines.push(
    `| ${cell(item.name)} | ${cell(show(item.want))} | ${cell(show(item.mirage))} | ${cell(showDotLiquid(item.dotliquid))} | ${reasonCell} |`,
  );
}

function parseArgs(argv) {
  const values = parseToolArgs('liquid-conformance', argv);
  // A usage error, not a run failure: it is never reported as a --json envelope (the two flags conflict).
  if (values.json && values.markdown)
    throw Object.assign(
      new Error('--json and --markdown are alternatives: use one of them, or neither for the text report.'),
      {
        usage: true,
      },
    );
  const raw = values.timeout ?? '5000';
  const timeoutMs = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2147483647)
    throw new Error('--timeout must be an integer between 1 and 2147483647 milliseconds');
  assertToolOptions('liquid-conformance', values);
  let format = 'text';
  if (values.json) format = 'json';
  else if (values.markdown) format = 'markdown';
  return {
    suite: values.suite,
    rules: values.rules,
    out: values.out,
    timeoutMs,
    format,
  };
}

// Never replace the golden suite or rules through a direct path, symlink or hardlink.
async function assertDistinctOutput(output, inputs) {
  if (!output) return;
  const selected = await fileIdentity(output);
  for (const input of inputs) {
    if (sameFile(selected, await fileIdentity(input)))
      throw new Error('--out must not refer to the suite or rules file');
  }
}

async function main(argv = toolArguments('liquid-conformance')) {
  const options = parseArgs(argv);
  await assertDistinctOutput(options.out, [options.suite, options.rules ?? DEFAULT_RULES]);
  const report = await conformance(options);
  let body;
  if (options.format === 'json') body = JSON.stringify(reportResult(report), null, 2) + '\n';
  else if (options.format === 'markdown') body = markdown(report);
  else body = printableText(text(report));
  if (options.out) {
    await fs.mkdir(path.dirname(path.resolve(options.out)), { recursive: true });
    await fs.writeFile(options.out, body);
  } else process.stdout.write(body);
  return report;
}

if (startedAsProgram(import.meta.url))
  /* NOSONAR: module-level promise chain must not block evaluation */ main().catch((error) => {
    if (error.usage) console.error(printableText(error.message));
    else reportCliError(error);
    process.exitCode = 2;
  });
