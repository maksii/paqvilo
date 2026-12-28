// Invented sources, and watchers that report only what a test emits.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import chokidar from 'chokidar';
import { ownedFixture, makeTemporaryDirectory } from '../../mirage/testing/owned-fixture.mjs';

export const ENTITY = (label) =>
  `<Entity><Name>x_item</Name><EntityInfo><entity Name="x_item"><LocalizedNames><LocalizedName description="Item" languagecode="1033"/></LocalizedNames><EntitySetName>${label}</EntitySetName><PrimaryIdAttribute>x_itemid</PrimaryIdAttribute><attributes><attribute PhysicalName="x_itemid"><Name>x_itemid</Name><Type>primarykey</Type></attribute></attributes></entity></EntityInfo></Entity>`;
export const SOLUTION = (name) =>
  `<ImportExportXml><SolutionManifest><UniqueName>${name}</UniqueName><Version>1.0.0.0</Version></SolutionManifest></ImportExportXml>`;
const FILES = {
  'solutions/one/Other/Solution.xml': SOLUTION('InventedOne'),
  'solutions/one/Entities/x_item/Entity.xml': ENTITY('x_items'),
  'portal/website.yml': 'adx_websiteid: site\nadx_name: Invented',
  'portal/Home.webpage.yml': 'adx_webpageid: home\nadx_name: Home\nadx_partialurl: /\nadx_isroot: true',
};

/** A temporary project with an invented Solution and portal. */
export async function workspace(t, files = FILES) {
  const root = await fs.realpath(await makeTemporaryDirectory(path.join(os.tmpdir(), 'lost-event-')));
  ownedFixture(t).remove(() => fs.rm(root, { recursive: true, force: true }));
  const write = async (name, text) => {
    await fs.mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await fs.writeFile(path.join(root, name), text);
  };
  for (const [name, text] of Object.entries(files)) await write(name, text);
  return { root, write };
}

/** Replaces chokidar's watchers by ones that report nothing; `onWatch(watcher, roots)` decides when each is ready. */
export function silentWatchers(t, onWatch = (watcher) => watcher.emit('ready')) {
  const watchers = [];
  t.mock.method(chokidar, 'watch', (roots) => {
    const watcher = Object.assign(new EventEmitter(), { roots: [roots].flat(), close: async () => {} });
    watcher.add = () => watcher;
    watchers.push(watcher);
    queueMicrotask(() => onWatch(watcher, watchers));
    return watcher;
  });
  return watchers;
}
