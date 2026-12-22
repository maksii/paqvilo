import fs from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import { newCatalogueSchemaComment } from './config-schema-comment.mjs';
import { paqviloCommand } from './command-hint.mjs';
import { writeScaffold } from './scaffold.mjs';
import { editorFiles } from './project-editor.mjs';
import { identifier } from './config-schema.mjs';
import { developmentScript, developmentWorkflows } from './project-workflows.mjs';
import { MINIMUM_NODE } from '../scripts/ensure-dependencies.mjs';

const TEMPLATE = new URL('../templates/project/', import.meta.url);
const json = (value) => JSON.stringify(value, null, 2) + '\n';
const slug = /^[a-z0-9][a-z0-9-]*$/;
const unsafe = /^(?:constructor|prototype|__proto__|con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
function safeId(value, label) {
  if (!slug.test(value) || unsafe.test(value) || value.length > 64)
    throw new Error(`${label} must be a lowercase slug of at most 64 characters and cannot be a reserved name`);
}
const distinct = (values, label) => {
  for (const value of values) safeId(value, label);
  if (new Set(values).size !== values.length) throw new Error(`${label} values must be unique`);
  return values;
};
async function template(name, values = {}) {
  const body = await fs.readFile(new URL(name, TEMPLATE), 'utf8');
  return body.replace(/\{\{([a-zA-Z]+)\}\}/g, (_, key) => {
    if (values[key] === undefined) throw new Error(`Missing template value: ${key}`);
    return values[key];
  });
}

function projectOptions(directory, options) {
  const name = options.name ?? path.basename(path.resolve(directory));
  safeId(name, '--name');
  const sites = distinct(options.sites ?? ['portal'], '--site');
  if (!sites.length || sites.length > 100) throw new Error('--site requires between 1 and 100 sites');
  const packIds = options.noPack ? [] : distinct(options.packs ?? [name], '--pack');
  if (options.noPack && options.packs?.length) throw new Error('--no-pack cannot be combined with --pack');
  const env = options.defaultEnv ?? 'dev';
  safeId(env, '--default-env');
  identifier(env, '--default-env');
  const browser = options.browser ?? 'msedge';
  if (!['msedge', 'chrome', 'chromium'].includes(browser))
    throw new Error('--browser must be msedge, chrome or chromium');
  const sourceRoot = options.sourceRoot ?? './sources';
  // eslint-disable-next-line no-control-regex -- Control-character matching is deliberate validation or redaction at this boundary.
  if (typeof sourceRoot !== 'string' || !sourceRoot.trim() || /[\x00-\x1f\x7f]/.test(sourceRoot))
    throw new Error('--source-root must be a non-empty path without control characters');
  return { name, sites, packIds, env, browser, sourceRoot };
}

function projectCatalogue(sites, env, packs, browser, sourceRoot) {
  const config = {
    sourceRoot,
    defaultSite: sites[0],
    portals: 'all',
    sites: Object.fromEntries(
      sites.map((site, index) => [
        site,
        {
          source: `${site}-portal`,
          defaultEnv: env,
          environments: { [env]: `https://${site}-${env}.example.test` },
          mirage: {
            port: 8787 + index,
            ...(packs.length
              ? { dataPacks: packs.map((pack) => ({ id: pack.id, module: `./${pack.directory}/pack.mjs` })) }
              : {}),
          },
        },
      ]),
    ),
    defaults: { scope: 'all', markup: { baseline: 'HEAD' }, mirage: { solutionRoots: [] } },
    browser: { channel: browser },
  };
  const doc = new YAML.Document(config);
  doc.commentBefore = [
    newCatalogueSchemaComment(),
    ' Shared catalogue. Personal choices belong in .env or paqvilo.config.local.yml.',
  ].join('\n');
  doc.get('sourceRoot', true).comment = ' TODO(paqvilo-init): folder holding portal exports and unpacked Solutions';
  for (const site of sites) {
    doc.getIn(['sites', site, 'source'], true).comment = ' TODO(paqvilo-init): export folder relative to sourceRoot';
    doc.getIn(['sites', site, 'environments', env], true).comment =
      ' TODO(paqvilo-init): real development portal URL; mark real-data environments caution: true';
  }
  doc.getIn(['defaults', 'mirage', 'solutionRoots'], true).comment =
    ' TODO(paqvilo-init): list unpacked Solution roots relative to sourceRoot, or confirm none are needed';
  return doc;
}

function projectScripts({ sites, packs, vscode }) {
  const config = '--config ./paqvilo.config.yml';
  const lense = (command) => `paqvilo lense ${command} ${config}`;
  const mirage = (command) => `paqvilo mirage ${command} ${config}`;
  const unit = packs.length ? packs.map((pack) => `${pack.directory}/test/*.test.mjs`).join(' ') : 'test/*.test.mjs';
  const scripts = {
    setup: 'node tools/bootstrap.mjs && npm run check:setup',
    'check:setup': 'paqvilo doctor --setup --config ./paqvilo.config.yml',
    'check:scaffold': 'paqvilo init --check --config ./paqvilo.config.yml',
    'check:project': 'paqvilo init --ready --config ./paqvilo.config.yml',
    configure: 'paqvilo setup --config ./paqvilo.config.yml --open',
    lense: 'paqvilo lense',
    mirage: 'paqvilo mirage',
  };
  if (vscode) scripts['editor:refresh'] = 'paqvilo init --refresh-editor --config ./paqvilo.config.yml';
  const workflows = developmentWorkflows({ sites });
  for (const [name, workflow] of Object.entries(workflows)) {
    scripts[name] = developmentScript(name, workflow);
  }
  for (const command of ['list', 'use', 'doctor', 'map', 'status', 'resources', 'agent', 'verify'])
    scripts[command] = lense(command);
  scripts['audit:resources'] = lense('audit');
  scripts['mirage:init'] = mirage('init');
  for (const command of ['start', 'status', 'stop']) scripts[`mirage:${command}`] = mirage(command);
  scripts['mirage:capture'] = mirage('capture-shell');
  scripts.test = `node --test --test-concurrency=4 --test-timeout=180000 ${unit}`;
  scripts['test:browser'] = 'node tools/test-browser.mjs';
  scripts.validate = 'npm test && npm run test:browser';
  scripts['validate:configured'] = 'npm run check:project && npm test && npm run test:browser -- --strict';
  return scripts;
}

/* NOSONAR */ export async function prepareProject(directory, options = {}) {
  const { name, sites, packIds, env, browser, sourceRoot } = projectOptions(directory, options);
  const metadata = JSON.parse(await fs.readFile(new URL('../package.json', import.meta.url), 'utf8'));
  const { version } = metadata;
  const docs = metadata.repository.url.replace(/^git\+/, '').replace(/\.git$/, '') + '/blob/main/';
  const toolkit = options.toolkit ?? `^${version}`;
  // eslint-disable-next-line no-control-regex -- Control-character matching is deliberate validation or redaction at this boundary.
  if (!toolkit.trim() || /[\x00-\x1f\x7f]/.test(toolkit))
    throw new Error('--toolkit must be a non-empty dependency specification');
  const packs = packIds.map((id) => ({ id, directory: packIds.length === 1 ? 'pack' : `packs/${id}` }));
  const vscode = !options.noVscode;
  const scripts = projectScripts({ sites, browser, packs, vscode });
  const doc = projectCatalogue(sites, env, packs, browser, sourceRoot);
  const files = {
    'package.json': json({
      name,
      private: true,
      type: 'module',
      engines: { node: `^${MINIMUM_NODE}` },
      scripts,
      devDependencies: { paqvilo: toolkit },
      paqvilo: { scaffold: 1, vscode },
    }),
    'paqvilo.config.yml': String(doc),
    '.gitignore': await template('gitignore.template'),
    '.gitattributes': await template('gitattributes.template'),
    '.editorconfig': await template('editorconfig.template'),
    '.node-version': MINIMUM_NODE + '\n',
    'README.md': await template('README.md', {
      name,
      docs,
      version,
      node: MINIMUM_NODE,
      nodeMajor: MINIMUM_NODE.split('.')[0],
      editorStep: vscode
        ? 'Run `npm run editor:refresh` after configuration changes; inspect any script proposals and edited-file alternatives.'
        : 'Editor generation is disabled; use `npx --no-install paqvilo init --refresh-editor --workspace-only` if you want an ignored workspace file.',
    }),
    'AGENTS.md': await template('AGENTS.md', { name, docs }),
    'tools/bootstrap.mjs': await template('bootstrap.mjs.template'),
    'docs/configuration.md': await template('configuration.md', { docs }),
    'docs/configuration.example.yml': await template('configuration.example.yml'),
    'docs/data-lifecycle.md': await template('data-lifecycle.md', { docs }),
    'support/site.mjs': await template('support-site.mjs.template'),
    'tools/browser-reporter.mjs': await template('browser-reporter.mjs.template'),
    'docs/acceptance.md': await template('acceptance.md.template'),
    'tools/test-browser.mjs': await template('test-browser.mjs.template', {
      testRoots: JSON.stringify([...packs.map((pack) => `${pack.directory}/test-browser`), 'test-browser']),
    }),
    '.env.example':
      `# Personal settings; CLI > shell > .env > catalogue. Paths resolve from this catalogue.\n#PAQVILO_REPO=${sourceRoot}\n#PAQVILO_SITE=${sites[0]}\n#PAQVILO_ENV=${env}\n#PAQVILO_BROWSER=${browser}\n#PAQVILO_PROFILE=feature\n#PAQVILO_SCOPE=all\n#PAQVILO_BASELINE=HEAD\n#PAQVILO_PORTALS=all\n` +
      sites
        .map((site) =>
          /^[a-z0-9]+$/.test(site)
            ? `#PAQVILO_${site.toUpperCase()}_SOURCE=${sourceRoot}/${site}-portal\n#PAQVILO_${site.toUpperCase()}_ENV_${env.toUpperCase().replaceAll('-', '_')}=https://${site}-${env}.example.test\n`
            : `# Site ${site}: use paqvilo.config.local.yml for per-site overrides (environment variable site IDs support alphanumerics only).\n`,
        )
        .join(''),
    'docs/workflows.md': await template('workflows.md', {
      commands: Object.entries(scripts)
        .map(([script, command]) => `| \`npm run ${script}\` | \`${command}\` |`)
        .join('\n'),
    }),
  };
  if (packs.length) files['support/mirage.mjs'] = await template('support-mirage.mjs.template');
  else files['test/catalogue.test.mjs'] = await template('no-pack.test.mjs.template');
  for (const pack of packs) {
    files[`${pack.directory}/pack.mjs`] = await template('pack.mjs.template', { pack: pack.id });
    files[`${pack.directory}/README.md`] = await template('pack-README.md', {
      pack: pack.id,
      docs,
      project: packs.length === 1 ? '..' : '../..',
    });
    files[`${pack.directory}/test/pack.test.mjs`] = await template('pack.test.mjs.template', {
      pack: pack.id,
      support: packs.length === 1 ? '../../support/mirage.mjs' : '../../../support/mirage.mjs',
    });
    for (const folder of ['lib', 'generators', 'fixtures', 'acceptance', 'tools', 'test-browser'])
      files[`${pack.directory}/${folder}/.gitkeep`] = '';
  }
  for (const site of sites) files[`test-browser/fixtures/${site}/.gitkeep`] = '';
  files['test-browser/smoke.test.mjs'] = await template('smoke.test.mjs.template', {
    binding: packs.length
      ? "const { mirage } = await import('../support/mirage.mjs');"
      : "const { createSimulator } = await import('paqvilo/mirage');",
    factory: packs.length ? 'mirage.createSimulator' : 'createSimulator',
    sites: JSON.stringify(sites),
  });
  if (vscode) {
    // Relative initial paths keep scaffolds byte-identical across target folders.
    const webRoot = path.isAbsolute(sourceRoot)
      ? sourceRoot
      : '${workspaceFolder}/' + sourceRoot.replaceAll('\\', '/').replace(/^\.\//, '');
    Object.assign(files, editorFiles({ name, sites, browser, sourceRoot: webRoot, scripts }));
  }
  const report = await writeScaffold(directory, files, { intoExisting: options.intoExisting });
  const next = nextSteps(report, scripts, vscode);
  return {
    schemaVersion: 1,
    ok: true,
    ...report,
    ...(options.intoExisting
      ? {
          adoption: `Files were added without merging existing package/configuration. Run ${next.ready} to review integration diagnostics.`,
        }
      : {}),
    next: next.steps,
  };
}

/**
 * The next steps, run from the project folder. A generated script is named only when the project's package.json holds
 * it unchanged (an existing package.json is kept); otherwise its paqvilo command is spelled out, and a composite script
 * the project lacks is left out (init --ready reports it as missing).
 */
function nextSteps(report, scripts, vscode) {
  let kept = scripts;
  if (report.skipped.includes('package.json'))
    try {
      kept = JSON.parse(readFileSync(path.join(report.directory, 'package.json'), 'utf8')).scripts ?? {};
    } catch {
      kept = {};
    }
  const step = (name, command, extra = []) =>
    kept[name] === scripts[name]
      ? `npm run ${name}`
      : command && paqviloCommand(command, { extra, cwd: report.directory });
  const ready = step('check:project', ['init', '--ready']);
  const steps = [
    // tools/bootstrap.mjs runs only under npm run setup; without that script, the setup check alone.
    kept.setup === scripts.setup ? 'npm run setup' : step('check:setup', ['doctor', '--setup']),
    step('configure', ['setup'], ['--open']),
    // Editor refresh needs the scaffold's own package.json.
    vscode && step('editor:refresh'),
    step('check:scaffold', ['init', '--check']),
    ready,
    step('validate'),
    step('validate:configured'),
  ].filter(Boolean);
  return { ready, steps };
}
