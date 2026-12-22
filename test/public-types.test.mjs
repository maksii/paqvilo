// @test-kind contract: the type declarations of every public entry point match its exports, its accepted options and the members of its objects
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ownedFixture } from '../mirage/testing/owned-fixture.mjs';
import { ITEM_ENTITY } from '../mirage/test/support/simulation-pack-fixture.mjs';
import { acceptedNames, CALLS, emptyFolder, failureOf } from './public-calls.mjs';
import { withoutToolkitEnvironment } from './fixture.mjs';
import { tsc } from './tsc.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const FLAGS = ['--noEmit', '--strict', '--target', 'es2022', '--module', 'nodenext', '--moduleResolution', 'nodenext'];
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const entries = Object.keys(pkg.exports)
  .filter((subpath) => subpath !== './package.json' && !subpath.includes('*'))
  .map((subpath) => pkg.name + subpath.slice(1));

/** Type-checks a module that imports the package as an installed consumer does. Returns what tsc printed. */
async function check(t, source) {
  const dir = await emptyFolder(t);
  fs.mkdirSync(path.join(dir, 'node_modules'));
  fs.symlinkSync(root, path.join(dir, 'node_modules', pkg.name), 'junction');
  fs.writeFileSync(path.join(dir, 'package.json'), '{ "type": "module" }');
  fs.writeFileSync(path.join(dir, 'consumer.mts'), source);
  return tsc([...FLAGS, '--skipLibCheck', 'consumer.mts'], { cwd: dir });
}

// A failed comparison prints the names of one side that the other one does not have.
const COMPARE = `
type Missing<Real, Declared> = [Exclude<Real, Declared>] extends [never] ? true : { withoutDeclaration: Exclude<Real, Declared> };
type Invented<Real, Declared> = [Exclude<Declared, Real>] extends [never] ? true : { onlyDeclared: Exclude<Declared, Real> };
type Keys<T> = T extends unknown ? keyof T : never;
type Required<T> = { [K in keyof T]-?: undefined extends T[K] ? never : K }[keyof T];
type Untyped<M> = { [K in keyof M]: 0 extends 1 & M[K] ? K : never }[keyof M];
`;
const union = (names) => names.map((name) => JSON.stringify(name)).join(' | ') || 'never';

async function exportNames() {
  const names = {};
  for (const entry of entries) names[entry] = Object.keys(await import(entry));
  return names;
}
const exportChecks = (names) =>
  Object.entries(names)
    .map(
      ([entry, exported], index) => `import * as m${index} from '${entry}';
export const missing${index}: Missing<${union(exported)}, keyof typeof m${index}> = true;
export const invented${index}: Invented<${union(exported)}, keyof typeof m${index}> = true;
export const untyped${index}: [Untyped<typeof m${index}>] extends [never] ? true : Untyped<typeof m${index}> = true;`,
    )
    .join('\n');

test('every export of every entry point has a type declaration, and every declared value is exported', async (t) => {
  const { status, output } = await check(t, COMPARE + exportChecks(await exportNames()));
  assert.equal(status, 0, output);
});

test('an export without a declaration fails the check and is named', async (t) => {
  const names = await exportNames();
  names['paqvilo/mirage'] = [...names['paqvilo/mirage'].filter((name) => name !== 'preflight'), 'inventedExport'];
  const { status, output } = await check(t, COMPARE + exportChecks(names));
  assert.notEqual(status, 0);
  assert.match(output, /withoutDeclaration: "inventedExport"/);
  assert.match(output, /onlyDeclared: "preflight"/);
});

/** The declared type of the options argument of a call, written as in the refusal of an unknown option. */
function optionsType(module, call) {
  const [, constructed, name, list] = /^(new )?(\w+)\((.*)\)$/.exec(call);
  const names = list.split(', ');
  const index = ['resolution', 'options'].map((option) => names.indexOf(option)).find((found) => found !== -1);
  const parameters = constructed ? 'ConstructorParameters' : 'Parameters';
  return `Keys<NonNullable<${parameters}<typeof ${module}.${name}>[${index ?? names.length - 1}]>>`;
}

