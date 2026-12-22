// @test-kind contract: the missing columns of model-driven views are reported per app as when each view is matched with each app on its own, reading each view and app once.
import test from 'node:test';
import assert from 'node:assert/strict';
import { viewColumnPrerequisites } from '../lib/model-driven/view-prerequisites.mjs';

const bare = (value) =>
  String(value ?? '')
    .replaceAll(/[{}]/g, '')
    .toLowerCase();

/** The rule read plainly: an app shows the views it declares of a table, or every view of a table it declares none of. */
function shows(app, view, views) {
  const declares = (candidate) =>
    (app.components ?? []).some((component) => component.type === 26 && bare(component.id) === bare(candidate.id));
  const ofTable = views.filter((candidate) => candidate.entity === view.entity && declares(candidate));
  if (ofTable.length && !ofTable.includes(view)) return false;
  const items = (app.navigation ?? []).flatMap((area) => area.groups.flatMap((group) => group.items));
  const tables = [
    ...(app.entities ?? []),
    ...(app.components ?? []).filter((component) => component.type === 1).map((component) => component.entity),
    ...items.map((item) => item.entity),
  ];
  return tables.filter(Boolean).some((table) => bare(table) === bare(view.entity));
}

const expected = ({ views, modelDrivenApps }) =>
  views.flatMap((view) =>
    modelDrivenApps
      .filter((app) => shows(app, view, views))
      .flatMap((app) =>
        view.fields
          .filter((field) => field.startsWith('x_absent'))
          .map((column) => ({
            app: app.uniqueName ?? app.id,
            table: view.entity,
            view: view.id,
            viewName: view.name,
            source: view.file ?? app.sourceFile ?? null,
            entity: bare(view.entity),
            column,
          })),
      ),
  );

const TABLES = ['x_item', 'x_order', 'X_Item'];
const picker = (seed) => {
  let state = seed + 1;
  return (values) => {
    state = (state * 48271) % 2147483647;
    return values[state % values.length];
  };
};

function variedMetadata(seed) {
  const pick = picker(seed);
  const view = (_, n) => ({
    // Two views may share an id, written with braces and in another case.
    id: pick([`v${n}`, `{V${n}}`, 'shared', '{SHARED}', undefined]),
    entity: pick(TABLES),
    name: `View ${n}`,
    file: pick([undefined, `views/${n}.xml`]),
    fields: pick([['x_name'], ['x_absent'], ['x_absent', 'x_name', 'x_absent2']]),
  });
  const component = () =>
    pick([
      { type: 26, id: `{V${pick([0, 1, 2, 3, 4, 5, 6, 7])}}` },
      { type: 26, id: pick(['shared', 'unknown', undefined]) },
      { type: 1, entity: pick(TABLES) },
      { type: 60, id: 'v1' },
    ]);
  const app = (_, n) => ({
    id: `app-${n}`,
    uniqueName: pick([undefined, `x_app${n}`]),
    sourceFile: pick([undefined, `apps/${n}.xml`]),
    entities: pick([undefined, [], [pick(TABLES)]]),
    components: pick([undefined, [], Array.from({ length: 4 }, component), Array.from({ length: 8 }, component)]),
    navigation: pick([undefined, [{ groups: [{ items: [{ entity: pick(TABLES) }, { url: '/home' }] }] }]]),
  });
  return {
    entities: { x_item: { fields: { x_name: {} } }, x_order: { fields: { x_name: {} } } },
    views: Array.from({ length: 8 }, view),
    modelDrivenApps: Array.from({ length: 4 }, app),
  };
}

test('every app and view reports the gaps of matching them one by one, in the same order', () => {
  let reported = 0;
  for (let seed = 0; seed < 500; seed++) {
    const metadata = variedMetadata(seed);
    const gaps = viewColumnPrerequisites({ metadata });
    assert.deepEqual(gaps, expected(metadata), `seed ${seed}`);
    reported += gaps.length;
  }
  assert.ok(reported > 1000, `${reported} gaps`);
});

test('the reads of view and component ids grow with the views and apps, not with their product', () => {
  const reads = (views, components) => {
    let count = 0;
    const counted = (id, rest) => ({
      ...rest,
      get id() {
        count++;
        return id;
      },
    });
    const metadata = {
      entities: { x_item: { fields: {} } },
      views: Array.from({ length: views }, (_, n) => counted(`v${n}`, { entity: 'x_item', fields: ['x_absent'] })),
      modelDrivenApps: [
        {
          uniqueName: 'x_app',
          entities: ['x_item'],
          components: Array.from({ length: components }, (_, n) => counted(`v${n}`, { type: 26 })),
        },
      ],
    };
    assert.equal(viewColumnPrerequisites({ metadata }).length, components);
    return count;
  };
  // Each view and component once for the app, and the id of each reported view.
  assert.equal(reads(300, 100), 300 + 100 + 100);
  assert.equal(reads(600, 100), 600 + 100 + 100);
});
