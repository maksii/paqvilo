// @test-kind contract: Mirage's own notice about local table permissions, documented in mirage/docs/bootstrap-and-sources.md
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../server.mjs';
import { ownedFixture, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';
import { SCENARIO_HANG_GUARD_MS } from '../../test/helpers/bounded-command.mjs';

const guid = (n) => `00000000-0000-0000-0000-0000000000${n}`;
const ROLE = guid(70);
const permission = (name, id, right) =>
  `adx_entitypermissionid: ${guid(id)}\nadx_entityname: ${name}\nadx_entitylogicalname: x_item\nadx_scope: 756150000\n${right}: true\nadx_entitypermission_webrole:\n- ${ROLE}\n`;

test(
  'a table permission edited in the export is reported while the local copies apply',
  { timeout: SCENARIO_HANG_GUARD_MS },
  async (t) => {
    const dir = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-permission-copies-'));
    const owned = ownedFixture(t);
    owned.remove(() => fs.rm(dir, { recursive: true, force: true }));
    const write = async (name, text) => {
      await fs.mkdir(path.dirname(path.join(dir, name)), { recursive: true });
      await fs.writeFile(path.join(dir, name), text);
    };
    const file = (name) => `portal/table-permissions/${name}.tablepermission.yml`;
    await write('portal/website.yml', 'adx_websiteid: contoso\nadx_name: Contoso\n');
    await write(
      'portal/webrole.yml',
      `- adx_webroleid: ${ROLE}\n  adx_name: Anonymous Users\n  adx_anonymoususersrole: true\n`,
    );
    await write(file('Read'), permission('Read items', 80, 'adx_read'));
    await write(file('Old'), permission('Old rule', 81, 'adx_read'));
    const start = async () => {
      const app = await createSimulator({
        sourceDir: path.join(dir, 'portal'),
        stateFile: path.join(dir, 'state', 'state.json'),
        port: 0,
        watch: false,
      });
      owned.add(() => app.close());
      return app;
    };
    const finding = (app) => {
      const found = app.state().diagnostics.filter((entry) => entry.code === 'PERMISSION_COPIES_DIFFER');
      assert.ok(found.length <= 1);
      return found[0];
    };
    const operations = (app) => app.store.state.permissions.find((rule) => rule.id === guid(80)).operations;
    let app = await start();
    assert.equal(finding(app), undefined);

    await write(file('Read'), permission('Read items', 80, 'adx_create'));
    await fs.rm(path.join(dir, file('Old')));
    await write(file('New'), permission('New rule', 82, 'adx_read'));
    await app.reload();
    assert.deepEqual(operations(app), ['read']);
    const reported = finding(app);
    assert.equal(reported.count, 3);
    assert.match(reported.message, /changed: Read items; only local: Old rule; only in the export: New rule/);
    assert.match(
      app.state().diagnostics.find((entry) => entry.code === 'SOURCES_RELOADED').message,
      /local table permissions were kept/,
    );

    // A restart on the same state reports it again; the export as the source applies it and ends the notice.
    await app.close();
    app = await start();
    assert.equal(finding(app).count, 3);
    const response = await fetch(`${app.url}/_sim/api/config`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', 'x-sim-csrf': app.csrf },
      body: JSON.stringify({ permissionSource: 'exported' }),
    });
    assert.equal(response.status, 200, await response.text());
    assert.deepEqual(operations(app), ['create']);
    assert.equal(finding(app), undefined);
    await app.reload();
    assert.match(
      app.state().diagnostics.findLast((entry) => entry.code === 'SOURCES_RELOADED').message,
      /permission model were recompiled/,
    );
  },
);
