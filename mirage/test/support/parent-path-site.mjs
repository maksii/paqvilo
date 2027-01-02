// An invented site whose tables are read over Parent paths of growing length. g1 has a Global permission and each of g2 to g5
// a Parent one below the table before it; c1 to c4 are the same below a Contact permission. Every table has a row of the
// visitor ("own") and one of another contact ("foreign"). x_holder has a lookup to each table, x_hub a collection of its rows.
import { contact, grant, id, openPathSite, ref } from './permission-path-site.mjs';

export const GLOBAL_PATHS = ['g1', 'g2', 'g3', 'g4', 'g5'];
export const CONTACT_PATHS = ['c1', 'c2', 'c3', 'c4'];
const LEVELS = [...GLOBAL_PATHS, ...CONTACT_PATHS];
const TARGETS = [...LEVELS, 'shut'];
const ROWS = ['own', 'foreign'];
const above = (level) => (level.endsWith('1') ? null : `${level[0]}${Number(level[1]) - 1}`);
const tail = (level, row) => `${(TARGETS.indexOf(level) + 2).toString(16)}${row + 1}`;
const toOne = (table, from) => ({ entity: `x_${table}`, from, to: `x_${table}id`, many: false });
const hubRows = (level) => ({ entity: `x_${level}`, from: 'x_hubid', to: 'x_hub', many: true });
const byName = (names, value) => Object.fromEntries(names.map(value));
const KEYS = {
  holder: { own: id('e1'), foreign: id('e2'), empty: id('e3') },
  hub: { full: id('f1'), empty: id('f2') },
};
/** The ID of a row by table and name. */
export const rowId = (table, name) => KEYS[table]?.[name] ?? id(tail(table, ROWS.indexOf(name)));

/** Starts the site for a visitor with the role Member; visitors who are not signed in hold the permissions of `roles` too. */
export function openParentPathSite(t, { roles = ['Member'], observed, edit } = {}) {
  const mapping = (table, relationships) => ({
    entitySet: `x_${table}s`,
    idColumn: `x_${table}id`,
    nameColumn: 'x_name',
    relationships,
  });
  const level = (name) => ({
    x_hub: toOne('hub', 'x_hub'),
    ...(above(name) && { x_up: toOne(above(name), 'x_up') }),
  });
  const held = (key, entity, scope, extra) => grant(key, entity, scope, { roles, ...extra });
  const ofLevel = (name) => {
    const parent = above(name);
    if (parent)
      return held(name, `x_${name}`, 'parent', { parentPermissionId: parent, relationship: toOne(parent, 'x_up') });
    return name === 'g1' ? held(name, 'x_g1', 'global') : held(name, 'x_c1', 'contact', { field: 'x_person' });
  };
  const state = {
    mappings: {
      contact: { entitySet: 'contacts', idColumn: 'contactid' },
      x_hub: mapping(
        'hub',
        byName(TARGETS, (name) => [`x_${name}_hub`, hubRows(name)]),
      ),
      x_holder: mapping(
        'holder',
        byName(TARGETS, (name) => [`x_to${name}`, toOne(name, `x_to${name}`)]),
      ),
      ...byName(TARGETS, (name) => [`x_${name}`, mapping(name, level(name))]),
    },
    tables: {
      contact: [{ contactid: contact.id }, { contactid: id('0d') }],
      x_hub: ['full', 'empty'].map((name) => ({ x_hubid: KEYS.hub[name], x_name: `hub ${name}` })),
      x_holder: ['own', 'foreign', 'empty'].map((name, row) => ({
        x_holderid: KEYS.holder[name],
        x_name: `holder ${name}`,
        ...(name !== 'empty' && byName(TARGETS, (target) => [`x_to${target}`, ref(tail(target, row), `x_${target}`)])),
      })),
      ...byName(TARGETS, (name) => [
        `x_${name}`,
        ROWS.map((row, index) => ({
          [`x_${name}id`]: id(tail(name, index)),
          x_name: `${name} ${row}`,
          x_hub: ref('f1', 'x_hub'),
          ...(above(name) && { x_up: ref(tail(above(name), index), `x_${above(name)}`) }),
          ...(name === 'c1' && { x_person: ref(index ? '0d' : '0c', 'contact') }),
        })),
      ]),
    },
    permissions: [held('hub', 'x_hub', 'global'), held('holder', 'x_holder', 'global'), ...LEVELS.map(ofLevel)],
  };
  edit?.(state, { held, toOne });
  const columns = {
    x_hub: ['x_hubid', 'x_name', ...TARGETS.map((name) => `x_${name}_hub`)].join(),
    x_holder: ['x_holderid', 'x_name', ...TARGETS.map((name) => `x_to${name}`)].join(),
    ...byName(TARGETS, (name) => [`x_${name}`, `x_${name}id,x_name,x_hub,x_up`]),
  };
  const files = {
    'webrole.yml': `adx_webroleid: ${id('98')}\nadx_name: Anonymous Users\nadx_anonymoususersrole: true`,
    'innererror.sitesetting.yml': 'adx_name: Webapi/error/innererror\nadx_value: true',
  };
  return openPathSite(t, state, { columns, observed, files });
}

const shown = (row) => {
  const nameOf = (value) =>
    Array.isArray(value) ? value.map((item) => item.x_name).toSorted() : (value?.x_name ?? null);
  const expanded = Object.entries(row).filter(
    ([key, value]) => !key.includes('@') && (value === null || typeof value === 'object'),
  );
  return [row.x_name, ...expanded.map(([, value]) => nameOf(value))];
};
/** The rows of an answer by name, each with the names of its expanded rows; a refusal as its status, code and inner error. */
export function answerOf({ status, body }) {
  if (body.error) return [status, body.error.code, body.error.innererror.code, body.error.innererror.message];
  return body.value ? body.value.map(shown).toSorted((a, b) => a[0].localeCompare(b[0])) : shown(body);
}
