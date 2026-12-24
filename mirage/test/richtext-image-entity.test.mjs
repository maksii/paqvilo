// @test-kind contract: Mirage answers the editor's image address only for msdyn_richtextfiles.msdyn_imageblob; a rich text column whose configuration names another table or column is reported from the start, before its form is opened
import test from 'node:test';
import assert from 'node:assert/strict';
import { ownImageEntity, richTextImageFindings } from '../lib/richtext-images.mjs';
import { basicForm, formMetadata, ticketSite } from './support/ticket-forms-site.mjs';

const CODE = 'RICHTEXT_IMAGE_ENTITY_UNSUPPORTED';
const OWN = { imageEntity: { imageEntityName: 'x_images', imageFileAttributeName: 'x_picture' } };
const EDITOR = {
  name: 'MscrmControls.RichTextEditor.RichTextEditorControl',
  configUrl: '/WebResources/rich-config.js',
};

test('only another table or column for images is an image entity of its own', () => {
  for (const configuration of [
    undefined,
    {},
    { imageEntity: null },
    { imageEntity: { imageEntityName: 'msdyn_richtextfiles', imageFileAttributeName: 'msdyn_imageblob' } },
    { imageEntity: { imageEntityName: 'MSDYN_RichTextFiles', parentEntityIdField: 'x_parent' } },
    { ...OWN, disableImages: true },
  ])
    assert.equal(ownImageEntity(configuration), null, JSON.stringify(configuration));
  assert.equal(ownImageEntity(OWN), 'x_images.x_picture');
  assert.equal(ownImageEntity({ imageEntity: { imageEntityName: 'x_images' } }), 'x_images.msdyn_imageblob');
  assert.equal(
    ownImageEntity({ imageEntity: { imageFileAttributeName: 'msdyn_fileblob' } }),
    'msdyn_richtextfiles.msdyn_fileblob',
  );
});

test('a running site lists the form, the column and the setting before the form is opened', async (t) => {
  const site = await ticketSite(t, {
    files: {
      'edit.basicform.yml': basicForm('edit', 'edit'),
      'rich.basicformmetadata.yml': formMetadata('rich', 'edit', 'x_rich', 'adx_controlstyle: 756150001'),
      'rich-config.js.webfile.yml':
        'adx_webfileid: config\nadx_name: rich-config.js\nadx_partialurl: rich-config.js\nadx_parentpageid: home\nfilename: rich-config.js',
      'rich-config.js': JSON.stringify(OWN),
    },
    // The column beside it has the same configuration but no code component style, so it renders as a plain text box.
    schemas: {
      edit: {
        entity: 'x_ticket',
        fields: ['x_rich', 'x_plain'].map((name) => ({ name, type: 'textarea', richText: EDITOR })),
      },
    },
  });
  const { diagnostics } = await (await fetch(`${site.app.url}/__sim/api/diagnostics`)).json();
  assert.deepEqual(
    diagnostics.filter((entry) => entry.code === CODE),
    [
      {
        code: CODE,
        severity: 'warning',
        component: 'entityform',
        form: 'edit',
        field: 'x_rich',
        setting: 'imageEntity',
        message:
          "Form 'edit', column x_rich: imageEntity in rich-config.js stores images in x_images.x_picture. Mirage serves only msdyn_richtextfiles.msdyn_imageblob, so its rich text editor refuses images in this column.",
      },
    ],
  );
});

// @test-kind observation: recorded 2026-12-24 on a Power Pages site, two runs that agree: with Site/DisableFormDataSafeHtmlValidation false the element that the editor writes around a changed value is refused
test('an editor column is reported while the site refuses the markup of the editor', () => {
  const portal = (value) => ({
    forms: [{ id: 'edit', name: 'Edit' }],
    settings: { 'Site/DisableFormDataSafeHtmlValidation': value },
    records: [
      {
        kind: 'basicformmetadata',
        adx_entityform: 'edit',
        adx_type: 100000000,
        adx_attributelogicalname: 'x_rich',
        adx_controlstyle: 756150001,
      },
    ],
  });
  const schemas = {
    edit: { fields: ['x_rich', 'x_plain'].map((name) => ({ name, richText: { name: EDITOR.name } })) },
  };
  assert.deepEqual(
    richTextImageFindings(portal('false'), schemas).map(({ code, form, field }) => [code, form, field]),
    [['RICHTEXT_REFUSED_BY_SAFE_HTML', 'Edit', 'x_rich']],
  );
  assert.deepEqual(richTextImageFindings(portal('true'), schemas), []);
});

test('a step of a multistep form is reported, and an unreadable configuration is left to the render', () => {
  const portal = (text) => ({
    advancedForms: [{ id: 'wizard', name: 'Wizard' }],
    records: [
      {
        kind: 'advancedformmetadata',
        adx_webformstep: 'step',
        adx_type: 100000000,
        adx_attributelogicalname: 'x_rich',
        adx_controlstyle: 756150001,
      },
    ],
    webFiles: [{ name: 'rich-config.js', url: '/rich-config.js', content: Buffer.from(text) }],
  });
  const schemas = {
    wizard: { steps: [{ stepId: 'step', fields: [{ name: 'x_rich', richText: EDITOR }] }, { stepId: 'end' }] },
  };
  assert.deepEqual(
    richTextImageFindings(portal(JSON.stringify(OWN)), schemas).map(({ component, form, field }) => [
      component,
      form,
      field,
    ]),
    [['webform', 'Wizard', 'x_rich']],
  );
  assert.deepEqual(richTextImageFindings(portal('not json'), schemas), []);
});
