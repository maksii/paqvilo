// @test-kind contract: an import registers what a Solution source registers (mirage/docs/dataverse-plugins.md); the recorded parts are tagged on their tests
// The plug-in registrations that ImportSolution reads from a Solution archive: assemblies, types, steps and images as rows,
// and steps that run. Invented schema, assemblies and identities only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { zipOf } from '../lib/zip-writer.mjs';
import { makeTemporaryDirectory, ownedFixture, removeFixtureDirectory } from '../testing/owned-fixture.mjs';
import { buildAssembly } from './clr-assembly-fixture.mjs';
import { CLR_SKIP, clrSdk, compileClr } from './fixtures/clr-sdk.mjs';
import { TABLE, id, organization } from './support/solution-organization.mjs';

const ASSEMBLY = id('a1');
const STAMP = id('a2');
const STEP = id('a3');
const NAME = 'Contoso.Boxes';
const FILE = `PluginAssemblies/ContosoBoxes-${ASSEMBLY.toUpperCase()}/ContosoBoxes.dll`;
const REGISTRATIONS = ['pluginassembly', 'plugintype', 'sdkmessageprocessingstep', 'sdkmessageprocessingstepimage'];
const TYPES = [[STAMP, 'Stamp']];

const assemblyXml = ({ types = TYPES, isolation = 2, version = '1.0.0.0' } = {}) =>
  `<PluginAssembly FullName="${NAME}, Version=${version}, Culture=neutral, PublicKeyToken=null" PluginAssemblyId="${ASSEMBLY}" CustomizationLevel="1"><IsolationMode>${isolation}</IsolationMode><SourceType>0</SourceType><FileName>/${FILE}</FileName><PluginTypes>${types
    .map(
      ([type, name]) =>
        `<PluginType AssemblyQualifiedName="${NAME}.${name}, ${NAME}, Version=${version}, Culture=neutral, PublicKeyToken=null" PluginTypeId="${type}" Name="${NAME}.${name}"><FriendlyName>${name}</FriendlyName></PluginType>`,
    )
    .join('')}</PluginTypes></PluginAssembly>`;
const IMAGE =
  '<SdkMessageProcessingStepImages><SdkMessageProcessingStepImage><Name>Before</Name><EntityAlias>before</EntityAlias><ImageType>0</ImageType><MessagePropertyName>Target</MessagePropertyName><Attributes>xx_name</Attributes></SdkMessageProcessingStepImage></SdkMessageProcessingStepImages>';
const stepXml = ({
  step = STEP,
  type = STAMP,
  message = 'Create',
  entity = 'xx_box',
  stage = 20,
  rank = 1,
  more = '',
} = {}) =>
  `<SdkMessageProcessingStep Name="${message} of a box" SdkMessageProcessingStepId="{${step}}"><SdkMessageName>${message}</SdkMessageName><PluginTypeId>${type}</PluginTypeId>${entity ? `<PrimaryEntity>${entity}</PrimaryEntity>` : ''}<Stage>${stage}</Stage><Rank>${rank}</Rank><Mode>0</Mode><SupportedDeployment>0</SupportedDeployment><Configuration>words</Configuration>${more}</SdkMessageProcessingStep>`;

/** A Solution archive with the assembly bytes `dll` and the registrations. */
function archive({
  dll,
  assembly = assemblyXml(),
  steps = [stepXml()],
  files = {},
  name = 'ContosoBoxes',
  managed = 0,
} = {}) {
  const manifest = `<ImportExportXml><SolutionManifest><UniqueName>${name}</UniqueName><Version>1.0.0.0</Version><Managed>${managed}</Managed><Publisher><UniqueName>contoso</UniqueName><CustomizationPrefix>xx</CustomizationPrefix></Publisher><RootComponents><RootComponent type="91" id="{${ASSEMBLY}}" behavior="0" /></RootComponents></SolutionManifest></ImportExportXml>`;
  const customizations = `<ImportExportXml><SolutionPluginAssemblies>${assembly}</SolutionPluginAssemblies><SdkMessageProcessingSteps>${steps.join('')}</SdkMessageProcessingSteps></ImportExportXml>`;
  return zipOf(
    Object.entries({
      '[Content_Types].xml': '<Types />',
      'solution.xml': manifest,
      'customizations.xml': customizations,
      ...(dll ? { [FILE]: dll } : {}),
      ...files,
    }).map(([file, data]) => ({ name: file, data: Buffer.from(data) })),
  );
}

