// @test-kind security+observation: rec-k4-1-expand-parent-paths and rec-k4-2-expanded-rows, recorded 2027-01-01 on a hosted standard Bootstrap 3 site and an enhanced Bootstrap 5 site, two runs each, signed in and not signed in: long Parent paths of the listed table and of a table in $expand
import test from 'node:test';
import assert from 'node:assert/strict';
import { CONTACT_PATHS, GLOBAL_PATHS, answerOf, openParentPathSite, rowId } from './support/parent-path-site.mjs';

const PIPELINES = {
  modeled: undefined,
  'native-classic': { odataPermissionQueryPipeline: 'native-classic', tablePermissionQueryPipeline: 'native-classic' },
};
const REFUSED = [501, '9004010D', '0x8006088a', '$filter clauses with more than 1 nested lookup are not supported.'];
const LEVELS = [...GLOBAL_PATHS, ...CONTACT_PATHS];
const EMPTY = 'g4',
  LONG = ['g5', 'c4'];
/** Whether a permitted visitor sees the row of a level: no row at the end of an empty path, and only their own below Contact. */
const sees = (level, row) => level !== EMPTY && (level.startsWith('g') || row === 'own');
const named = (level, row) => (sees(level, row) ? `${level} ${row}` : null);
const rowsOf = (level) => ['foreign', 'own'].filter((row) => sees(level, row)).map((row) => `${level} ${row}`);
const select = '$select=x_name';

for (const [pipeline, observed] of Object.entries(PIPELINES)) {
  test(`${pipeline}: $expand does not change whether a list answers, is empty or is refused`, async (t) => {
    const site = await openParentPathSite(t, { observed });
    for (const level of LEVELS) {
      const expands = [
        '',
        '&$expand=x_hub($select=x_name)',
        ...(level.endsWith('1') || LONG.includes(level) ? [] : ['&$expand=x_up($select=x_name)']),
      ];
      for (const expand of expands) {
        const answer = answerOf(await site.api(`x_${level}s?${select}${expand}`));
        if (LONG.includes(level)) assert.deepEqual(answer, REFUSED, level + expand);
        else
          assert.deepEqual(
            answer.map(([name]) => name),
            rowsOf(level),
            level + expand,
          );
      }
    }
  });

  test(`${pipeline}: an expanded table follows its own path, in a list and in a read by ID`, async (t) => {
    const site = await openParentPathSite(t, { observed });
    const read = async (route) => answerOf(await site.api(route));
    for (const level of LEVELS) {
      const lookup = `${select}&$expand=x_to${level}(${select})`,
        rows = `${select}&$expand=x_${level}_hub(${select})`;
      const reads = {
        [`x_holders?${lookup}`]: [
          ['holder empty', null],
          ['holder foreign', named(level, 'foreign')],
          ['holder own', named(level, 'own')],
        ],
        [`x_holders(${rowId('holder', 'own')})?${lookup}`]: ['holder own', named(level, 'own')],
        [`x_holders(${rowId('holder', 'foreign')})?${lookup}`]: ['holder foreign', named(level, 'foreign')],
        [`x_holders(${rowId('holder', 'empty')})?${lookup}`]: ['holder empty', null],
        [`x_hubs?${rows}`]: [
          ['hub empty', []],
          ['hub full', rowsOf(level)],
        ],
        [`x_hubs(${rowId('hub', 'full')})?${rows}`]: ['hub full', rowsOf(level)],
      };
      for (const [route, expected] of Object.entries(reads))
        assert.deepEqual(await read(route), LONG.includes(level) ? REFUSED : expected, route);
    }
    // One refused table fails the request, whatever else it expands.
    assert.deepEqual(await read(`x_holders?${select}&$expand=x_tog1(${select}),x_tog5(${select})`), REFUSED);
    const [refused] = await site.findings('PERMISSION_LIST_PATH_TOO_LONG');
    assert.match(refused.message, /cannot answer a request with \$expand of x_(g5|c4) for this visitor/);
    const [empty] = await site.findings('PERMISSION_LIST_PATH_EMPTY');
    assert.match(empty.message, /so the \$expand of x_g4 is empty for this visitor/);
  });

  test(`${pipeline}: without a sign-in the same paths count, and a table without Read is refused`, async (t) => {
    const site = await openParentPathSite(t, { observed, roles: ['Member', 'Anonymous Users'] });
    const read = async (route) => answerOf(await site.api(route, { signedIn: false }));
    const expand = (level) => `x_holders?${select}&$expand=x_to${level}(${select})`;
    assert.deepEqual(
      (await read(expand('g3'))).map(([, value]) => value),
      [null, 'g3 foreign', 'g3 own'],
    );
    assert.deepEqual(
      (await read(expand('g4'))).map(([, value]) => value),
      [null, null, null],
    );
    for (const level of LONG) assert.deepEqual(await read(expand(level)), REFUSED, level);
    const [status, code] = await read(expand('shut'));
    assert.deepEqual([status, code], [403, '90040120']);
  });

  test(`${pipeline}: a read by ID without a sign-in names the table of the row before the one in $expand`, async (t) => {
    const site = await openParentPathSite(t, { observed });
    const routes = {
      x_holder: `x_holders(${rowId('holder', 'own')})?${select}&$expand=x_tog1(${select})`,
      x_hub: `x_hubs(${rowId('hub', 'full')})?${select}&$expand=x_shut_hub(${select})`,
      x_g2: `x_g2s(${rowId('g2', 'own')})?${select}&$expand=x_up(${select})`,
    };
    for (const [table, route] of Object.entries(routes)) {
      const answer = answerOf(await site.api(route, { signedIn: false }));
      assert.deepEqual(answer, [403, '90040120', '90040120', `You don't have permission to read the ${table} table.`]);
    }
  });
}
