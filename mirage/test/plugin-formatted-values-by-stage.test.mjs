// @test-kind observation: recorded 2026-12-22, two runs: the FormattedValues, reference names and DateTime kinds a CLR plug-in reads on its Target and entity images at each stage
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DataStore } from '../lib/data.mjs';
import { pluginCatalogue, runPluginPhase } from '../lib/exported-plugins.mjs';
import { closeClrHostPool, dispatchSdkCall, prepareClrRuntime } from '../lib/plugin-clr.mjs';
import { makeTemporaryDirectory, ownedFixture } from '../testing/owned-fixture.mjs';
import { CLR_SKIP, clrSdk, compileClr } from './fixtures/clr-sdk.mjs';
import { ORDINARY_CLR_TIMEOUT_MS } from './fixtures/clr-budget.mjs';

const CALLER = '10000000-0000-0000-0000-000000000001';
const ID = '20000000-0000-0000-0000-000000000001';
const STEP = '30000000-0000-0000-0000-000000000001';
const fields = {
  x_name: { dataverseType: 'nvarchar' },
  x_flag: { dataverseType: 'bit' },
  x_hue: { dataverseType: 'picklist', options: [{ value: 1, label: 'Red' }] },
  x_amount: { dataverseType: 'money', precision: 2 },
  x_count: { dataverseType: 'int' },
  x_seen: { dataverseType: 'datetime', dateTimeBehavior: 'UserLocal' },
  x_day: { dataverseType: 'datetime', dateTimeBehavior: 'DateOnly' },
  x_parent: { dataverseType: 'lookup', targets: ['x_item'] },
  statecode: { dataverseType: 'state', options: [{ value: 0, label: 'Active' }] },
};
const VALUES = {
  x_name: 'Item',
  x_flag: true,
  x_hue: 1,
  x_amount: 3.5,
  x_count: 7,
  x_seen: '2026-03-04T15:06:00Z',
  x_day: '2026-03-04',
  x_parent: CALLER,
  statecode: 0,
};
const FORMATTED = [
  'statecode=Active',
  'x_amount=€3.50',
  'x_count=7',
  'x_day=2026-03-04T00:00:00',
  'x_flag=Yes',
  'x_hue=Red',
  'x_seen=2026-03-04T15:06:00+00:00',
];
// Throws what it reads: the formatted values in key order, the name of x_parent and the kinds of the two dates.
const SOURCE = `using System;using System.Linq;using Microsoft.Xrm.Sdk;
namespace Invented {public sealed class Reader:IPlugin {public void Execute(IServiceProvider services){
var c=(IPluginExecutionContext)services.GetService(typeof(IPluginExecutionContext));
var e=c.PostEntityImages.Count>0?c.PostEntityImages["after"]:(Entity)c.InputParameters["Target"];
var formatted=string.Join("|",e.FormattedValues.OrderBy(p=>p.Key,StringComparer.Ordinal).Select(p=>p.Key+"="+p.Value));
var parent=e.GetAttributeValue<EntityReference>("x_parent");
throw new InvalidPluginExecutionException("READ "+formatted+" # "+(parent==null?"absent":parent.Name??"null")+" # "+e.GetAttributeValue<DateTime>("x_seen").Kind+" # "+e.GetAttributeValue<DateTime>("x_day").Kind);}}}`;

