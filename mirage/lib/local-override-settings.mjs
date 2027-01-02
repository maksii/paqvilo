// The settings mirage.compat and mirage.head: their checks and the project files they name. Reading a configuration
// loads this module alone; lib/local-overrides.mjs adds the insertion into a rendered document, which parses HTML.
import fs from 'node:fs';
import path from 'node:path';
import { expectedKeys } from './close-matches.mjs';

const COMPAT_ADAPTERS = Object.freeze({
  footerSpacing: 'footer-spacing-compat.js',
  dateFormat: 'date-format-compat.js',
  dateTimePicker: 'datetimepicker-compat.js',
  jqueryReadyBeforeLoad: null, // An opt-in inline marker, independent of bundled adapter files.
  bootstrapPlugins: 'bootstrap-plugins-compat.js',
  jqueryUiDialog: 'jqueryui-dialog-compat.js',
  jqueryUiWidgets: 'jqueryui-widgets-compat.js',
  blockUi: 'jquery-blockui-compat.js',
  entityGrid: 'entity-grid-compat.js',
  platformApp: 'platform-app-compat.js',
  webForms: 'webforms-compat.js',
});

/**
 * mirage.compat when nothing states it: every bundled adapter applies, the inline marker does not. The footer switch has no
 * entry: unset it reports covered content, which neither of its values does (FOOTER_SCRIPTS).
 */
export const COMPAT_DEFAULTS = Object.freeze(
  Object.fromEntries(
    Object.entries(COMPAT_ADAPTERS)
      .filter(([name]) => name !== 'footerSpacing')
      .map(([name, file]) => [name, file !== null]),
  ),
);

export function validateLocalOverrides({ compat = {}, head = {} } = {}) {
  for (const [label, value] of [
    ['compat', compat],
    ['head', head],
  ])
    if (!value || typeof value !== 'object' || Array.isArray(value))
      throw new Error(`mirage.${label} must be an object`); // NOSONAR: stringification is intentional here
  for (const [name, value] of Object.entries(compat))
    if (!Object.hasOwn(COMPAT_ADAPTERS, name) || typeof value !== 'boolean')
      throw new Error(
        `Unknown adapter or non-boolean mirage.compat.${name}${expectedKeys(Object.keys(COMPAT_ADAPTERS))}`,
      );
  const headKeys = ['stylesheets', 'scripts'];
  for (const [name, entries] of Object.entries(head)) {
    if (!headKeys.includes(name)) throw new Error(`Unknown setting mirage.head.${name}${expectedKeys(headKeys)}`);
    if (!Array.isArray(entries) || entries.some((entry) => typeof entry !== 'string' || !entry.trim()))
      throw new Error(`mirage.head.${name} must be an array of project file paths`);
  }
  return { compat: { ...compat }, head };
}

/** Explicit project files only; symlinks cannot escape the catalogue directory. */
export function resolveLocalOverrides(options = {}, projectRoot = process.cwd()) {
  const { compat, head } = validateLocalOverrides(options);
  const assets = [],
    root = fs.realpathSync(projectRoot);
  for (const [kind, paths] of Object.entries(head))
    for (const name of paths) {
      let file;
      try {
        file = fs.realpathSync(path.resolve(root, name));
      } catch (error) {
        throw new Error(`Local head asset ${name} cannot be read (${error.code ?? 'error'})`, { cause: error });
      }
      const relative = path.relative(root, file);
      if (
        relative === '..' ||
        relative.startsWith(`..${path.sep}`) ||
        path.isAbsolute(relative) ||
        !fs.statSync(file).isFile()
      )
        throw new Error('Local head assets must stay inside the project');
      const extension = kind === 'scripts' ? '.js' : '.css';
      if (path.extname(file).toLowerCase() !== extension) throw new Error(`Local ${kind} must be ${extension} files`);
      assets.push({ kind, file, root, url: `/_sim-local/head/${assets.length}${extension}` });
    }
  return { compat, assets };
}

// The scripts of the footer switch. Unset, the page keeps the layout of its sources and covered content is a finding; on,
// the footer is moved out of the way; off, neither.
const FOOTER_SCRIPTS = Object.freeze({
  'footer-overlap-check.js': undefined,
  [COMPAT_ADAPTERS.footerSpacing]: true,
});

/** Whether a local page loads this script. Every adapter stands in for a script of the platform and is on by default. */
export function adapterEnabled(file, compat = {}) {
  const script = file.split('#')[0];
  if (Object.hasOwn(FOOTER_SCRIPTS, script)) return compat.footerSpacing === FOOTER_SCRIPTS[script];
  return !Object.entries(COMPAT_ADAPTERS).some(([name, source]) => compat[name] === false && source === script);
}

/** `compat` by what it does: the bundled scripts that pages load and the inline marker. A stated default changes neither. */
export function compatInForce(compat = {}) {
  const files = new Set([...Object.values(COMPAT_ADAPTERS), ...Object.keys(FOOTER_SCRIPTS)].filter(Boolean));
  return {
    jqueryReadyBeforeLoad: compat.jqueryReadyBeforeLoad === true,
    scripts: [...files].filter((file) => adapterEnabled(file, compat)),
  };
}