const imageOf = (names, version) =>
  buildAssembly({
    ...{ name: NAME, version, typeRefs: ['System.Object', 'Microsoft.Xrm.Sdk.IPlugin'] },
    typeDefs: names.map((name) => ({
      ...{ full: `${NAME}.${name}`, base: 'System.Object', interfaces: ['Microsoft.Xrm.Sdk.IPlugin'] },
    })),
  });

const importing = ({ call }, zip, status = 204, more = {}) =>
  call(
    'POST',
    'ImportSolution',
    {
      ...{ CustomizationFile: zip.toString('base64'), OverwriteUnmanagedCustomizations: false },
      ...{ PublishWorkflows: true, ImportJobId: randomUUID(), ...more },
    },
    status,
  );
const registered = ({ sim }) =>
  Object.fromEntries(
    REGISTRATIONS.map((logical) => [
      logical,
      sim.store
        .tableRows(logical)
        // The stamps say when an import wrote the row, and the note of a source is how it finds a changed column.
        .map(({ createdon: _on, modifiedon: _changed, versionnumber: _version, __simSource: _source, ...row }) => row),
    ]),
  );

/** An organization with the table xx_box and nothing imported. */
async function target(t, options) {
  const org = await organization(t, [], options);
  await org.call('POST', 'EntityDefinitions', TABLE);
  return org;
}

test('an import registers the rows that a source with the same files registers', async (t) => {
  const update = stepXml({ step: id('a4'), message: 'Update', more: IMAGE });
  const zip = archive({ dll: imageOf(['Stamp']), steps: [stepXml(), update] });
  const imported = await target(t);
  await importing(imported, zip);
  const source = await organization(t, [zip]);
  // An import marks its rows as managed or not. The plug-in rows of a source have no such mark, as its web resources have
  // none: Web API answers null for it, so it is checked for the import alone.
  const rows = registered(imported);
  const unmarked = Object.entries(rows).map(([logical, list]) => [
    logical,
    list.map(({ ismanaged, ...row }) => {
      assert.equal(ismanaged, false, logical);
      return row;
    }),
  ]);
  assert.deepEqual(Object.fromEntries(unmarked), registered(source));
  const { pluginassembly, plugintype, sdkmessageprocessingstep, sdkmessageprocessingstepimage } = rows;
  assert.equal(pluginassembly[0].content, imageOf(['Stamp']).toString('base64'));
  assert.deepEqual([plugintype[0].typename, plugintype[0].plugintypeexportkey], [`${NAME}.Stamp`, STAMP]);
  assert.equal(sdkmessageprocessingstep.length, 2);
  assert.equal(sdkmessageprocessingstepimage[0].sdkmessageprocessingstepid, id('a4'));

  // They are read through the Web API with their lookups, and the assembly and its steps are members of the Solution.
  const row = await imported.call(
    'GET',
    `sdkmessageprocessingsteps(${STEP})?$expand=plugintypeid($select=typename),sdkmessageid($select=name),sdkmessagefilterid($select=primaryobjecttypecode)`,
    undefined,
    200,
  );
  assert.deepEqual(
    [row.plugintypeid.typename, row.sdkmessageid.name, row.sdkmessagefilterid.primaryobjecttypecode, row.configuration],
    [`${NAME}.Stamp`, 'Create', 'xx_box', 'words'],
  );
  const { value } = await imported.call('GET', "solutions?$filter=uniquename eq 'ContosoBoxes'", undefined, 200);
  assert.deepEqual((await imported.members(value[0].solutionid)).toSorted(), [
    `91 ${ASSEMBLY}`,
    `92 ${STEP}`,
    `92 ${id('a4')}`,
  ]);
});

