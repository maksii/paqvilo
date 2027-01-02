// An invented site for views that join other tables: a list, an entityview, subgrids and a form of x_ref, whose rows point
// at rows of tables with other permissions. A reader is the visitor Ada of the account Contoso.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../../server.mjs';
import { makeTemporaryDirectory, ownedFixture } from '../../testing/owned-fixture.mjs';
import { rowsDatasetControl, writeFixtureFiles } from './pcf-fixture-files.mjs';
import { readSolutionAssetEntries } from '../../lib/dataverse-solution-assets.mjs';

export const id = (tail) => `00000000-0000-4000-8000-0000000000${tail}`;
export const VISITOR = id('0c');
export const WEBSITE = id('99');
export const ROLE = id('98');
const VISITORS_ROLE = 'c0000000-0000-4000-8000-000000000001';
const text = { dataverseType: 'nvarchar', label: 'Name' };
const lookup = (target) => ({ dataverseType: 'lookup', targets: [target] });
const ref = (tail, logical) => ({ id: id(tail), logical_name: logical });
const toOne = (entity, from) => ({ entity, from, to: `${entity}id`, many: false });
export const grant = (key, entity, scope, extra = {}) => ({
  id: key,
  entity,
  scope,
  roles: ['Member'],
  operations: ['read'],
  ...extra,
});
export const contactGrant = (key, entity) => grant(key, entity, 'contact', { field: 'x_visitor' });

/** The joined tables: Contact scope, Account scope and no permission. Each holds X1, X2 (the visitor's) and X3. */
export const JOINED = ['x_case', 'x_acct', 'x_none'];
const rows = [
  ['X1', true],
  ['X2', true],
  ['X3', false],
];
const rowId = (table, index) => `${JOINED.indexOf(table) + 2}${index + 1}`;

function initial() {
  const mapping = (logicalName, fields, relationships = {}) => ({
    logicalName,
    entitySet: `${logicalName}s`,
    idColumn: `${logicalName}id`,
    nameColumn: 'x_name',
    fields: { x_name: text, ...fields },
    relationships,
  });
  const visitorColumns = { x_visitor: lookup('contact'), x_account: lookup('account'), x_item: lookup('x_item') };
  const intersect = { entity: 'x_item_ref', from: 'x_itemid', to: 'x_refid' };
  return {
    version: 1,
    settings: { permissionMode: 'enforce' },
    permissions: [
      grant('item', 'x_item', 'global', { operations: ['read', 'update', 'create'] }),
      grant('ref', 'x_ref', 'global'),
      contactGrant('case', 'x_case'),
      grant('acct', 'x_acct', 'account', { field: 'x_account' }),
    ],
    mappings: {
      contact: { entitySet: 'contacts', idColumn: 'contactid', nameColumn: 'fullname', fields: { fullname: text } },
      account: { entitySet: 'accounts', idColumn: 'accountid', nameColumn: 'name', fields: { name: text } },
      x_item: mapping(
        'x_item',
        { x_pick: lookup('x_ref') },
        {
          x_pick: toOne('x_ref', 'x_pick'),
          x_item_refs: { entity: 'x_ref', from: 'x_itemid', to: 'x_item', many: true },
          x_item_linked: { entity: 'x_ref', from: 'x_itemid', to: 'x_refid', many: true, intersect },
          x_item_cases: { entity: 'x_case', from: 'x_itemid', to: 'x_item', many: true },
        },
      ),
      x_ref: mapping(
        'x_ref',
        {
          x_item: lookup('x_item'),
          x_visitor: lookup('contact'),
          ...Object.fromEntries(JOINED.map((table) => [table, lookup(table)])),
        },
        Object.fromEntries([...JOINED, 'x_item'].map((table) => [table, toOne(table, table)])),
      ),
      x_item_ref: { entitySet: 'x_item_refset', idColumn: 'x_item_refid', isIntersect: true, fields: {} },
      ...Object.fromEntries(
        JOINED.map((table) => [table, mapping(table, visitorColumns, { x_item: toOne('x_item', 'x_item') })]),
      ),
    },
    tables: {
      contact: [
        { contactid: VISITOR, fullname: 'Ada', statecode: 0, parentcustomerid: ref('0a', 'account') },
        { contactid: id('0d'), fullname: 'Ben', statecode: 0, parentcustomerid: ref('0b', 'account') },
      ],
      account: [
        { accountid: id('0a'), name: 'Contoso' },
        { accountid: id('0b'), name: 'Fabrikam' },
      ],
      x_item: [{ x_itemid: id('11'), x_name: 'I1' }],
      // F1 points at the visitor's row X1 of every table, F2 at the foreign row X3, F3 at none.
      x_ref: [
        ['F1', 0],
        ['F2', 2],
        ['F3', null],
      ].map(([x_name, target], index) => ({
        x_refid: id(`e${index + 1}`),
        x_name,
        x_item: ref('11', 'x_item'),
        x_visitor: ref(index === 1 ? '0d' : '0c', 'contact'),
        ...(target == null ? {} : Object.fromEntries(JOINED.map((table) => [table, ref(rowId(table, target), table)]))),
      })),
      x_item_ref: [1, 2, 3].map((n) => ({ x_item_refid: id(`f${n}`), x_itemid: id('11'), x_refid: id(`e${n}`) })),
      ...Object.fromEntries(
        JOINED.map((table) => [
          table,
          rows.map(([x_name, own], index) => ({
            [`${table}id`]: id(rowId(table, index)),
            x_name,
            x_item: ref('11', 'x_item'),
            x_visitor: ref(own ? '0c' : '0d', 'contact'),
            x_account: ref(own ? '0a' : '0b', 'account'),
          })),
        ]),
      ),
    },
  };
}

