// @test-kind contract: launching a different checkout keeps Lense discovery, editing, maps and watcher events on that checkout.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter, once } from 'node:events';
import { createFixture } from './fixture.mjs';
import { loadConfig } from '../lense/config.mjs';
import { loadDevTargets } from '../lense/dev-targets.mjs';
import { ownedFixture } from '../mirage/testing/owned-fixture.mjs';
import { OverlaySession } from '../lense/session.mjs';
import { watchSources } from '../lense/dev-source-watch.mjs';
import { printSummary } from '../lense/dev-reports.mjs';
import { editSource } from '../lense/source-edit.mjs';
import map from '../lense/commands/map.mjs';
import resources from '../lense/commands/resources.mjs';
import { startAgentServer } from '../lense/agent-server.mjs';
import { listAgentSessions } from '../lense/commands/agent.mjs';

async function worktrees(t) {
  const fx = createFixture();
  ownedFixture(t).remove(() => fx.cleanup());
  const parent = path.dirname(fx.dir);
  const other = path.join(parent, 'stage site');
  fx.git('worktree', 'add', '-qb', 'stage-site', other, 'HEAD');
  const config = path.join(parent, 'paqvilo.config.yml');
  fs.writeFileSync(
    config,
    JSON.stringify({
      sourceRoot: fx.dir,
      agent: { enabled: true },
      sites: {
        sample: {
          source: '.',
          environments: { test: { url: 'http://127.0.0.1:1234', sourceProfile: 'stage' } },
          sourceProfiles: { stage: { portal: { branch: 'stage-site' } } },
        },
      },
    }),
  );
  fx.git('tag', 'deployed');
  fx.write('web-files/app.js', '// original changes');
  fs.writeFileSync(path.join(other, 'web-files/app.js'), '// stage changes');
  const base = await loadConfig({ config, 'source-profile': 'default' }, {});
  const { initial: selected } = await loadDevTargets({ config, baseline: 'deployed' }, {});
  assert.equal(selected.sourceDir, other);
  assert.equal(selected.sourceSelection.portal.dirty, true);
  assert.equal(base.sourceDir, fx.dir);
  return { fx, base, selected };
}

test('reports and local agent identify the running worktree separately from its comparison baseline', async (t) => {
  const { base, selected } = await worktrees(t);
  const logs = [];
  t.mock.method(console, 'log', (line) => logs.push(line));
  const json = async (command, cfg) => {
    assert.equal(await command(cfg, { json: true }), 0);
    return JSON.parse(logs.pop());
  };
  const original = await json(map, base);
  const stage = await json(map, selected);
  assert.equal(stage.source, selected.sourceDir);
  assert.notEqual(original.writesFiles[0], stage.writesFiles[0]);
  assert.equal(JSON.parse(fs.readFileSync(original.writesFiles[0], 'utf8')).source, base.sourceDir);
  assert.deepEqual(stage.sourceSelection, selected.sourceSelection);
  const inventory = await json(resources, selected);
  assert.deepEqual(inventory.sourceSelection, selected.sourceSelection);
  assert.equal(inventory.baseline.requested, 'deployed');
  const app = inventory.resources.find((row) => row.relativePath === 'web-files/app.js');
  assert.equal(app.path, path.join(selected.sourceDir, app.relativePath));
  const session = await OverlaySession.create(selected);
  printSummary(session);
  assert.match(logs.join('\n'), /stage-site.*dirty/);
  assert.match(logs.join('\n'), /next launch/);
  const context = Object.assign(new EventEmitter(), { pages: () => [] });
  const agent = await startAgentServer({ session, context });
  ownedFixture(t).add(() => agent.close());
  const { sessions } = await listAgentSessions(base.stateDir);
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].sourceDir, selected.sourceDir);
  assert.equal(sessions[0].sourceProfile, 'stage');
});

// @test-kind contract+security: refreshing a selected worktree must isolate writes and keep Git filters disabled.
test('watching and editing a selected source does not touch a sibling worktree with the same portal paths', async (t) => {
  const { fx, selected } = await worktrees(t);
  fs.writeFileSync(path.join(selected.sourceDir, '.gitattributes'), 'web-files/app.js filter=fixture\n');
  fx.git('config', 'filter.fixture.clean', 'echo unsafe > ran-filter; cat');
  const session = await OverlaySession.create(selected);
  const watcher = watchSources(session, { pages: () => [] }, { reload: false, log: () => {} });
  ownedFixture(t).add(() => watcher.close());
  await watcher.ready;
  const source = session.model.inlineSources.find((row) => row.kind === 'page-js' && row.rel.includes('About'));
  const original = fx.read(source.rel);
  const refreshed = once(session, 'refreshed');
  editSource(source, (text) => text + '\n// stage edit');
  const [event] = await refreshed;
  assert.deepEqual(event.files, [path.join(selected.sourceDir, source.rel)]);
  assert.ok(session.changedFiles.has(source.file));
  assert.equal(session.baseline.spec, 'deployed');
  assert.equal(fx.read(source.rel), original);
  assert.equal(fx.read('web-files/app.js'), '// original changes');
  assert.equal(fs.existsSync(path.join(selected.sourceDir, 'ran-filter')), false);
});