test('the message and the filter of an imported step come with it', async (t) => {
  const org = await target(t);
  const steps = [stepXml({ message: 'xx_Unpack', stage: 40 })];
  await importing(org, archive({ dll: imageOf(['Stamp']), steps }));
  const check = async (from) => {
    const row = await from.call(
      'GET',
      `sdkmessageprocessingsteps(${STEP})?$expand=sdkmessageid($select=name),sdkmessagefilterid($select=primaryobjecttypecode)`,
      undefined,
      200,
    );
    assert.deepEqual([row.sdkmessageid.name, row.sdkmessagefilterid.primaryobjecttypecode], ['xx_Unpack', 'xx_box']);
  };
  await check(org);
  await org.sim.close();
  await check(await organization(t, [], { dir: org.dir }));
});

test('a step of a table that the organization lacks runs for no table', async (t) => {
  const org = await target(t);
  await importing(org, archive({ dll: imageOf(['Stamp']), steps: [stepXml({ entity: 'xx_missing' })] }));
  // A new table writes the filters again, and one of a table that is not there goes. The assembly holds no code, so a step
  // that ran would refuse the create.
  await org.call('POST', 'EntityDefinitions', { ...TABLE, SchemaName: 'xx_other' });
  await org.call('POST', 'xx_boxes', { xx_name: 'Crate' });
  assert.equal((await org.call('GET', 'xx_boxes?$select=xx_name', undefined, 200)).value.length, 1);
});

const SOURCE = `using System; using Microsoft.Xrm.Sdk;
[assembly: System.Reflection.AssemblyVersion("1.0.0.0")]
namespace ${NAME} {
  public sealed class Stamp : IPlugin {
    private readonly string words;
    public Stamp(string unsecure) { words = unsecure; }
    public void Execute(IServiceProvider services) {
      var context = (IPluginExecutionContext)services.GetService(typeof(IPluginExecutionContext));
      ((Entity)context.InputParameters["Target"])["xx_name"] = words;
    }
  }
}`;
async function compiled(t) {
  const dir = await makeTemporaryDirectory(path.join(os.tmpdir(), 'solution-import-plugins-'));
  ownedFixture(t).remove(() => removeFixtureDirectory(dir));
  await fs.writeFile(path.join(dir, 'Boxes.cs'), SOURCE);
  const out = path.join(dir, `${NAME}.dll`);
  compileClr(path.join(dir, 'Boxes.cs'), out, { references: [clrSdk()] });
  return fs.readFile(out);
}
const nameAfterCreate = async ({ call }) => {
  await call('POST', 'xx_boxes', { xx_boxid: id('c1'), xx_name: 'typed' });
  return (await call('GET', `xx_boxes(${id('c1')})?$select=xx_name`, undefined, 200)).xx_name;
};

// @test-kind observation: recorded on a hosted environment: the steps of an imported unmanaged Solution run the code of its assembly
test('an imported step runs, also after a restart', { skip: CLR_SKIP }, async (t) => {
  const zip = archive({ dll: await compiled(t) });
  const org = await target(t);
  await importing(org, zip);
  assert.equal(await nameAfterCreate(org), 'words');
  await org.call('DELETE', `xx_boxes(${id('c1')})`);
  await org.sim.close();
  assert.equal(await nameAfterCreate(await organization(t, [], { dir: org.dir })), 'words');
});

test('uploadedAssemblies placeholder keeps an imported step from running', { skip: CLR_SKIP }, async (t) => {
  const org = await target(t, { uploadedAssemblies: 'placeholder' });
  await importing(org, archive({ dll: await compiled(t) }));
  assert.equal(await nameAfterCreate(org), 'typed');
});

// @test-kind contract: an import refuses what an upload refuses; the answers were recorded for an upload, not for an import
test('an import refuses an assembly that an upload refuses, and leaves nothing', async (t) => {
  const org = await target(t);
  const dll = imageOf(['Stamp']);
  const large = Buffer.concat([dll, Buffer.alloc(16 * 1024 * 1024)]);
  const refused = {
    'the isolation None': [archive({ dll, assembly: assemblyXml({ isolation: 1 }) }), 403, '0x80040256'],
    'the isolation External': [archive({ dll, assembly: assemblyXml({ isolation: 3 }) }), 400, '0x8004417D'],
    'more than 16 MB': [archive({ dll: large }), 400, '0x8004418f'],
  };
  for (const [label, [zip, status, code]] of Object.entries(refused)) {
    const { error } = await importing(org, zip, status);
    assert.equal(error.code.toLowerCase(), code.toLowerCase(), label);
    assert.deepEqual(Object.values(registered(org)).flat(), [], label);
    const { value } = await org.call('GET', "solutions?$filter=uniquename eq 'ContosoBoxes'", undefined, 200);
    assert.deepEqual(value, [], label);
  }
});