const NAME = '<attribute name="x_name"/>';
export const join = (table, type = 'outer', body = NAME, alias = 'j') =>
  `<link-entity name="${table}" from="${table}id" to="${table}" alias="${alias}" link-type="${type}">${body}</link-entity>`;
export const isNamed = (value) => `<filter><condition attribute="x_name" operator="eq" value="${value}"/></filter>`;
/** A view of `root` with this body; `columns` are the cells of its layout. */
export const view = (body, { root = 'x_ref', columns = ['x_name', 'j.x_name'] } = {}) => ({
  root,
  columns,
  fetchXml: `<fetch><entity name="${root}"><attribute name="${root}id"/>${NAME}<order attribute="x_name"/>${body}</entity></fetch>`,
});

const attribute = (name, type) =>
  `<attribute PhysicalName="${name}"><Name>${name}</Name><LogicalName>${name}</LogicalName><Type>${type}</Type><displaynames><displayname description="${name}" languagecode="1033"/></displaynames></attribute>`;
const entity = (name, columns = '') =>
  `<Entity><Name>${name}</Name><EntityInfo><entity><attributes>${attribute(`${name}id`, 'primarykey')}${attribute('x_name', 'nvarchar')}${columns}</attributes></entity></EntityInfo></Entity>`;
// The dataset code component as the grid control of x_ref.
const datasetHost = () => ({
  'solution/Entities/x_ref/Entity.xml': entity(
    'x_ref',
    JOINED.map((table) => attribute(table, 'lookup')).join(''),
  ).replace(
    '</Entity>',
    '<CustomControlDefaultConfigs><CustomControlDefaultConfig><CustomControlDefaultConfigXml><customControl name="tst_Synthetic.Rows" formFactor="0"/></CustomControlDefaultConfigXml></CustomControlDefaultConfig></CustomControlDefaultConfigs></Entity>',
  ),
  ...rowsDatasetControl("ComponentFramework.registerControl('Synthetic.Rows',class{});"),
});
const viewId = (index) => `a0000000-0000-4000-8000-0000000000${10 + index}`;
const formId = 'b0000000-0000-4000-8000-000000000001';
const layout = (cells) => [
  { name: 'tab', columns: [{ sections: [{ name: 'section', rows: cells.map((cell) => [cell]) }] }] },
];

