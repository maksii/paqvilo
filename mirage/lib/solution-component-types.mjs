// The component types of a Solution (solutioncomponent.componenttype) and the solutioncomponentdefinitions table that names
// them. Most numbers are the same in every organization. Dataverse gives a number above 10000 to the tables that joined later,
// and each organization has its own there: a client reads the number by its name from solutioncomponentdefinitions (recorded
// 2026-12-24, two runs).
import { standardTableDef } from './dataverse-standard.mjs';
import { uuidV5 } from './uuid-v5.mjs';

// The tables that an organization numbers itself, by the name of their definition. Mirage's numbers are its own and say
// nothing about another organization. Add new names at the end: a stored member keeps its number.
const OWN_NUMBERS = [
  'CustomAPI',
  'CustomAPIRequestParameter',
  'CustomAPIResponseProperty',
  'connectionreference',
  'AppSetting',
];
const FIRST_OWN_NUMBER = 10001;
const ownNumber = (name) => FIRST_OWN_NUMBER + OWN_NUMBERS.indexOf(name);

export const SOLUTION_COMPONENT_TYPE = { entity: 1, attribute: 2, optionset: 9, relationship: 10, key: 14 };
export const VIEW_TYPE = 26;
export const FORM_TYPE = 60;
/** The setting that Dataverse adds beside each app; Mirage has no table for it. */
export const APP_SETTING_TYPE = ownNumber('AppSetting');

// The tables whose rows are solution components, with their component type (Learn "Solution Component", componenttype; 74 and
// 9820 are recorded). A plug-in type and a step image are no components of their own: they come with their assembly and their
// step (Learn "Register a plug-in").
export const RECORD_COMPONENT_TYPE = {
  role: 20,
  savedquery: VIEW_TYPE,
  workflow: 29,
  systemform: 60,
  webresource: 61,
  sitemap: 62,
  fieldsecurityprofile: 70,
  maskingrule: 74,
  appmodule: 80,
  pluginassembly: 91,
  sdkmessageprocessingstep: 92,
  environmentvariabledefinition: 380,
  environmentvariablevalue: 381,
  attributemaskingrule: 9820,
  customapi: ownNumber('CustomAPI'),
  customapirequestparameter: ownNumber('CustomAPIRequestParameter'),
  customapiresponseproperty: ownNumber('CustomAPIResponseProperty'),
  connectionreference: ownNumber('connectionreference'),
};

const METADATA_NAMES = { entity: 'Entity', attribute: 'Attribute', optionset: 'OptionSet' };
Object.assign(METADATA_NAMES, { relationship: 'EntityRelationship', key: 'EntityKey' });
const DEFINITION_NAMESPACE = '5d1c4b0e-7a55-4c0b-9b43-2f6f0f1f7a31';

/** The rows of solutioncomponentdefinitions: the name of each component type and its number in this organization. */
export function componentDefinitionRows() {
  const types = [
    ...Object.entries(SOLUTION_COMPONENT_TYPE).map(([kind, type]) => [METADATA_NAMES[kind], type]),
    ...Object.entries(RECORD_COMPONENT_TYPE).map(([table, type]) => [standardTableDef(table).schemaName, type]),
    ['AppSetting', APP_SETTING_TYPE],
  ];
  return types.map(([name, solutioncomponenttype]) => ({
    solutioncomponentdefinitionid: uuidV5(DEFINITION_NAMESPACE, name),
    name,
    solutioncomponenttype,
  }));
}

/** The folder of a Solution archive for a component of that name: the characters that a path cannot hold are underscores. */
export const archiveFolder = (name) => String(name).replace(/[\\/:*?"<>|]|^\.+/g, '_');
