import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../../server.mjs';
import { makeTemporaryDirectory, ownedFixture } from '../../testing/owned-fixture.mjs';

/** A site whose home page holds the timeline of one order, on a basic form or on a step of a multistep form. */
export const [CONTACT, SITE, ORDER, FORM, STEP, WIZARD, SECOND_ORDER, SECOND_FORM] = [1, 2, 3, 4, 5, 6, 7, 8].map(
  (n) => `73000000-0000-4000-8000-00000000000${n}`,
);
const text = (value) => [{ LCID: 1033, Value: value }];
/** The keys that a live site reads, and the names of the documentation's labels, which it does not read. */
export const PLAIN = {
  CreateEnabled: true,
  CreateDialog: { DisplayAttachFile: true },
  AttachFileLocation: 756150000,
  AttachFileAccept: 'image/*,application/pdf',
  AttachFileAcceptExtensions: '.png,.pdf',
  AttachFileRestrictAccept: true,
  AttachFileMaximumSize: 1024,
};
export const OWN_TEXTS = {
  ...PLAIN,
  AddNoteButtonLabel: text('Add file'),
  CreateDialog: {
    DisplayAttachFile: true,
    AttachFileAccept: 'image/*,application/pdf',
    Title: text('New entry'),
    NoteFieldLabel: text('Entry'),
    AttachFileLabel: text('Document'),
    PrimaryButtonText: text('Send'),
    CloseButtonText: text('Back'),
  },
  AttachFileRestrictErrorMessage: text('wrong type'),
  AttachFileMaximumSizeErrorMessage: text('too big'),
};
export const OTHER_NAMES = {
  CreateEnabled: true,
  CreateDialogOptions: { DisplayAttachFile: true, Title: text('Not used') },
  FileAttachmentLocation: 756150000,
  AcceptMimeTypes: 'image/*,application/pdf',
  AcceptExtensionTypes: '.png,.pdf',
  RestrictMimeTypes: true,
  MaximumFileSize: 1024,
};
export const PERMISSIONS = [
  { entity: 'x_order', scope: 'global', roles: ['Editor'], operations: ['read', 'update', 'appendTo'] },
  { entity: 'adx_portalcomment', scope: 'global', roles: ['Editor'], operations: ['read', 'create', 'append'] },
  { entity: 'annotation', scope: 'global', roles: ['Editor'], operations: ['read', 'create', 'append'] },
];

/**
 * The site's files. `timeline` is the timeline metadata of the form, or null; `notes` its Notes metadata; `step` puts them
 * on a multistep form step.
 */
function siteFiles({ timeline, notes = null, secondTimeline = null, step, bootstrap5 }) {
  const metadata = (owner) =>
    `adx_type: 756150000\n${owner}\nadx_timeline_settings: |-\n  ${JSON.stringify(timeline)}\n`;
  const form = step
    ? {
        'wizard.advancedform.yml': `adx_webformid: ${WIZARD}\nadx_name: Order steps\nadx_startstep: ${STEP}\nadx_authenticationrequired: false`,
        'one.advancedformstep.yml': `adx_webformstepid: ${STEP}\nadx_name: Order step\nadx_webform: ${WIZARD}\nadx_type: 100000001\nadx_mode: 100000001\nadx_targetentitylogicalname: x_order\nadx_entitysourcetype: 100000001\nadx_primarykeyquerystringparametername: id`,
        ...(timeline
          ? {
              'one.advancedformmetadata.yml': metadata(
                `adx_webformmetadataid: step-timeline\nadx_webformstep: ${STEP}`,
              ),
            }
          : {}),
      }
    : {
        'order.basicform.yml': `adx_entityformid: ${FORM}\nadx_name: Order\nadx_entityname: x_order\nadx_mode: 100000001\nadx_recordidquerystringparametername: id`,
        ...(timeline
          ? {
              'order.basicformmetadata.yml': metadata(
                `adx_entityformmetadataid: form-timeline\nadx_entityform: ${FORM}`,
              ),
            }
          : {}),
      };
  // Another basic form of the same table, on the page /second/.
  const second = secondTimeline && {
    'second.basicform.yml': `adx_entityformid: ${SECOND_FORM}\nadx_name: Second\nadx_entityname: x_order\nadx_mode: 100000001\nadx_recordidquerystringparametername: id`,
    'second.basicformmetadata.yml': `adx_entityformmetadataid: second-timeline\nadx_entityform: ${SECOND_FORM}\nadx_type: 756150000\nadx_timeline_settings: |-\n  ${JSON.stringify(secondTimeline)}\n`,
    'second.webpage.yml':
      'adx_webpageid: second\nadx_name: Second\nadx_partialurl: second\nadx_parentpageid: home\nadx_pagetemplateid: second',
    'second.pagetemplate.yml': 'adx_pagetemplateid: second\nadx_webtemplateid: second',
    'second.webtemplate.yml': 'adx_webtemplateid: second\nadx_name: Second',
    'second.webtemplate.source.html': '{% entityform name: "Second" %}',
  };
  const owner = step ? `adx_webformstep: ${STEP}` : `adx_entityform: ${FORM}`;
  const notesFile = step ? 'notes.advancedformmetadata.yml' : 'notes.basicformmetadata.yml';
  const notesId = step ? 'adx_webformmetadataid' : 'adx_entityformmetadataid';
  return {
    ...(notes && {
      [notesFile]: `${notesId}: form-notes\n${owner}\nadx_type: 100000005\nadx_notes_settings: |-\n  ${JSON.stringify(notes)}\n`,
    }),
    'website.yml': `adx_websiteid: ${SITE}\nadx_name: Contoso`,
    'home.webpage.yml': 'adx_webpageid: home\nadx_name: Home\nadx_partialurl: /\nadx_pagetemplateid: page',
    'home.pagetemplate.yml': 'adx_pagetemplateid: page\nadx_webtemplateid: template',
    'home.webtemplate.yml': 'adx_webtemplateid: template\nadx_name: Home',
    'home.webtemplate.source.html': step ? '{% webform name: "Order steps" %}' : '{% entityform name: "Order" %}',
    'sitesetting.yml': `- adx_name: Site/BootstrapV5Enabled\n  adx_value: ${bootstrap5}`,
    ...form,
    ...second,
  };
}