test('a custom API of a later import needs the row of its plug-in type', async (t) => {
  const org = await target(t);
  await importing(org, archive({ dll: imageOf(['Stamp']), steps: [] }));
  const files = {
    'customapis/xx_Do/customapi.xml': `<customapi uniquename="xx_Do"><plugintypeid><plugintypeexportkey>${STAMP}</plugintypeexportkey></plugintypeid></customapi>`,
  };
  const later = archive({ name: 'ContosoLater', assembly: '', steps: [], files });
  await importing(org, later);
  await org.call('DELETE', `plugintypes(${STAMP})`);
  const { error } = await importing(org, later, 400);
  assert.equal(error.code, '0x80040216');
});

// @test-kind observation: recorded on a hosted environment (2026-12-24, two runs; a managed import with false in one run): PublishWorkflows decides the state of each step in the file, also of a present step of an unmanaged import
test('PublishWorkflows decides the state of every step of an import', async (t) => {
  for (const managed of [0, 1]) {
    const zip = archive({ dll: imageOf(['Stamp']), managed });
    for (const PublishWorkflows of [false, true]) {
      const org = await target(t);
      const state = async () => {
        const row = await org.call('GET', `sdkmessageprocessingsteps(${STEP})`, undefined, 200);
        return [row.statecode, row.statuscode];
      };
      const [expected, other] = PublishWorkflows
        ? [
            [0, 1],
            [1, 2],
          ]
        : [
            [1, 2],
            [0, 1],
          ];
      await importing(org, zip, 204, { PublishWorkflows });
      assert.deepEqual(await state(), expected, `managed ${managed}: a new step`);
      if (managed) continue;
      const [statecode, statuscode] = other;
      await org.call('PATCH', `sdkmessageprocessingsteps(${STEP})`, { statecode, statuscode });
      await importing(org, zip, 204, { PublishWorkflows });
      assert.deepEqual(await state(), expected, 'a present step');
    }
  }
});

test('a step that a source holds too keeps the state of an import over a reload and a restart, until its source changes it', async (t) => {
  const dll = imageOf(['Stamp']);
  const file = (state, rank) =>
    archive({ dll, steps: [stepXml({ rank, more: state === null ? '' : `<StateCode>${state}</StateCode>` })] });
  for (const [first, PublishWorkflows, imported] of [
    [null, false, 1],
    [1, true, 0],
  ]) {
    const source = file(first);
    let org = await organization(t, [source]);
    const check = async (when, statecode, rank = 1) => {
      const [row] = org.sim.store.tableRows('sdkmessageprocessingstep');
      const { items } = await (await fetch(`${org.sim.url}/_sim/api/operations`)).json();
      const { enabled } = items.find((item) => item.id === STEP);
      assert.deepEqual([row.statecode, row.rank, enabled], [statecode, rank, statecode === 0], when);
    };
    const reload = async (zip) => {
      await fs.writeFile(path.join(org.dir, 'source-0.zip'), zip);
      await org.sim.reload();
    };
    await check('before the import', first ?? 0);
    await org.call('POST', 'EntityDefinitions', TABLE);
    await importing(org, source, 204, { PublishWorkflows });
    await check('after the import', imported);
    await reload(source);
    await check('after a reload', imported);
    await org.sim.close();
    org = await organization(t, [source], { dir: org.dir });
    await check('after a restart', imported);
    await reload(file(first, 5));
    await check('the source has another rank', imported, 5);
    await reload(file(imported, 5));
    await reload(file(first, 5));
    await check('the source has another state', first ?? 0, 5);
  }
});