test('a Target and an image carry formatted values by stage and message', { skip: CLR_SKIP }, async (t) => {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-formatted-stages-'));
  ownedFixture(t).remove(() => fs.rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const sdk = clrSdk();
  const source = path.join(root, 'Reader.cs');
  const assembly = path.join(root, 'Reader.dll');
  await fs.writeFile(source, SOURCE);
  compileClr(source, assembly, { references: [sdk] });
  const serviceProfile = {
    userId: CALLER,
    evidence: 'Invented formatted values',
    grants: [{ entity: 'x_item', operations: ['create', 'read', 'update'] }],
  };
  const runtime = await prepareClrRuntime({
    trust: 'execute-local-assembly',
    root,
    assembly: path.basename(assembly),
    typeName: 'Invented.Reader',
    sdkRoot: path.dirname(sdk),
    sdkAssembly: path.basename(sdk),
    cacheRoot: path.join(root, 'cache'),
    persistentHost: true,
    context: { initiatingUserId: CALLER, organizationId: CALLER, businessUnitId: CALLER },
    serviceProfile,
    timeoutMs: ORDINARY_CLR_TIMEOUT_MS,
  });
  // One host runs every read of the test; it ends before its folder goes.
  ownedFixture(t).add(() => closeClrHostPool({ runtime }));

  async function read(message, stage, { values = VALUES, image = false } = {}) {
    const step = {
      id: STEP,
      name: `${message} ${stage}`,
      enabled: true,
      typeName: runtime.descriptor.typeName,
      assemblyId: 'invented-reader',
      entity: 'x_item',
      message,
      stage,
      rank: 1,
      mode: 0,
      supportedDeployment: 0,
      filteringAttributes: [],
      images: image ? [{ alias: 'after', name: 'after', type: 1, attributes: Object.keys(fields) }] : [],
    };
    const runtimes = new Map([[STEP, runtime]]);
    const items = pluginCatalogue({
      plugins: { steps: [step] },
      runtimes,
      overrides: { [`plugin-step:${STEP}`]: { mode: 'clr' } },
    });
    const store = new DataStore({
      state: {
        version: 1,
        mappings: {
          x_item: { entitySet: 'x_items', idColumn: 'x_itemid', nameColumn: 'x_name', ownership: 'UserOwned', fields },
        },
        tables: {
          x_item: [
            { x_itemid: CALLER, x_name: 'Parent' },
            { ...VALUES, x_itemid: ID, x_hue: null },
          ].slice(0, message === 'Create' ? 1 : 2),
        },
        permissions: [],
        plugins: [],
        settings: { permissionMode: 'permissive', currencySymbol: '€' },
      },
    });
    store.setPluginPipeline((context) => runPluginPhase({ ...context, store, items, runtimes }));
    const attributes = {
      ...values,
      x_hue: { $type: 'OptionSetValue', value: values.x_hue },
      statecode: { $type: 'OptionSetValue', value: 0 },
      x_amount: { $type: 'Money', value: '3.5' },
      x_seen: { $type: 'DateTime', value: values.x_seen },
      x_day: { $type: 'DateTime', value: `${values.x_day}T00:00:00` },
      x_parent: { $type: 'EntityReference', logicalName: 'x_item', id: values.x_parent },
    };
    const target = {
      $type: 'Entity',
      logicalName: 'x_item',
      id: ID,
      attributes,
      formattedValues: { x_flag: 'Sent', x_name: 'Sent' },
    };
    const outcome = await store
      .transact(() =>
        dispatchSdkCall({
          store,
          profile: serviceProfile,
          message: { method: message, userId: null, arguments: [target] },
        }),
      )
      .then(
        () => 'the step did not run',
        (error) => error.message,
      );
    return /READ (.*)$/s.exec(outcome)?.[1].split(' # ') ?? outcome;
  }

  const created = { formatted: FORMATTED.join('|'), parent: 'null' };
  for (const [message, stage, options, expected] of [
    ['Create', 10, {}, { ...created, formatted: '' }],
    ['Create', 20, {}, created],
    ['Create', 40, {}, created],
    ['Update', 10, {}, { ...created, formatted: '' }],
    ['Update', 20, {}, { ...created, formatted: '' }],
    ['Update', 40, {}, { ...created, formatted: '' }],
    [
      'Update',
      40,
      { image: true },
      { formatted: [...FORMATTED, 'x_parent=Parent'].sort().join('|'), parent: 'Parent' },
    ],
  ])
    await t.test(`${message} at stage ${stage}${options.image ? ', its image' : ''}`, async () => {
      assert.deepEqual(await read(message, stage, options), [
        expected.formatted,
        expected.parent,
        'Utc',
        'Unspecified',
      ]);
    });
});