const sites = new WeakMap();
/** Gives the form of a running site another timeline metadata, or none, and loads the sources again. */
export async function changeTimeline(app, timeline) {
  const { directory, ...options } = sites.get(app);
  await fs.rm(path.join(directory, options.step ? 'one.advancedformmetadata.yml' : 'order.basicformmetadata.yml'));
  for (const [name, body] of Object.entries(siteFiles({ timeline, ...options })))
    await fs.writeFile(path.join(directory, name), body);
  await app.reload();
}

export async function startTimeline(
  t,
  { timeline = PLAIN, notes = null, secondTimeline = null, step = false, bootstrap5 = true, permissions = PERMISSIONS, defaultTab = 'ActivitiesTab' } = {},
) {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'timeline-files-'));
  const owned = ownedFixture(t);
  owned.remove(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(path.join(root, 'site'));
  for (const [name, body] of Object.entries(siteFiles({ timeline, notes, secondTimeline, step, bootstrap5 })))
    await fs.writeFile(path.join(root, 'site', name), body);
  const rows = [
    [{ name: 'x_name' }],
    [{ type: 'notes', id: 'notescontrol', label: 'Timeline', defaultTab }],
  ];
  const schema = {
    entity: 'x_order',
    mode: 100000001,
    fields: [{ name: 'x_name', label: 'Name' }],
    layout: [
      {
        name: 'main',
        label: 'Main',
        columns: [{ width: '100%', sections: [{ name: 'details', label: 'Details', rows }] }],
      },
    ],
  };
  const app = await createSimulator({
    sourceDir: path.join(root, 'site'),
    projectRoot: root,
    watch: false,
    initial: {
      mappings: {
        contact: { entitySet: 'contacts', idColumn: 'contactid', nameColumn: 'fullname' },
        x_order: { entitySet: 'x_orders', idColumn: 'x_orderid', nameColumn: 'x_name' },
        annotation: { entitySet: 'annotations', idColumn: 'annotationid', nameColumn: 'subject' },
        adx_portalcomment: { entitySet: 'adx_portalcomments', idColumn: 'activityid', nameColumn: 'subject' },
      },
      tables: {
        contact: [{ contactid: CONTACT, fullname: 'Ada' }],
        x_order: [
          { x_orderid: ORDER, x_name: 'Order one' },
          { x_orderid: SECOND_ORDER, x_name: 'Order two' },
        ],
        annotation: [],
        adx_portalcomment: [],
      },
      permissions: permissions.map((permission) => ({ id: permission.entity, ...permission })),
      settings: { permissionMode: 'enforce' },
      simulator: {
        permissionSource: 'configured',
        componentSchemas: step
          ? { [WIZARD]: { initialStepId: STEP, steps: [{ stepId: STEP, nextStepId: null, title: 'One', ...schema }] } }
          : { [FORM]: schema, [SECOND_FORM]: schema },
      },
    },
  });
  owned.add(() => app.close());
  sites.set(app, { directory: path.join(root, 'site'), secondTimeline, step, bootstrap5 });
  return app;
}

/** The stored comments with their notes, and the notes of the order itself. */
export function storedComments(app) {
  const notes = app.store.tableRows('annotation');
  const of = (id) => notes.filter((note) => note.objectid?.id === id);
  return {
    comments: app.store.tableRows('adx_portalcomment').map((row) => ({
      text: row.description,
      state: [row.statecode, row.statuscode, row.adx_portalcommentdirectioncode],
      ...(row.regardingobjectid?.id === ORDER ? {} : { regarding: row.regardingobjectid }),
      notes: of(row.activityid).map((note) => [
        note.filename,
        note.mimetype,
        note.filesize,
        note.subject ?? '',
        note.notetext ?? '',
      ]),
    })),
    onOrder: of(ORDER).length,
  };
}