/**
 * A running site with a list page and an entityview page for each view of `views`, a page with an edit form of x_item that
 * has a subgrid for each entry of `subgrids` ({ view, relationship }), and pages with an insert form of x_item and an
 * advanced form whose step inserts one. All forms
 * have a lookup dialog with the view `lookupView`. A
 * subgrid with `associate: true` has the dialog that associates rows, with the same view.
 * `list` has more lines of the list records, `liquid` the source of more pages by name, `files` more source files. With
 * `codeComponent` the lists show an invented dataset code component in place of the grid. With `anonymous` the visitor is
 * not signed in. `dataModel` declares the data model of the site.
 */
export async function joinedViewSite(
  t,
  {
    views = {},
    subgrids = {},
    lookupView,
    observed,
    edit,
    list = '',
    codeComponent = false,
    enhanced = false,
    anonymous = false,
    dataModel,
    liquid = {},
    files: more = {},
  } = {},
) {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-joined-views-'));
  ownedFixture(t).remove(() => fs.rm(directory, { recursive: true, force: true }));
  const page = (key, source) => ({
    [`portal/${key}.webpage.yml`]: `adx_webpageid: ${key}\nadx_name: ${key}\nadx_partialurl: ${key}\nadx_parentpageid: home\nadx_pagetemplateid: ${key}`,
    [`portal/${key}.pagetemplate.yml`]: `adx_pagetemplateid: ${key}\nadx_webtemplateid: ${key}\nadx_usewebsiteheaderandfooter: false`,
    [`portal/${key}.webtemplate.yml`]: `adx_webtemplateid: ${key}\nadx_name: ${key}`,
    [`portal/${key}.webtemplate.source.html`]: source,
  });
  const files = {
    'portal/website.yml': `adx_websiteid: ${WEBSITE}\nadx_name: Contoso\nadx_enhancedauthorization: ${enhanced ? 3 : 0}`,
    'portal/webrole.yml':
      `- adx_webroleid: ${ROLE}\n  adx_name: Member` +
      (anonymous
        ? `\n- adx_webroleid: ${VISITORS_ROLE}\n  adx_name: Anonymous Users\n  adx_anonymoususersrole: true`
        : ''),
    'portal/Home.webpage.yml': 'adx_webpageid: home\nadx_name: Home\nadx_partialurl: /\nadx_isroot: true',
    'portal/sitesetting.yml': ['x_ref', ...JOINED]
      .flatMap((table) => [
        `- adx_name: Webapi/${table}/enabled\n  adx_value: 'true'`,
        `- adx_name: Webapi/${table}/fields\n  adx_value: '${table}id,x_name'`,
      ])
      .join('\n'),
    'portal/Item.basicform.yml': `adx_entityformid: item\nadx_name: Item\nadx_entityname: x_item\nadx_mode: 100000001`,
    'portal/Ref.basicform.yml': `adx_entityformid: ref\nadx_name: Ref\nadx_entityname: x_ref\nadx_mode: 100000001`,
    ...page('item', '{% entityform name: "Item" %}'),
    ...page('ref', '{% entityform name: "Ref" %}'),
    'portal/New.basicform.yml': `adx_entityformid: new\nadx_name: New\nadx_entityname: x_item\nadx_mode: 100000000`,
    ...page('new', '{% entityform name: "New" %}'),
    'portal/wizard.advancedform.yml':
      'adx_webformid: wizard\nadx_name: wizard\nadx_startstep: one\nadx_authenticationrequired: false',
    'portal/one.advancedformstep.yml':
      'adx_webformstepid: one\nadx_name: one\nadx_webform: wizard\nadx_type: 100000001\nadx_mode: 100000000\nadx_targetentitylogicalname: x_item',
    ...page('wizard', '{% webform name: "wizard" %}'),
    'solution/Other/Solution.xml':
      '<ImportExportXml><SolutionManifest><UniqueName>Synthetic</UniqueName><Version>1.0.0.0</Version></SolutionManifest></ImportExportXml>',
    'solution/Entities/x_ref/Entity.xml': entity('x_ref', JOINED.map((table) => attribute(table, 'lookup')).join('')),
    ...Object.fromEntries(
      ['x_item', ...JOINED].map((table) => [`solution/Entities/${table}/Entity.xml`, entity(table)]),
    ),
  };
  for (const [key, source] of Object.entries(liquid)) Object.assign(files, page(key, source));
  if (codeComponent) Object.assign(files, datasetHost());
  const associate = JSON.stringify({ ViewActions: [{ Type: 'CrmEntityFormView-AssociateAction' }] });
  for (const [key, subgrid] of Object.entries(subgrids))
    if (subgrid.associate)
      files[`portal/${key}.basicform.basicformmetadata.yml`] =
        `adx_entityform: item\nadx_subgrid_name: ${key}\nadx_subgrid_settings: ${JSON.stringify(associate)}`;
  Object.entries(views).forEach(([key, { root, columns, fetchXml }], index) => {
    const saved = viewId(index);
    files[`solution/Entities/${root}/SavedQueries/${saved}.xml`] =
      `<savedquery><savedqueryid>${saved}</savedqueryid><querytype>0</querytype><LocalizedNames><LocalizedName description="${key}" languagecode="1033"/></LocalizedNames><fetchxml>${fetchXml}</fetchxml><layoutxml><grid><row>${columns.map((name) => `<cell name="${name}" width="100"/>`).join('')}</row></grid></layoutxml></savedquery>`;
    files[`portal/${key}.list.yml`] =
      `adx_entitylistid: list-${key}\nadx_name: ${key}\nadx_entityname: ${root}\nadx_view: ${saved}\nadx_searchenabled: true\nadx_iscodecomponent: ${codeComponent}\n${list}`;
    Object.assign(
      files,
      page(`${key}-list`, `{% assign key = '${key}' %}{% entitylist key: key %}{% endentitylist %}`),
      page(
        `${key}-view`,
        `{% entityview id: '${saved}' %}{% for r in entityview.records %}{{ r.x_name }}{% if r['j.x_name'] %}/{{ r['j.x_name'] }}{% endif %};{% endfor %}{{ entityview.total_records }}{% endentityview %}`,
      ),
    );
  });
  await writeFixtureFiles(directory, { ...files, ...more });
  const state = initial();
  const picker = lookupView
    ? [
        {
          name: 'x_pick',
          label: 'Pick',
          type: 'lookup',
          lookupTargets: [lookupView.root],
          lookupView: {
            id: viewId(80),
            entity: lookupView.root,
            fetchXml: lookupView.fetchXml,
            fields: lookupView.columns.map((name) => ({ name })),
          },
        },
      ]
    : [];
  state.simulator = {
    permissionSource: 'configured',
    contactRoles: [{ contactId: VISITOR, roleId: ROLE }],
    componentSchemas: {
      item: {
        entity: 'x_item',
        mode: 100000001,
        fields: [{ name: 'x_name', label: 'Name' }, ...picker],
        layout: layout([
          { name: 'x_name' },
          ...(lookupView ? [{ name: 'x_pick' }] : []),
          ...Object.entries(subgrids).map(([key, { view: listed, relationship }]) => ({
            id: key,
            type: 'subgrid',
            relationship,
            entity: listed.root,
            searchEnabled: true,
            fields: listed.columns.map((name) => ({ name })),
            fetchXml: listed.fetchXml,
          })),
        ]),
      },
      new: {
        entity: 'x_item',
        mode: 100000000,
        fields: [{ name: 'x_name', label: 'Name' }, ...picker],
        layout: layout([{ name: 'x_name' }, ...picker.map(({ name }) => ({ name }))]),
      },
      wizard: {
        initialStepId: 'one',
        steps: [
          {
            stepId: 'one',
            nextStepId: null,
            entity: 'x_item',
            title: 'One',
            mode: 100000000,
            fields: [{ name: 'x_name', label: 'Name' }, ...picker],
            layout: layout([{ name: 'x_name' }, ...picker.map(({ name }) => ({ name }))]),
          },
        ],
      },
      ref: {
        entity: 'x_ref',
        mode: 100000001,
        fields: [
          { name: 'x_name', label: 'Name' },
          ...JOINED.map((table) => ({ name: table, label: table, type: 'lookup', lookupTargets: [table] })),
        ],
        layout: layout([
          { name: 'x_name' },
          ...JOINED.map((table) => ({ name: table })),
          {
            id: 'Quick',
            type: 'quickform',
            lookup: 'x_case',
            entity: 'x_case',
            schema: {
              formId,
              formName: 'Case',
              fields: [{ name: 'x_name', label: 'Name' }],
              layout: layout([{ name: 'x_name' }]),
            },
          },
        ]),
      },
    },
  };
  edit?.(state);
  const app = await createSimulator({
    sourceDir: path.join(directory, 'portal'),
    solutionRoots: [path.join(directory, 'solution')],
    dataModel,
    port: 0,
    watch: false,
    ...(observed ? { observed: { evidence: 'Invented site of joined views', ...observed } } : {}),
    initial: state,
  });
  ownedFixture(t).add(() => app.close());
  /** The queries of the store, as the site sends them to Dataverse. */
  const sent = [];
  app.store.setPluginPipeline(
    (context) => {
      if (context.stage === 10) sent.push(context.query.query);
    },
    (context) => context.operation === 'retrievemultiple',
  );
  // A visitor who is not signed in keeps the cookie of the first page: an export is served only to who started it.
  const cookie = anonymous
    ? (await fetch(`${app.url}/`)).headers
        .getSetCookie()
        .map((entry) => entry.split(';')[0])
        .join('; ')
    : app.signIn(VISITOR, { roles: ['Member'] }).cookieHeader;
  const open = async (route) => {
    const response = await fetch(app.url + route, { headers: { cookie } });
    const type = response.headers.get('content-type'),
      text = await response.text();
    // Without the line end that the site adds to a page of a bare web template.
    return { status: response.status, type, body: type?.startsWith('text/html') ? text.replace(/\r\n$/, '') : text };
  };
  const get = async (route) => {
    const { status, body } = await open(route);
    return { status, body };
  };
  const layoutsOf = (html, selector) => {
    const start = html.indexOf(selector);
    assert.ok(start >= 0, `the page renders ${selector}`);
    return JSON.parse(Buffer.from(/data-view-layouts="([^"]*)"/.exec(html.slice(start))[1], 'base64').toString('utf8'));
  };
  const data = async (service, secure, request) => {
    sent.length = 0;
    const response = await fetch(`${app.url}/_services/${service}/${WEBSITE}`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json', __RequestVerificationToken: app.portalToken },
      body: JSON.stringify({ base64SecureConfiguration: secure, page: 1, pageSize: 10, ...request }),
    });
    // A view that the portal cannot read answers with the page of the web server.
    const json = response.headers.get('content-type')?.includes('json');
    const body = json ? await response.json() : await response.text();
    const attributeOf = (record, name) => record.Attributes.find((entry) => entry.Name === name)?.DisplayValue;
    return {
      status: response.status,
      body,
      rows: body.Records?.map((record) =>
        [attributeOf(record, 'x_name'), attributeOf(record, 'j.x_name')].filter(Boolean).join('/'),
      ),
      count: body.ItemCount,
      sent: sent.at(-1),
    };
  };
  const gridLayouts = async (key, subgrid) =>
    subgrid
      ? layoutsOf((await get(`/item/?id=${id('11')}`)).body, `id="${key}"`)
      : layoutsOf((await get(`/${key}-list/`)).body, 'class="entity-grid');
  return {
    app,
    get,
    /** The answer of an address with its content type. */
    open,
    sent,
    /** The data request of a list, with search, sortExpression, page and pageSize as the grid sends them. */
    async list(key, request = {}) {
      const [layoutOfView] = layoutsOf((await get(`/${key}-list/`)).body, 'class="entity-grid');
      return data('entity-grid-data.json', layoutOfView.Base64SecureConfiguration, request);
    },
    /** The data request of the dataset code component of a list: the list's data request with the members it posts. */
    async component(key, request = {}) {
      const { body } = await get(`/${key}-list/`);
      const start = body.indexOf('__paqviloPcf.mount(') + '__paqviloPcf.mount('.length;
      const [binding] = JSON.parse(body.slice(start, body.indexOf(', document.currentScript', start))).datasets;
      return data('entity-grid-data.json', binding.secure, { sortExpression: '', pcfFilter: '', ...request });
    },
    /** The text of the CSV download of a list, or of a subgrid, or the answer that refuses it. */
    async download(key, { subgrid = false, viewName = key } = {}) {
      const [layoutOfView] = await gridLayouts(key, subgrid);
      const { columns: names } = subgrid ? subgrids[key].view : views[key];
      const columns = names.map((LogicalName) => ({ LogicalName, Name: LogicalName, Type: 0 }));
      const { status, body } = await data('download-as-csv', layoutOfView.Base64SecureConfiguration, {
        columns,
        viewName,
      });
      if (!body.sessionKey) return { status, body };
      return (await get(`/_services/download-as-csv/${WEBSITE}?key=${body.sessionKey}`)).body;
    },
    /** The Excel download of a list, or of a subgrid, with the columns of its grid: the answer that starts it and the first sheet as XML. */
    async excel(key, { subgrid = false } = {}) {
      const [layoutOfView] = await gridLayouts(key, subgrid);
      const started = await data('download-as-excel', layoutOfView.Base64SecureConfiguration, {
        columns: layoutOfView.Columns,
        viewName: key,
        pageSize: 1,
      });
      const address = `${app.url}/_services/download-as-excel/${WEBSITE}?key=${started.body.sessionKey}`;
      const file = await fetch(address, { headers: { cookie } });
      const entries = readSolutionAssetEntries(Buffer.from(await file.arrayBuffer()));
      const sheet = entries.find(({ name }) => name === 'xl/worksheets/sheet1.xml').data.toString('utf8');
      return { body: started.body, sent: started.sent, sheet };
    },
    async subgrid(key, request = {}) {
      const [layoutOfView] = layoutsOf((await get(`/item/?id=${id('11')}`)).body, `id="${key}"`);
      return data('entity-subgrid-data.json', layoutOfView.Base64SecureConfiguration, request);
    },
    /** The data request of the dialog that associates rows, with the configuration of the dialog's own grid. */
    async associateDialog(key, request = {}) {
      const { body } = await get(`/item/?id=${id('11')}`);
      const [layoutOfView] = layoutsOf(body.slice(body.indexOf(`id="${key}"`)), 'entity-grid associate-lookup');
      return data('entity-subgrid-data.json', layoutOfView.Base64SecureConfiguration, request);
    },
    /** The data request of the lookup dialog of the form at `address`, else of the basic form that inserts. */
    async lookupDialog(request = {}, { address = '/new/' } = {}) {
      const [layoutOfView] = layoutsOf((await get(address)).body, 'id="x_pick_lookupmodal"');
      return data('entity-lookup-grid-data.json', layoutOfView.Base64SecureConfiguration, request);
    },
    /** The rows and the count of the page with an entityview. */
    async entityview(key) {
      sent.length = 0;
      const { body } = await get(`/${key}-view/`);
      const parts = body.trim().split(';');
      return { rows: parts.slice(0, -1), count: Number(parts.at(-1)), sent: sent.at(-1) };
    },
    async findings(code) {
      const listed = await (await fetch(`${app.url}/_sim/api/diagnostics`)).json();
      return (listed.diagnostics ?? listed).filter((entry) => entry.code === code);
    },
  };
}