for (const [entry, calls] of Object.entries(CALLS))
  test(`the declared options of ${entry} are the accepted ones`, async (t) => {
    const api = await import(entry);
    const dir = await emptyFolder(t);
    const lines = [`import * as api from '${entry}';`];
    for (const [call, run] of Object.entries(calls)) {
      const accepted = union(acceptedNames((await failureOf(() => run(api, { __typo: true }, dir))).message));
      const declared = optionsType('api', call);
      lines.push(
        `// ${call}`,
        `export const missing${lines.length}: { '${call}': Missing<${accepted}, ${declared}> } = { '${call}': true };`,
        `export const invented${lines.length}: { '${call}': Invented<${accepted}, ${declared}> } = { '${call}': true };`,
      );
    }
    const { status, output } = await check(t, [COMPARE, ...lines].join('\n'));
    assert.equal(status, 0, output);
  });

/** One runtime of each kind, without a portal export of a real site. */
async function runtimes(t) {
  withoutToolkitEnvironment(t);
  const { createMirageContext, createSimulator } = await import('paqvilo/mirage');
  const dir = await emptyFolder(t);
  const write = (name, text) => {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), text);
  };
  write('portal/website.yml', 'adx_name: Contoso\nadx_websiteid: 11111111-1111-4111-8111-111111111111\n');
  write(
    'portal/web-pages/home/Home.webpage.yml',
    'adx_name: Home\nadx_partialurl: /\nadx_webpageid: 11111111-2222-4222-8222-222222222222\n',
  );
  write('solution/Entities/x_item/Entity.xml', ITEM_ENTITY);
  const start = async (options) => {
    const sim = await createSimulator({ watch: false, ...options });
    ownedFixture(t).add(() => sim.close());
    return sim;
  };
  return {
    portal: await start({ sourceDir: path.join(dir, 'portal') }),
    standalone: await start({ runtime: { kind: 'dataverse-api' }, solutionRoots: [path.join(dir, 'solution')] }),
    context: await createMirageContext(),
  };
}

test('the declared members of the runtimes, sessions and clients are the real ones', async (t) => {
  const { portal, standalone, context } = await runtimes(t);
  const { connectRuntime, createPortalSession } = await import('paqvilo/mirage/testing');
  const runtime = await connectRuntime({ origin: portal.url });
  const session = await createPortalSession({ origin: portal.url });
  ownedFixture(t).add(() => session.close());
  const objects = [
    ['Mirage.PowerPagesSimulator', portal],
    ['Mirage.StandaloneSimulator', standalone],
    ['Mirage.MirageContext', context],
    ['Mirage.TraceMethods', portal.trace],
    ['Mirage.SessionDescription', portal.signIn('invented', { roles: [] }).identity],
    ['Testing.RuntimeClient', runtime],
    ['Testing.RemoteTraceMethods', runtime.trace],
    ['Testing.PortalSession', session],
  ];
  const lines = objects.flatMap(([type, value], index) => {
    const real = union(Object.keys(value));
    // An index signature would accept every name: only the members that are written down count.
    const keys = `keyof { [K in keyof ${type} as string extends K ? never : K]: true }`;
    return [
      `export const missing${index}: { '${type}': Missing<${type === 'Mirage.SessionDescription' ? 'never' : real}, ${keys}> } = { '${type}': true };`,
      `export const invented${index}: { '${type}': Invented<${real}, ${keys} & Required<${type}>> } = { '${type}': true };`,
    ];
  });
  const { status, output } = await check(
    t,
    [
      "import type * as Mirage from 'paqvilo/mirage';",
      "import type * as Testing from 'paqvilo/mirage/testing';",
      COMPARE,
      ...lines,
    ].join('\n'),
  );
  assert.equal(status, 0, output);
});

