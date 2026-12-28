// Portal records whose absence opens something. The import refuses a damaged file of such a kind, as it refuses one that
// cannot be read (portal-source-cache.mjs): with a diagnostic alone, the page it protects would answer everyone.
import { COMPONENT_KINDS, COMPONENT_TYPE_OF_KIND } from './portal-component-types.mjs';

const PROTECTIVE = Object.freeze({
  webpageaccesscontrolrule: 'a page access rule',
  columnpermissionprofile: 'a column permission profile',
  columnpermission: 'a column permission',
  publishingstate: 'a publishing state',
  // Its publishing state can hide a whole language.
  websitelanguage: 'a website language',
});
const OTHER_RECORD_KINDS = new Set(['website', 'websitelanguage', 'entitypermission', 'urlhistory']);
const COMPONENT_TYPE = /<powerpagecomponenttype(?:\s[^>]*)?>([^<]*)<\//gi;

// How many further damaged files the refusal names.
const NAMED = 5;

const firstLine = (text) => String(text).split('\n')[0].replace(/[:.]$/, '');

/** The records an importer could not read from their files, by file. */
export class DamagedRecords {
  #lost = [];
  #diagnostics;

  constructor(diagnostics) {
    this.#diagnostics = diagnostics;
  }

  #report(kind, code, file, message) {
    if (Object.hasOwn(PROTECTIVE, kind)) this.#lost.push({ code, file, kind, message });
    else this.#diagnostics.push({ code, file, message });
  }

  /** A file with records of this kind that does not parse. */
  file(kind, code, file, error) {
    this.#report(kind, code, file, error.message);
  }

  /** The parsed `rows` of a YAML file: a file that holds nothing, or text where records belong, lost its records. */
  rows(kind, file, rows) {
    // An empty list is a valid file without records.
    if (rows.length === 1 && rows[0] == null) {
      const known = Object.hasOwn(COMPONENT_TYPE_OF_KIND, kind) || OTHER_RECORD_KINDS.has(kind);
      if (known) this.#report(kind, 'empty-record-file', file, 'the file is empty and holds no record');
    } else if (Object.hasOwn(PROTECTIVE, kind) && rows.some((row) => !row || typeof row !== 'object'))
      this.#report(kind, 'invalid-yaml', file, 'the file holds text where a record belongs');
  }

  /** A powerpagecomponent.xml that does not parse. Its type is read from the text; a file cut off before it can be any. */
  component(file, xml, error) {
    const types = [...xml.matchAll(COMPONENT_TYPE)].map(([, type]) => COMPONENT_KINDS[Number(type)]);
    const kind = types.find((type) => Object.hasOwn(PROTECTIVE, type));
    if (!types.length)
      this.#lost.push({
        code: 'invalid-enhanced-content',
        file,
        kind: null,
        message: xml.trim() ? error.message : 'the file is empty and holds no component',
      });
    else this.#report(kind, 'invalid-enhanced-content', file, error.message);
  }

  /** Refuses the import when a record that protects something was lost. */
  assertNoneProtective() {
    if (!this.#lost.length) return;
    const [{ file, kind, message }, ...rest] = this.#lost;
    const others = [...new Set(rest.map((item) => item.file))].filter((name) => name !== file);
    const what = kind ? PROTECTIVE[kind] : 'a component of unknown type, which can be a page access rule';
    const unnamed = others.length > NAMED ? ` and ${others.length - NAMED} more` : '';
    const more = others.length ? ` Also damaged: ${others.slice(0, NAMED).join(', ')}${unnamed}.` : '';
    throw Object.assign(
      new Error(
        `Portal source file ${file} cannot be used (${firstLine(message)}). The import is refused, because the file belongs to ${what} and the portal would open what it protects. Repair the file.${more}`,
      ),
      { status: 409, code: 'PORTAL_SOURCE_INVALID', diagnostics: this.#lost },
    );
  }
}

/**
 * Reports active page access rules whose page is missing: a file cut off before or inside the page ID still parses, but
 * protects nothing.
 */
export function reportRulesWithoutPage(records, field, diagnostics) {
  const idOf = (value) => String(value ?? '').toLowerCase();
  const pages = new Set(records.filter((record) => record.kind === 'webpage').map((record) => idOf(record.id)));
  for (const record of records) {
    if (record.kind !== 'webpageaccesscontrolrule' || Number(field(record, 'statecode', 0)) === 1) continue;
    const page = idOf(field(record, 'webpageid'));
    if (pages.has(page)) continue;
    const problem = page ? `names the web page ${page}, which the export does not hold` : 'names no web page';
    diagnostics.push({
      code: 'PAGE_RULE_WITHOUT_PAGE',
      severity: 'warning',
      ruleId: record.id,
      file: record._file,
      message: `The page access rule ${record.name || record.id || ''} ${problem} (adx_webpageid), so it protects nothing. Check whether the file is complete.`,
    });
  }
}