test('the declared members of the public classes exist', async (t) => {
  const { DataStore } = await import('paqvilo/mirage');
  const { AssetCache } = await import('paqvilo/mirage/acceptance');
  const { DataverseClient } = await import('paqvilo/dataverse');
  const dir = await emptyFolder(t);
  const instances = {
    DataStore: new DataStore(),
    AssetCache: new AssetCache({ directory: path.join(dir, 'assets') }),
    DataverseClient: new DataverseClient({ environmentUrl: 'https://contoso.crm4.dynamics.com', token: () => 'x' }),
  };
  const lines = Object.entries(instances).map(([type, value]) => {
    const real = union([...Object.keys(value), ...Object.getOwnPropertyNames(Object.getPrototypeOf(value))]);
    return `export const invented${type}: { ${type}: Invented<${real}, Required<${type}>> } = { ${type}: true };`;
  });
  const { status, output } = await check(
    t,
    [
      "import type { DataStore } from 'paqvilo/mirage';",
      "import type { AssetCache } from 'paqvilo/mirage/acceptance';",
      "import type { DataverseClient } from 'paqvilo/dataverse';",
      COMPARE,
      ...lines,
    ].join('\n'),
  );
  assert.equal(status, 0, output);
});

test('a strict consumer compiles without implicit any, and a misspelt option does not', () => {
  const { status, output } = tsc([...FLAGS, '--skipLibCheck', 'test/fixtures/public-types-consumer.mts'], {
    cwd: root,
  });
  assert.equal(status, 0, output);
});

// `skipLibCheck` hides an error inside a declaration file, and turns a type it cannot resolve into any.
test('the declaration files themselves have no error', () => {
  const files = entries.map((entry) => pkg.exports[`.${entry.slice(pkg.name.length)}`].types.slice('./'.length));
  const { output } = tsc([...FLAGS, ...files], { cwd: root });
  // Declarations of dependencies need type packages that this repository does not install.
  const own = output.split(/\r?\n/).filter((line) => /error TS/.test(line) && !/(?:^|\/)node_modules\//.test(line));
  assert.deepEqual(own, []);
});

// @test-kind tooling: the member tables of docs/public-api.md and the runtimes cannot drift apart
test('the guide lists every member of the runtimes and of a context', async (t) => {
  const { portal, standalone, context } = await runtimes(t);
  const guide = fs.readFileSync(path.join(root, 'docs/public-api.md'), 'utf8').split(/\r?\n/);
  const section = (title) => {
    const start = guide.indexOf(title);
    assert.notEqual(start, -1, title);
    const end = guide.findIndex((line, index) => index > start && line.startsWith('#'));
    return guide.slice(start + 1, end === -1 ? undefined : end);
  };
  const members = (lines) =>
    lines
      .filter((line) => /^\| `/.test(line))
      .flatMap((line) => [...line.split('|')[1].matchAll(/`(\w+)/g)].map((match) => match[1]));
  // Present only with the option that the table names.
  const conditional = ['additionalPortals', 'selectedPluginBuilds'];
  const all = new Set([...Object.keys(portal), ...Object.keys(standalone), ...conditional]);
  const rows = section('## The simulator object');
  assert.deepEqual(members(rows).sort(), [...all].sort());
  const of = (host) =>
    members(rows.filter((line) => new RegExp(`\\| (?:both|${host}) +\\|`).test(line))).filter(
      (name) => !conditional.includes(name),
    );
  assert.deepEqual(of('Power Pages').sort(), Object.keys(portal).sort());
  assert.deepEqual(of('standalone').sort(), Object.keys(standalone).sort());
  const bound = section('## Bind project packs once').join('\n');
  for (const name of Object.keys(context)) assert.ok(bound.includes(`\`${name}\``), `the guide names context.${name}`);
});
