import { orderedMap } from './async-map.mjs';
import { recordedStamp } from './file-cache.mjs';
// Reads a `pac paportal download` extract from disk and builds an index of everything that can be
// overridden locally: web files (URL -> file) and inline sources (page/form/list JS & CSS, templates).
import fs from 'node:fs';
import path from 'node:path';
import YAML from './yaml-lazy.mjs';
import { portalLanguage } from '../mirage/lib/portal-languages.mjs';
import { stripTrailingCharacter, nestedElementText } from '../mirage/lib/text-scanning.mjs';
import { assertSingleEnhancedSite, enhancedPortalRecords, enhancedSiteLookup } from '../mirage/lib/portal-solution.mjs';

const MIME_BY_EXT = {
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.webp': 'image/webp',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.eot': 'application/vnd.ms-fontobject',
  '.otf': 'font/otf',
  '.xml': 'application/xml; charset=utf-8',
  '.resx': 'application/xml; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.pdf': 'application/pdf',
};

export function mimeFor(fileName, fallback) {
  return MIME_BY_EXT[path.extname(fileName).toLowerCase()] || fallback || 'application/octet-stream';
}

/** A portal source must still be a regular file in the extract when it is read. */
export function isSourceFile(sourceDir, file) {
  return sourceFileStat(sourceDir, file) !== null;
}

// Resolving every metadata file and the extract root through realpath dominated index reloads
// (two realpath calls per file). Reuse directories only within one synchronous index build.
// Keeping them across loads/requests is unsafe: an ancestor can become a junction while a
// descendant retains the same inode. Reads outside indexing always resolve fresh paths.
const MAX_REAL_DIRECTORIES = 8192;
let realDirectories = null;

function realDirectory(dir) {
  const cached = realDirectories?.get(dir);
  if (cached) return cached;
  const real = fs.realpathSync.native(dir);
  if (realDirectories && realDirectories.size < MAX_REAL_DIRECTORIES) realDirectories.set(dir, real);
  return real;
}

/** Runs one synchronous index build (a model load or a rewriter refresh) that reuses resolved directories. */
export function indexingPass(build) {
  const previous = realDirectories;
  realDirectories = new Map();
  try {
    return build();
  } finally {
    realDirectories = previous;
  }
}

/** Real path and stat of `file`; a symbolic link or junction is followed explicitly. */
function realFile(file) {
  const stat = fs.lstatSync(file);
  if (stat.isSymbolicLink()) return { real: fs.realpathSync.native(file), stat: fs.statSync(file) };
  return { real: path.join(realDirectory(path.dirname(file)), path.basename(file)), stat };
}

const inside = (root, real) => {
  const relative = path.relative(root, real);
  return Boolean(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
};

function sourceFileStat(sourceDir, file) {
  try {
    const { real, stat } = realFile(file);
    if (!inside(realDirectory(sourceDir), real)) return null;
    return stat.isFile() ? stat : null;
  } catch {
    return null;
  }
}

function parseYaml(text, allowSequence = false) {
  try {
    const value = YAML.parse(text) ?? {};
    return value && typeof value === 'object' && (allowSequence || !Array.isArray(value))
      ? value
      : { __error: 'expected a YAML mapping' };
  } catch (err) {
    return { __error: `cannot read YAML: ${err.message.split('\n')[0]}` };
  }
}

function readYaml(file, allowSequence = false) {
  try {
    return parseYaml(fs.readFileSync(file, 'utf8'), allowSequence);
  } catch (err) {
    return { __error: `cannot read YAML: ${err.message.split('\n')[0]}` };
  }
}

const statKey = (stat) => `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
// Cached metadata is reused by stamp; a file changed within the racy window gets a stamp that matches nothing.
const fileStamp = (stat) => recordedStamp(stat, statKey(stat));

function walk(dir, out = [], real = null) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return out;
    throw err;
  }
  // During an index load, a directory entry (never a link or junction) of a resolved directory
  // resolves to the same name inside it: one realpath per walk root instead of one per directory.
  if (realDirectories && !real)
    try {
      real = realDirectory(dir);
    } catch {
      real = null;
    }
  for (const entry of entries) {
    walkEntry(dir, entry, out, real);
  }
  return out;
}

function walkEntry(dir, entry, out, real) {
  const full = path.join(dir, entry.name);
  if (entry.isDirectory()) {
    const child = real && path.join(real, entry.name);
    if (child && realDirectories.size < MAX_REAL_DIRECTORIES) realDirectories.set(full, child);
    walk(full, out, child);
  } else if (entry.isFile()) out.push(full);
}

async function walkAsync(roots) {
  const directories = [...roots];
  const files = [];
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(16, roots.length) }, async () => {
      while (next < directories.length) {
        const dir = directories[next++];
        let entries;
        try {
          if ((await fs.promises.lstat(dir)).isSymbolicLink()) continue;
          entries = await fs.promises.readdir(dir, { withFileTypes: true });
        } catch {
          continue; /* the synchronous load reports unreadable directories */
        }
        for (const entry of entries) {
          const file = path.join(dir, entry.name);
          if (entry.isDirectory()) directories.push(file);
          else if (entry.isFile()) files.push(file);
        }
      }
    }),
  );
  return files;
}

// `root` is the extract's realpath, resolved once per prefetch (null when unresolvable); the synchronous load
// that follows every prefetch resolves it again.
async function sourceFileStatAsync(realRoot, file) {
  try {
    const [root, resolved, stat] = await Promise.all([realRoot, fs.promises.realpath(file), fs.promises.stat(file)]);
    const relative = root && path.relative(root, resolved);
    return relative &&
      relative !== '..' &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative) &&
      stat.isFile()
      ? stat
      : null;
  } catch {
    return null;
  }
}

/** Portal URLs are case-insensitive; this is the lookup key for a URL path. */
export function urlKey(urlPath) {
  let p = urlPath;
  try {
    p = decodeURIComponent(urlPath);
  } catch {
    /* keep raw */
  }
  p = p.toLowerCase();
  if (p.length > 1 && p.endsWith('/')) p = p.slice(0, -1);
  return p;
}

/** URL path without the optional language segment (/en-US/...), as a lookup key. */
export function pageKey(urlPath, model = null) {
  const key = urlKey(urlPath);
  if (model?.pagePaths?.has(key)) return key;
  const prefix = key.split('/')[1];
  if (!model?.languageCodes?.has(prefix)) return key;
  return key.slice(prefix.length + 1) || '/';
}

export const isServerLogicPath = (relativePath) => /^server-logics?\//i.test(relativePath);

function joinUrl(parentPath, partial) {
  const clean = stripTrailingCharacter(String(partial ?? '').replace(/^\/+/, ''), '/');
  const base = parentPath.endsWith('/') ? parentPath : parentPath + '/';
  return clean ? base + clean : parentPath;
}

// The kinds of inline (non web-file) sources the extract holds. `block` sources are emitted by the
// portal verbatim inside one <script>/<style> element; `markup` sources are Liquid/HTML that the
// portal renders, so only their literal parts can be patched locally.
const INLINE_KINDS = [
  { kind: 'page-js', dir: 'web-pages', suffix: '.webpage.custom_javascript.js', mode: 'block', tag: 'script' },
  { kind: 'page-css', dir: 'web-pages', suffix: '.webpage.custom_css.css', mode: 'block', tag: 'style' },
  { kind: 'page-copy', dir: 'web-pages', suffix: '.webpage.copy.html', mode: 'markup' },
  { kind: 'page-summary', dir: 'web-pages', suffix: '.webpage.summary.html', mode: 'markup' },
  {
    kind: 'basic-form-js',
    dir: 'basic-forms',
    suffix: '.basicform.custom_javascript.js',
    mode: 'block',
    tag: 'script',
  },
  {
    kind: 'advanced-form-step-js',
    dir: 'advanced-forms',
    suffix: '.advancedformstep.custom_javascript.js',
    mode: 'block',
    tag: 'script',
  },
  {
    kind: 'advanced-form-step-js',
    dir: 'advanced-form-steps',
    suffix: '.advancedformstep.custom_javascript.js',
    mode: 'block',
    tag: 'script',
  },
  { kind: 'list-js', dir: 'lists', suffix: '.list.custom_javascript.js', mode: 'block', tag: 'script' },
  { kind: 'web-template', dir: 'web-templates', suffix: '.webtemplate.source.html', mode: 'markup' },
  { kind: 'content-snippet', dir: 'content-snippets', suffix: '.contentsnippet.value.html', mode: 'markup' },
];

// Rendered literal fields; localized JSON values are extracted individually, preserving LCIDs
// and other configuration. Structural, localization and association edits still need deployment.
// A page title is text, written HTML-encoded into <title> as Mirage's document shell does (encoding 'html-text').
const YAML_MARKUP_KINDS = [
  { dir: 'web-pages', suffix: '.webpage.yml', fields: ['adx_title'], encoding: 'html-text' },
  { dir: 'content-snippets', suffix: '.contentsnippet.yml', fields: ['adx_value'] },
  { dir: 'advanced-form-steps', suffix: '.advancedformstep.yml', fields: ['adx_title'] },
  { file: 'shortcut.yml', fields: ['adx_description'] },
  { dir: 'shortcuts', suffix: '.shortcut.yml', fields: ['adx_description'] },
  { dir: 'web-files', suffix: '.webfile.yml', fields: ['adx_summary'] },
  { dir: 'weblink-sets', suffix: '.weblinkset.yml', fields: ['adx_copy'] },
  { dir: 'weblink-sets', suffix: '.weblinkset.weblink.yml', fields: ['adx_description', 'adx_name'] },
  { dir: 'polls', suffix: '.poll.yml', fields: ['adx_question'] },
  { dir: 'basic-forms', suffix: '.basicform.yml', fields: ['adx_instructions'] },
  {
    dir: 'basic-forms',
    suffix: '.basicformmetadata.yml',
    fields: ['adx_description', 'adx_label', 'adx_validationregularexpressionerrormessage'],
  },
  { dir: 'advanced-forms', suffix: '.advancedformstep.yml', fields: ['adx_title'] },
  {
    dir: 'advanced-forms',
    suffix: '.advancedformmetadata.yml',
    fields: ['adx_description', 'adx_label', 'adx_validationregularexpressionerrormessage'],
  },
];
// The same fields in a .powerpages-site (short-key) export: unprefixed keys, one web link per file.
const SHORT_KEY_MARKUP_KINDS = [
  { dir: 'web-pages', suffix: '.webpage.yml', fields: ['title'], encoding: 'html-text' },
  { dir: 'content-snippets', suffix: '.contentsnippet.yml', fields: ['value'] },
  { dir: 'advanced-form-steps', suffix: '.advancedformstep.yml', fields: ['title'] },
  { file: 'shortcut.yml', fields: ['description'] },
  { dir: 'shortcuts', suffix: '.shortcut.yml', fields: ['description'] },
  { dir: 'web-files', suffix: '.webfile.yml', fields: ['summary'] },
  { dir: 'weblink-sets', suffix: '.weblinkset.yml', fields: ['copy'] },
  { dir: 'weblink-sets', suffix: '.weblink.yml', fields: ['description', 'name'] },
  { dir: 'polls', suffix: '.poll.yml', fields: ['question'] },
  { dir: 'basic-forms', suffix: '.basicform.yml', fields: ['instructions'] },
  {
    dir: 'basic-forms',
    suffix: '.basicformmetadata.yml',
    fields: ['description', 'label', 'validationregularexpressionerrormessage'],
  },
  { dir: 'advanced-forms', suffix: '.advancedformstep.yml', fields: ['title'] },
  {
    dir: 'advanced-forms',
    suffix: '.advancedformmetadata.yml',
    fields: ['description', 'label', 'validationregularexpressionerrormessage'],
  },
];
// The field spelling matters to source edits, even where the record model uses its bare name.
const yamlValue = (record, name) => record?.[`adx_${name}`] ?? record?.[`mspp_${name}`] ?? record?.[name];
const yamlId = (record, kind) => yamlValue(record, `${kind}id`) ?? record?.id;
function yamlFieldKey(record, name) {
  const keys = [`adx_${name}`, `mspp_${name}`, name];
  return keys.find((key) => record[key] != null) ?? keys.find((key) => Object.hasOwn(record, key));
}
const yamlName = (file) => file.replace(/\.yaml$/i, '.yml');
const yamlFileNames = (file) => [file, file.replace(/\.yml$/, '.yaml')];
const pageLabel = (page) => (page.name ? `${page.name} (${page.id})` : page.id);
function addLanguageCode(codes, code) {
  if (typeof code === 'string' && /^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/i.test(code)) codes.add(code.toLowerCase());
}
const atPath = (content, keys) => keys.reduce((value, key) => value?.[key], content);
const setPath = (content, keys, value) => {
  const parent = atPath(content, keys.slice(0, -1));
  if (parent && typeof parent === 'object')
    Object.defineProperty(parent, keys.at(-1), { value, enumerable: true, configurable: true, writable: true });
};
function markupValues(value) {
  if (typeof value !== 'string') return [];
  if (/^\s*\[/.test(value)) {
    try {
      const localized = JSON.parse(value);
      if (Array.isArray(localized))
        return localized.flatMap((entry, index) =>
          typeof entry?.Value === 'string' ? [{ jsonPath: [index, 'Value'], lcid: entry.LCID }] : [],
        );
    } catch {
      return [];
    }
  }
  return [{}];
}
const yamlField = (source) => (raw) => {
  const content = source.parsedYaml?.(raw) ?? parseYaml(raw, true);
  if (content.__error) return null;
  if (source.recordId && atPath(content, [...source.fieldPath.slice(0, -1), source.recordIdField]) !== source.recordId)
    return null;
  if (
    source.recordLanguageField &&
    atPath(content, [...source.fieldPath.slice(0, -1), source.recordLanguageField]) !== source.recordLanguageId
  )
    return null;
  let value = atPath(content, source.fieldPath);
  if (source.jsonPath) {
    try {
      const localized = JSON.parse(value);
      if (source.lcid != null && atPath(localized, [...source.jsonPath.slice(0, -1), 'LCID']) !== source.lcid)
        return null;
      value = atPath(localized, source.jsonPath);
    } catch {
      return null;
    }
  }
  if (value == null) return '';
  return typeof value === 'string' ? value : null;
};

// Remove only text leaves supported by a discovered source. A record move, LCID change or
// non-text value remains visible in the comparison instead of being mistaken for an HTML edit.
function stripPreviewFields(before, after, sources) {
  for (const source of sources) stripPreviewField(before, after, source);
}

function stripPreviewField(before, after, source) {
  const keys = source.fieldPath ?? [source.field];
  if (
    source.recordId &&
    (atPath(before, [...keys.slice(0, -1), source.recordIdField]) !== source.recordId ||
      atPath(after, [...keys.slice(0, -1), source.recordIdField]) !== source.recordId)
  )
    return;
  if (
    source.recordLanguageField &&
    (atPath(before, [...keys.slice(0, -1), source.recordLanguageField]) !== source.recordLanguageId ||
      atPath(after, [...keys.slice(0, -1), source.recordLanguageField]) !== source.recordLanguageId)
  )
    return;
  const oldValue = atPath(before, keys);
  const newValue = atPath(after, keys);
  if (source.jsonPath) stripLocalizedPreviewField(before, after, source, keys, oldValue, newValue);
  else stripTextPreviewField(before, after, keys, oldValue, newValue);
}

function stripLocalizedPreviewField(before, after, source, keys, oldValue, newValue) {
  try {
    const oldJSON = JSON.parse(oldValue);
    const newJSON = JSON.parse(newValue);
    const lcidKeys = [...source.jsonPath.slice(0, -1), 'LCID'];
    if (source.lcid != null && (atPath(oldJSON, lcidKeys) !== source.lcid || atPath(newJSON, lcidKeys) !== source.lcid))
      return;
    if (typeof atPath(oldJSON, source.jsonPath) !== 'string' || typeof atPath(newJSON, source.jsonPath) !== 'string')
      return;
    setPath(oldJSON, source.jsonPath, '');
    setPath(newJSON, source.jsonPath, '');
    setPath(before, keys, stableValue(oldJSON));
    setPath(after, keys, stableValue(newJSON));
  } catch {
    /* malformed localized configuration is not previewable */
  }
}

function stripTextPreviewField(before, after, keys, oldValue, newValue) {
  if ((oldValue != null && typeof oldValue !== 'string') || (newValue != null && typeof newValue !== 'string')) return;
  setPath(before, keys, '');
  setPath(after, keys, '');
}

export function inlineKindOf(file) {
  const norm = file.replaceAll('\\', '/');
  return INLINE_KINDS.find((k) => norm.includes(`/${k.dir}/`) && norm.endsWith(k.suffix));
}

/**
 * How the sources of a portal are laid out on disk:
 *   'classic'  - `pac paportal download` of a standard data model site (web-files/, web-pages/ ...)
 *   'enhanced' - an unpacked solution of an enhanced data model site (powerpagecomponents/<id>/...)
 *   null       - not a portal extract (including the layouts unsupportedSourceLayout() names)
 */
export function detectFormat(dir) {
  if (!dir) return null;
  const isDir = (name) => {
    try {
      return fs.statSync(path.join(dir, name)).isDirectory();
    } catch {
      return false;
    }
  };
  if (isDir('web-files') || isDir('web-pages')) return unsupportedSourceLayout(dir) ? null : 'classic';
  if (isDir('powerpagecomponents')) return 'enhanced';
  return null;
}

const UNSUPPORTED_LAYOUTS = {
  'code-site-project': 'a code-site project folder whose .powerpages-site/ folder holds short-key YAML',
};

/**
 * The folder that holds a portal's records: a code-site project's .powerpages-site/ folder (a
 * short-key export), else the folder itself. The Mirage resolves it the same way
 * (mirage/lib/source-dialect.mjs portalSourceDir).
 */
export function portalSourceDir(dir) {
  if (!dir) return dir;
  const site = path.join(dir, '.powerpages-site');
  const isDir = (folder) => {
    try {
      return fs.statSync(folder).isDirectory();
    } catch {
      return false;
    }
  };
  if (
    isDir(path.join(dir, 'web-pages')) ||
    isDir(path.join(dir, 'web-files')) ||
    isDir(path.join(dir, 'powerpagecomponents'))
  )
    return dir;
  return isDir(site) && yamlKeyStyle(site) === 'short' ? site : dir;
}

/**
 * The key style of a YAML export, from website.yml (or a few records when it is missing):
 * 'adx' (PAC YAML; PAC 2.13.1 writes adx_ keys for both data models), 'mspp' (mspp_ keys, a
 * layout PAC 2.13.1 does not write), 'short' (.powerpages-site: unprefixed keys and id:) or null.
 */
export function yamlKeyStyle(dir) {
  if (!dir) return null;
  const exists = (file, directory) => {
    try {
      const stat = fs.statSync(file);
      return directory ? stat.isDirectory() : stat.isFile();
    } catch {
      return false;
    }
  };
  const keysOf = (file) => {
    try {
      return [
        ...fs
          .readFileSync(file, 'utf8')
          .slice(0, 64 * 1024)
          .matchAll(/^(?:- )?([A-Za-z_]\w*):/gm),
      ].map((m) => m[1].toLowerCase());
    } catch {
      return [];
    }
  };
  if (exists(path.join(dir, 'powerpagecomponents'), true)) return null;
  let keys = ['website.yml', 'website.yaml']
    .map((name) => path.join(dir, name))
    .filter((file) => exists(file, false))
    .flatMap(keysOf);
  if (!keys.length) {
    const sample = [];
    const visit = (folder, depth) => {
      if (sample.length >= 5 || depth > 3) return;
      let entries;
      try {
        entries = fs.readdirSync(folder, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (sample.length >= 5) return;
        const file = path.join(folder, entry.name);
        if (entry.isDirectory()) visit(file, depth + 1);
        else if (/\.(?:webpage|webtemplate|sitesetting|contentsnippet|webfile)\.ya?ml$/i.test(entry.name))
          sample.push(file);
      }
    };
    for (const name of ['web-pages', 'web-templates', 'site-settings', 'content-snippets', 'web-files'])
      visit(path.join(dir, name), 0);
    keys = sample.flatMap(keysOf);
  }
  const relationship = new Set([
    'adx_entitypermission_webrole',
    'adx_webpageaccesscontrolrule_webrole',
    'adx_websiteaccess_webrole',
  ]);
  if (keys.some((key) => key.startsWith('adx_') && !relationship.has(key))) return 'adx';
  if (keys.some((key) => key.startsWith('mspp_'))) return 'mspp';
  if (keys.includes('id')) return 'short';
  return null;
}

/**
 * A source layout the toolkit cannot treat as a portal: { dialect, label }, else null. PAC YAML
 * with adx_ keys, YAML with mspp_ keys (not written by PAC 2.13.1), .powerpages-site short-key
 * YAML and unpacked Solutions are portals; the Mirage names the same layouts
 * (mirage/lib/source-dialect.mjs).
 */
export function unsupportedSourceLayout(dir) {
  if (!dir) return null;
  /* NOSONAR: identical bodies capture different state */ const exists = (file, directory) => {
    try {
      const stat = fs.statSync(file);
      return directory ? stat.isDirectory() : stat.isFile();
    } catch {
      return false;
    }
  };
  const result = (dialect) => ({ dialect, label: UNSUPPORTED_LAYOUTS[dialect] });
  if (exists(path.join(dir, 'powerpagecomponents'), true)) return null;
  if (
    !exists(path.join(dir, 'web-pages'), true) &&
    !exists(path.join(dir, 'web-files'), true) &&
    exists(path.join(dir, '.powerpages-site'), true) &&
    portalSourceDir(dir) === dir
  )
    return result('code-site-project');
  return null;
}

/**
 * Text of an inline source. Most are plain files; in the enhanced format the text is a field of
 * the component's XML, taken out by `src.extract`.
 * @param {{file: string, extract?: (raw: string) => string|null}} src
 * @param {string|null} [raw] content of src.file when the caller has it already (a baseline version)
 * @returns {string|null} null when the file is missing or cannot be read
 */
export function sourceText(src, raw) {
  let text = raw;
  if (text === undefined) {
    if (src.sourceDir && !isSourceFile(src.sourceDir, src.file)) return null;
    try {
      text = fs.readFileSync(src.file, 'utf8');
    } catch {
      return null;
    }
  }
  if (text == null) return null;
  text = text.replace(/^\uFEFF/, '');
  if (src.componentId != null && componentIdentity(text) !== String(src.componentId).toLowerCase()) return null;
  if (src.parsedYaml && src.fieldPath) return yamlField(src)(text);
  return src.extract ? src.extract(text) : text;
}

/**
 * One source snapshot per run, reusing only metadata whose file stamp still agrees.
 * readRaw supplies an independent snapshot (for example Git baseline bytes): it
 * bypasses current-file reads and never seeds the working-tree metadata cache.
 */
export function createSourceReader(model, { readRaw } = {}) {
  const files = new Map();
  return (source) => readSource(files, model, readRaw, source);
}

function readSource(files, model, readRaw, source) {
  const yamlFieldSource = source.fieldPath && /\.ya?ml$/i.test(source.file);
  if (!files.has(source.file)) files.set(source.file, loadSourceEntry(model, readRaw, source, yamlFieldSource));
  const entry = files.get(source.file);
  if (yamlFieldSource) {
    if (!entry.yaml && entry.raw !== null) {
      entry.yaml = parseYaml(entry.raw, true);
      if (!readRaw) model?.yamlCache?.set(source.file, { stamp: entry.stamp, value: entry.yaml });
    }
    if (!entry.yaml) return null;
    return sourceText({ ...source, parsedYaml: () => entry.yaml }, '');
  }
  // A file may contain both structured fields and a raw source descriptor.
  if (entry.raw === null && entry.yaml !== null) {
    try {
      entry.raw = fs.readFileSync(source.file, 'utf8');
    } catch {
      return null;
    }
  }
  return sourceText(source, entry.raw);
}

function loadSourceEntry(model, readRaw, source, yamlFieldSource) {
  const root = source.sourceDir ?? model?.sourceDir;
  const entry = { raw: null, yaml: null };
  try {
    if (readRaw) entry.raw = readRaw(source.file) ?? null;
    else {
      const stat = root ? sourceFileStat(root, source.file) : fs.statSync(source.file);
      if (!stat?.isFile()) throw new Error('Source is missing or outside the extract');
      const cached = model?.yamlCache?.get(source.file);
      entry.stamp = fileStamp(stat);
      if (yamlFieldSource && cached?.stamp === entry.stamp) entry.yaml = cached.value;
      else entry.raw = fs.readFileSync(source.file, 'utf8');
    }
  } catch {
    /* Missing and unsafe sources retain sourceText's null result. */
  }
  return entry;
}

const XML_ENTITIES = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };
const xmlUnescape = (s) =>
  s.replace(/&(?:#(\d+)|#x([0-9a-f]+)|(lt|gt|amp|quot|apos));/gi, (_, dec, hex, name) => {
    if (dec) return String.fromCodePoint(Number(dec));
    if (hex) return String.fromCodePoint(Number.parseInt(hex, 16));
    return XML_ENTITIES[name.toLowerCase()];
  });

const xmlSectionAt = (text, opening) => {
  if (text.startsWith('<!--', opening)) return { marker: '-->', length: 4 };
  if (text.startsWith('<![CDATA[', opening)) return { marker: ']]>', length: 9 };
  if (text.startsWith('<?', opening)) return { marker: '?>', length: 2 };
  return null;
};

function xmlTagClosing(text, opening) {
  let quote = null;
  let closing = opening + 1;
  for (; closing < text.length; closing++) {
    const character = text[closing];
    if (quote) {
      if (character === quote) quote = null;
    } else if (character === '"' || character === "'") quote = character;
    else if (character === '<') return -1;
    else if (character === '>') break;
  }
  return closing;
}

/** Shared linear XML tag cursor. Text in comments, CDATA and processing instructions is never a tag. */
function* xmlElementTags(xml, fromIndex = 0) {
  const text = String(xml);
  for (let cursor = fromIndex; cursor < text.length;) {
    const opening = text.indexOf('<', cursor);
    if (opening < 0) return;
    const section = xmlSectionAt(text, opening);
    if (section) {
      const end = text.indexOf(section.marker, opening + section.length);
      if (end < 0) {
        yield { invalid: true };
        return;
      }
      cursor = end + section.marker.length;
      continue;
    }
    const closing = xmlTagClosing(text, opening);
    if (closing < 0) {
      yield { invalid: true };
      return;
    }
    if (closing === text.length) {
      yield { invalid: true };
      return;
    }
    const tag = text.slice(opening + 1, closing);
    const name = /^\/?([A-Za-z_][\w:.-]*)(?=[\s/>]|$)/.exec(tag);
    yield {
      start: opening,
      end: closing + 1,
      name: name?.[1] ?? null,
      closing: tag.startsWith('/'),
      attributes: name ? tag.slice(name[0].length) : '',
    };
    cursor = closing + 1;
  }
}

/** Real element body boundaries; closing-tag text in CDATA/comments is never an element. */
export function componentContentSpan(xml, fromIndex = 0) {
  let opening = null;
  for (const tag of xmlElementTags(xml, fromIndex)) {
    if (tag.invalid) return null;
    if (tag.name !== 'content') continue;
    if (!opening && !tag.closing) opening = tag;
    else if (opening && tag.closing)
      return { openStart: opening.start, contentStart: opening.end, contentEnd: tag.start, closeEnd: tag.end };
  }
  return null;
}

function xmlText(raw) {
  const sections = /<!--[\s\S]*?-->|<!\[CDATA\[([\s\S]*?)\]\]>/g;
  let result = '';
  let from = 0;
  let section = sections.exec(raw);
  while (section) {
    result += xmlUnescape(raw.slice(from, section.index));
    if (section[1] !== undefined) result += section[1];
    from = sections.lastIndex;
    section = sections.exec(raw);
  }
  return result + xmlUnescape(raw.slice(from));
}

/** Exact real element identity; comments, CDATA and processing instructions are not records. */
export function componentIdentity(xml) {
  let attributes = null;
  for (const tag of xmlElementTags(xml)) {
    if (tag.invalid) return null;
    if (tag.name === 'powerpagecomponent' && !tag.closing) {
      if (attributes !== null) return null;
      attributes = tag.attributes;
    }
  }
  if (attributes === null) return null;
  const id = componentIdentityAttribute(attributes);
  if (id === null) return null;
  try {
    return xmlUnescape(id).trim().toLowerCase();
  } catch {
    return null;
  }
}

function componentIdentityAttribute(attributes) {
  const attribute = /([A-Za-z_:][\w:.-]*)\s*=\s*(["'])([\s\S]*?)\2/y;
  const ids = [];
  for (let offset = 0; offset < attributes.length;) {
    const parsed = readComponentAttribute(attributes, offset, attribute);
    if (parsed.invalid) return null;
    if (parsed.done) break;
    if (parsed.id !== undefined) ids.push(parsed.id);
    offset = parsed.offset;
  }
  return ids.length === 1 ? ids[0] : null;
}

function readComponentAttribute(attributes, offset, attribute) {
  while (offset < attributes.length && /\s/.test(attributes[offset])) offset++;
  if (offset === attributes.length) return { done: true };
  if (attributes[offset] === '/') {
    offset++;
    while (offset < attributes.length && /\s/.test(attributes[offset])) offset++;
    return offset === attributes.length ? { done: true } : { invalid: true };
  }
  attribute.lastIndex = offset;
  const parsed = attribute.exec(attributes);
  if (!parsed) return { invalid: true };
  return {
    offset: attribute.lastIndex,
    id: parsed[1] === 'powerpagecomponentid' ? parsed[3] : undefined,
  };
}

/** Whether the file is the component's own file of an export: in `powerpagecomponents/<guid>/`, with the same ID. */
export function isExportedComponent(xml, file) {
  if (!file || enhancedSolutionRoot(file) == null) return false;
  const id = path.basename(path.dirname(file)).toLowerCase();
  return /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/.test(id) && componentIdentity(xml) === id;
}

/** Classify the record payload independently from XML-envelope validity, without diagnostic source values. */
export function componentPayload(xml, file) {
  const span = componentContentSpan(xml);
  if (!span) return { status: 'absent' };
  if (componentContentSpan(xml, span.closeEnd)) return { status: 'unsupported' };
  try {
    const text = xmlText(xml.slice(span.contentStart, span.contentEnd));
    if (!text.trim()) {
      // Only a PAC export in its component folder supplies the identity of a benign empty envelope.
      // A loose document with a missing payload still needs investigation.
      if (isExportedComponent(xml, file)) return { status: 'placeholder' };
      return { status: 'empty' };
    }
    const value = JSON.parse(text);
    return value && typeof value === 'object' && !Array.isArray(value)
      ? { status: 'record', value }
      : { status: 'unsupported' };
  } catch {
    return { status: 'invalid' };
  }
}

/** The JSON held in <content> of a powerpagecomponent.xml, or null. */
export function componentContent(xml) {
  return componentPayload(xml).value ?? null;
}

const ENVELOPE_FIELDS = new Set([
  'powerpagecomponenttype',
  'name',
  'statecode',
  'statuscode',
  'powerpagesiteid',
  'powerpagesitelanguageid',
  'websiteid',
]);

function openEnvelopeTag(state, tag) {
  if (tag.name === 'powerpagecomponent' && state.stack.length === 0) state.roots++;
  const selfClosing = /\/\s*$/.test(tag.attributes);
  if (state.stack.length === 1 && state.stack[0] === 'powerpagecomponent' && ENVELOPE_FIELDS.has(tag.name)) {
    if (selfClosing) {
      if (Object.hasOwn(state.result, tag.name)) return false;
      state.result[tag.name] = '';
    } else state.pending = { name: tag.name, start: tag.end };
  }
  if (!selfClosing) state.stack.push(tag.name);
  return true;
}

function closeEnvelopeTag(state, tag, xml) {
  if (state.stack.pop() !== tag.name) return false;
  if (state.pending?.name !== tag.name || state.stack.length !== 1) return true;
  if (Object.hasOwn(state.result, tag.name)) return false;
  const raw = xml.slice(state.pending.start, tag.start);
  state.result[tag.name] =
    tag.name.endsWith('siteid') || tag.name === 'powerpagesitelanguageid'
      ? (nestedElementText(raw, tag.name) ?? xmlText(raw))
      : xmlText(raw);
  state.pending = null;
  return true;
}

/**
 * Direct component envelope fields; comments, CDATA and JSON content never supply metadata tags. Null for a
 * malformed envelope, including a field with a character reference outside Unicode (`&#x110000;`).
 */
export function componentEnvelope(xml) {
  const state = { stack: [], result: {}, pending: null, roots: 0 };
  try {
    for (const tag of xmlElementTags(xml)) {
      if (tag.invalid || !tag.name) return null;
      if (tag.closing) {
        if (!closeEnvelopeTag(state, tag, xml)) return null;
      } else if (!openEnvelopeTag(state, tag)) return null;
    }
  } catch {
    return null;
  }
  return state.roots === 1 && state.stack.length === 0 ? state.result : null;
}

/** Reader for one field of a component, usable as `extract` of an inline source. */
const componentField = (field) => (xml) => {
  const content = componentContent(xml);
  if (!content) return null;
  const value = content[field];
  return typeof value === 'string' ? value : '';
};

// powerpagecomponenttype values of the enhanced data model that matter here
// powerpagecomponenttype of a site setting (mirage/lib/portal-component-types.mjs).
const ENHANCED_SITE_SETTING = 9;
const COMPONENT = {
  WEB_PAGE: 2,
  WEB_FILE: 3,
  SHORTCUT: 32,
  WEB_LINK_SET: 4,
  WEB_LINK: 5,
  CONTENT_SNIPPET: 7,
  WEB_TEMPLATE: 8,
  BASIC_FORM: 15,
  BASIC_FORM_METADATA: 16,
  LIST: 17,
  ADVANCED_FORM: 19,
  ADVANCED_FORM_STEP: 20,
  ADVANCED_FORM_METADATA: 21,
};
const PREVIEW_FIELDS = new Map([
  [COMPONENT.WEB_PAGE, ['customjavascript', 'customcss', 'copy', 'summary']],
  [COMPONENT.CONTENT_SNIPPET, ['value']],
  [COMPONENT.WEB_TEMPLATE, ['source']],
  [COMPONENT.BASIC_FORM, ['customjavascript']],
  [COMPONENT.LIST, ['customjavascript']],
  [COMPONENT.ADVANCED_FORM_STEP, ['customjavascript']],
]);
function isInactiveEnhancedSource(type, stepId, formId, inactiveSteps, inactiveForms) {
  return (
    [COMPONENT.BASIC_FORM_METADATA, COMPONENT.ADVANCED_FORM_METADATA, COMPONENT.ADVANCED_FORM_STEP].includes(type) &&
    (inactiveSteps.has(stepId) || inactiveForms.has(String(formId ?? '').toLowerCase()))
  );
}
function isEnhancedNonInlineType(type) {
  return [
    COMPONENT.SHORTCUT,
    COMPONENT.WEB_LINK_SET,
    COMPONENT.WEB_LINK,
    COMPONENT.BASIC_FORM_METADATA,
    COMPONENT.ADVANCED_FORM_METADATA,
    COMPONENT.ADVANCED_FORM,
  ].includes(type);
}
function isInactiveLanguagePage(component, inactivePages) {
  return (
    component.type === COMPONENT.WEB_PAGE &&
    component.content.isroot === false &&
    inactivePages.has(String(component.content.rootwebpageid ?? '').toLowerCase())
  );
}
function enhancedInlineFields(type) {
  let fields = [['content-snippet', 'value', 'markup']];
  if (type === COMPONENT.WEB_PAGE)
    fields = [
      ['page-js', 'customjavascript', 'block', 'script'],
      ['page-css', 'customcss', 'block', 'style'],
      ['page-copy', 'copy', 'markup'],
      ['page-summary', 'summary', 'markup'],
    ];
  else if (type === COMPONENT.WEB_TEMPLATE) fields = [['web-template', 'source', 'markup']];
  else if (type === COMPONENT.BASIC_FORM) fields = [['basic-form-js', 'customjavascript', 'block', 'script']];
  else if (type === COMPONENT.LIST) fields = [['list-js', 'customjavascript', 'block', 'script']];
  else if (type === COMPONENT.ADVANCED_FORM_STEP)
    fields = [['advanced-form-step-js', 'customjavascript', 'block', 'script']];
  return fields;
}
function enhancedMarkupField(xml, source, field) {
  const content = componentContent(xml);
  if (!content) return null;
  let text = content[field];
  if (source.jsonPath) {
    try {
      const localized = JSON.parse(text);
      if (source.lcid != null && atPath(localized, [...source.jsonPath.slice(0, -1), 'LCID']) !== source.lcid)
        return null;
      text = atPath(localized, source.jsonPath);
    } catch {
      return null;
    }
  }
  if (text == null) return '';
  return typeof text === 'string' ? text : null;
}
/** A source of one page: its URL decides where it is laid over, and an unresolved URL blocks its preview. */
export const isPageSource = (source) => source.kind.startsWith('page-') || source.pageField === true;
const COMPONENT_MARKUP_FIELDS = new Map([
  [COMPONENT.WEB_PAGE, ['title']],
  [COMPONENT.WEB_FILE, ['summary']],
  [COMPONENT.SHORTCUT, ['description']],
  [COMPONENT.WEB_LINK_SET, ['copy']],
  [COMPONENT.WEB_LINK, ['description']],
  [COMPONENT.BASIC_FORM, ['instructions']],
  [COMPONENT.BASIC_FORM_METADATA, ['description', 'label', 'validationregularexpressionerrormessage']],
  [COMPONENT.ADVANCED_FORM_STEP, ['title']],
  [COMPONENT.ADVANCED_FORM_METADATA, ['description', 'label', 'validationregularexpressionerrormessage']],
]);
const CLASSIC_METADATA =
  /(?:^(?:website|websiteaccess|webrole|webpagerule|urlhistory|forumthreadtype|sitesetting|sitemarker|publishingstate|websitelanguage|tag|adplacement|shortcut|redirect|ad)\.yml$|(?:^|\/)[^/]+\.(?:webpage|webfile|contentsnippet|webtemplate|basicform|basicformmetadata|advancedform|advancedformstep|advancedformmetadata|list|pagetemplate|tablepermission|entitypermission|columnpermissionprofile|columnpermission|weblink|weblinkset|poll|pollplacement|polloption|forum|forumpermission|forumaccesspermission|webrole|webpagelanguage|websitelanguage|sitemarker|sitesetting|publishingstate|webpageaccesscontrolrule|websiteaccess|redirect|shortcut|deployment|botconsumer|cloudflowconsumer|serverlogic|uxcomponent|pollplacement|adplacement|publishingstatetransitionrule|portallanguage|sourcefile)\.yml$)/i; // NOSONAR: regex kept: a rewrite would change matches or captures
/** Enhanced site and language documents configure the live host, rather than page overlays. */
export const isEnhancedSiteMetadata = (relative) =>
  /(?:^|\/)powerpagesite(?:s|languages)\.xml$/i.test(relative.replaceAll('\\', '/'));
/** The solution root of an enhanced component file: the directory that holds its powerpagecomponents/ folder. */
export function enhancedSolutionRoot(componentFile) {
  const folder = path.dirname(path.dirname(componentFile));
  return /^powerpagecomponents$/i.test(path.basename(folder)) ? path.dirname(folder) : null;
}
/**
 * Where an unpacked Solution keeps its site and language records: Assets/ (or the root) of the directory that holds
 * powerpagecomponents/. Lense and Mirage read site metadata only there, so a stray copy elsewhere names no site.
 */
export const isEnhancedSiteMetadataSource = (solutionRoot, file) =>
  /^(?:assets\/)?powerpagesite(?:s|languages)\.xml$/i.test(path.relative(solutionRoot, file).replaceAll('\\', '/'));
/** Portal metadata filenames, excluding unrelated YAML/XML notes in the checkout. */
export const isPortalMetadata = (relative) =>
  CLASSIC_METADATA.test(yamlName(relative.replaceAll('\\', '/'))) ||
  /^powerpagecomponents\/[^/]+\/powerpagecomponent\.xml$/i.test(relative.replaceAll('\\', '/')) ||
  isEnhancedSiteMetadata(relative);
const stableValue = (value) =>
  JSON.stringify(value, (_key, item) =>
    item && typeof item === 'object' && !Array.isArray(item)
      ? Object.fromEntries(
          Object.keys(item)
            .sort(/* NOSONAR: preserve default string coercion */)
            .map((key) => [key, item[key]]),
        )
      : item,
  );
const componentOuter = (xml) => {
  const span = componentContentSpan(xml);
  return (span ? xml.slice(0, span.contentStart) + xml.slice(span.contentEnd) : xml).replace(/>\s+</g, '><').trim();
};

export class PortalModel {
  /**
   * @param {string} sourceDir absolute path of the extract
   */
  constructor(sourceDir, { yamlCache, xmlCache } = {}) {
    this.sourceDir = path.resolve(sourceDir);
    this.yamlCache = yamlCache ?? new Map();
    this.xmlCache = xmlCache ?? new Map();
    this.warnings = [];
    this.load();
  }

  /** Bounded metadata prefetch avoids serial disk reads during production startup. */
  static async create(sourceDir) {
    sourceDir = path.resolve(sourceDir);
    const enhanced = detectFormat(sourceDir) === 'enhanced';
    const roots = enhanced
      ? ['powerpagecomponents']
      : [
          ...new Set([
            'web-files',
            ...INLINE_KINDS.map((kind) => kind.dir),
            ...YAML_MARKUP_KINDS.map((kind) => kind.dir).filter(Boolean),
          ]),
        ];
    const candidates = await walkAsync(roots.map((dir) => path.join(sourceDir, dir)));
    const files = enhanced
      ? candidates.filter((file) => path.basename(file) === 'powerpagecomponent.xml')
      : [
          ...yamlFileNames(path.join(sourceDir, 'website.yml')),
          ...YAML_MARKUP_KINDS.filter((kind) => kind.file).flatMap((kind) =>
            yamlFileNames(path.join(sourceDir, kind.file)),
          ),
          ...candidates.filter((file) =>
            /\.(?:webpage|webfile|basicform|basicformmetadata|list|advancedform|advancedformstep|advancedformmetadata|webtemplate|contentsnippet|weblinkset|weblink|poll|shortcut)\.ya?ml$/.test(
              file,
            ),
          ),
        ];
    const cache = new Map();
    const realRoot = fs.promises.realpath(sourceDir).catch(() => null);
    await orderedMap(files, 16, async (file) => {
      const before = await sourceFileStatAsync(realRoot, file);
      if (!before) return;
      let text;
      try {
        text = await fs.promises.readFile(file, 'utf8');
      } catch {
        return;
      }
      const after = await sourceFileStatAsync(realRoot, file);
      if (!after || statKey(before) !== statKey(after)) return;
      cache.set(
        file,
        enhanced
          ? { stamp: fileStamp(after), text }
          : {
              stamp: fileStamp(after),
              value: parseYaml(
                text,
                yamlName(path.basename(file)) === 'shortcut.yml' ||
                  /\.(?:basicformmetadata|advancedformmetadata|weblink|shortcut)\.ya?ml$/.test(file),
              ),
            },
      );
    });
    // The regular load re-enumerates directories and revalidates every cached file, covering
    // additions, atomic saves and link replacements that happened while prefetch was running.
    return new PortalModel(sourceDir, enhanced ? { xmlCache: cache } : { yamlCache: cache });
  }

  load() {
    indexingPass(() => this.#load());
  }

  #load() {
    this.warnings = [];
    this.format = detectFormat(this.sourceDir);
    this.ambiguousSite = false;
    this.pagePathCache = new Map();
    /** content page id -> root page id (enhanced format) */
    this.pageAlias = new Map();
    this.componentPages = new Map();
    this.pageByDir = new Map();
    this.inventory = new Map();
    this.fileInventory = new Set();
    this.currentYaml = new Map();
    this.duplicateWebFileUrls = new Set();
    /** URL key -> {file, rel} of web files the export holds as inactive (statecode 1): the portal does not serve them */
    this.inactiveWebFileUrls = new Map();
    /** site setting name -> value; read for the HTTP/* response headers of local web files */
    this.siteSettings = {};
    /** root pages that are inactive: their language copies are not served either */
    this.inactivePages = new Set();
    this.inactiveForms = new Set();
    this.inactiveSteps = new Set();
    this.stepForms = new Map();
    this.inactiveSources = [];
    if (this.format === 'enhanced') {
      this.#loadEnhanced();
      this.#loadLanguages();
      this.yamlCache.clear();
      return;
    }
    this.xmlCache.clear();
    // A .powerpages-site export keeps PAC folders and side files with unprefixed keys and id:.
    this.shortKey = yamlKeyStyle(this.sourceDir) === 'short';
    const website = path.join(this.sourceDir, 'website.yml');
    this.website = this.#readYaml(yamlFileNames(website).find((file) => fs.existsSync(file)) ?? website);
    this.#loadPages();
    this.#loadWebFiles();
    this.#loadInlineSources();
    this.#loadLanguages();
    this.#loadSiteSettings();
    for (const file of this.yamlCache.keys()) {
      if (!this.currentYaml.has(file)) this.yamlCache.delete(file);
    }
  }

  // Language prefixes come from exported metadata or explicit localized source names.
  // Never assume that an arbitrary two-letter page slug denotes a language.
  #loadLanguages() {
    const urls = new Map();
    for (const page of this.pages.values()) {
      const url = this.pagePath(page.id);
      if (url) urls.set(urlKey(url), [...(urls.get(urlKey(url)) ?? []), page]);
    }
    for (const [url, pages] of urls)
      if (pages.length > 1) this.warnings.push(`duplicate page URL ${url}: ${pages.map(pageLabel).join(', ')}`);
    this.languageCodes = new Set();
    this.pagePaths = new Set(
      [...this.pages.values()]
        .map((page) => this.pagePath(page.id))
        .filter(Boolean)
        .map(urlKey),
    );
    const add = (code) => addLanguageCode(this.languageCodes, code);
    const { languageRows, portalRows } = this.#readLanguageRows();
    const languageLabels = new Map();
    for (const row of languageRows) this.#indexLanguageRow(row, portalRows, languageLabels, add);
    for (const source of this.inlineSources)
      if (source.pageLayer && source.pageLayer !== 'root')
        source.pageLayer =
          languageLabels.get(source.pageLayer.replace(/[{}]/g, '').toLowerCase()) ?? 'localized ' + source.pageLayer;
    // Some PAC extracts omit language records but retain explicit en-US/fr-FR filenames.
    for (const source of this.inlineSources)
      add(
        /\.([a-z]{2,3}(?:-[a-z0-9]{2,8})+)\.(?:webpage|contentsnippet)\./i.exec(source.rel)?.[1] ??
          /\/content-pages\/([a-z]{2,3}(?:-[a-z0-9]{2,8})+)\//i.exec(source.rel)?.[1],
      );
  }

  // Site settings of a PAC export: sitesetting.yml (a list), or one .sitesetting.yml per setting (.powerpages-site).
  #loadSiteSettings() {
    const rows = [];
    for (const list of yamlFileNames(path.join(this.sourceDir, 'sitesetting.yml')))
      if (fs.existsSync(list)) rows.push(...[this.#readYaml(list, true)].flat());
    for (const file of this.#files(path.join(this.sourceDir, 'site-settings')))
      if (/\.sitesetting\.ya?ml$/i.test(file)) rows.push(this.#readYaml(file));
    for (const row of rows) {
      if (!row || row.__error || Number(yamlValue(row, 'statecode') ?? 0) === 1) continue;
      const name = yamlValue(row, 'name');
      if (typeof name === 'string' && name) this.siteSettings[name] = String(yamlValue(row, 'value') ?? '');
    }
  }

  #readLanguageRows() {
    const languageRows = [];
    const portalRows = [];
    const candidates = fs.readdirSync(this.sourceDir, { withFileTypes: true }).flatMap((entry) => {
      if (entry.isFile()) return [path.join(this.sourceDir, entry.name)];
      if (entry.isDirectory() && /^(?:Assets|(?:web-?site|portal|powerpage-?site)-?languages?)$/i.test(entry.name))
        return this.#files(path.join(this.sourceDir, entry.name));
      return [];
    });
    for (const file of candidates) {
      const name = path.basename(file);
      if (
        /^(?:websitelanguage|portallanguage)\.ya?ml$/i.test(name) ||
        /\.(?:websitelanguage|portallanguage)\.ya?ml$/i.test(name)
      ) {
        const rows = [this.#readYaml(file, true)]
          .flat()
          .filter((row) => row && !row.__error && Number(yamlValue(row, 'statecode') ?? 0) !== 1);
        (/portallanguage/i.test(name) ? portalRows : languageRows).push(...rows);
      }
      if (
        name.toLowerCase() === 'powerpagesitelanguages.xml' &&
        isEnhancedSiteMetadataSource(this.sourceDir, file) &&
        isSourceFile(this.sourceDir, file)
      )
        this.#readLanguageXmlRows(file, languageRows);
    }
    return { languageRows, portalRows };
  }

  #readLanguageXmlRows(file, languageRows) {
    const xml = fs.readFileSync(file, 'utf8');
    for (const match of xml.matchAll(/<powerpagesitelanguage\b[^>]*>([\s\S]*?)<\/powerpagesitelanguage>/g)) {
      if (/<statecode>\s*1\s*</.test(match[1])) continue;
      const content = componentContent(match[1]) ?? {};
      languageRows.push({
        ...content,
        id: /\bpowerpagesitelanguageid="([^"]+)"/.exec(match[0])?.[1],
        languagecode: /<languagecode>([^<]+)<\/languagecode>/.exec(match[1])?.[1] ?? content.languagecode,
        name: /<name>([^<]+)<\/name>/.exec(match[1])?.[1] ?? content.name,
      });
    }
  }

  #indexLanguageRow(row, portalRows, languageLabels, add) {
    const reference = String(yamlValue(row, 'portallanguageid')?.id ?? yamlValue(row, 'portallanguageid') ?? '')
      .replace(/[{}]/g, '')
      .toLowerCase();
    const linked = portalRows.find(
      (item) =>
        String(yamlValue(item, 'portallanguageid') ?? item.id ?? '')
          .replace(/[{}]/g, '')
          .toLowerCase() === reference,
    );
    const code =
      yamlValue(row, 'languagecode') ??
      yamlValue(linked, 'languagecode') ??
      portalLanguage({ name: yamlValue(row, 'name') })?.code;
    add(code);
    if (code)
      languageLabels.set(
        String(yamlValue(row, 'websitelanguageid') ?? row.id ?? '')
          .replace(/[{}]/g, '')
          .toLowerCase(),
        code,
      );
  }

  #files(dir) {
    if (!this.inventory.has(dir)) {
      const files = walk(dir);
      this.inventory.set(dir, files);
      for (const file of files) this.fileInventory.add(file);
    }
    return this.inventory.get(dir);
  }

  #readYaml(file, allowSequence = false) {
    if (this.currentYaml.has(file)) return this.currentYaml.get(file);
    let value;
    try {
      const stat = sourceFileStat(this.sourceDir, file);
      if (!stat) throw new Error('metadata is missing or outside the extract');
      const stamp = fileStamp(stat);
      const cached = this.yamlCache.get(file);
      value = cached?.stamp === stamp ? cached.value : readYaml(file, allowSequence);
      this.yamlCache.set(file, { stamp, value });
    } catch (err) {
      value = { __error: err.message };
      this.yamlCache.delete(file);
    }
    if (value.__error)
      this.warnings.push(`${path.relative(this.sourceDir, file).replaceAll('\\', '/')}: ${value.__error}`);
    this.currentYaml.set(file, value);
    return value;
  }

  #indexPageComponents(pageId, components) {
    for (const component of components.filter(Boolean)) {
      const id = String(component).toLowerCase();
      if (!this.componentPages.has(id)) this.componentPages.set(id, new Set());
      this.componentPages.get(id).add(pageId);
    }
  }

  #loadEnhanced() {
    this.website = {};
    this.pages = new Map();
    this.webFiles = [];
    this.webFileByUrl = new Map();
    this.inlineSources = [];
    this.inactiveWebFileComponents = [];
    const siteIds = this.#enhancedSiteIds();
    const components = this.#readEnhancedComponents(siteIds);
    try {
      assertSingleEnhancedSite(this.sourceDir, siteIds);
    } catch (error) {
      this.ambiguousSite = true;
      this.siteSettings = {};
      throw error;
    }
    this.#indexEnhancedPages(components);
    for (const component of components) this.#indexEnhancedSource(component);
    for (const { content, rel } of this.inactiveWebFileComponents) {
      const parentPath = this.pagePath(content.parentpageid);
      if (parentPath == null || content.partialurl == null) continue;
      const key = urlKey(joinUrl(parentPath, content.partialurl));
      if (!this.webFileByUrl.has(key))
        this.inactiveWebFileUrls.set(key, {
          file: path.join(this.sourceDir, 'powerpagecomponents', rel, 'powerpagecomponent.xml'),
        });
    }
    this.webFiles.sort((a, b) => String(a.url).localeCompare(String(b.url), 'en'));
  }

  #enhancedSiteIds() {
    const files = fs.readdirSync(this.sourceDir, { withFileTypes: true }).flatMap((entry) => {
      const file = path.join(this.sourceDir, entry.name);
      if (entry.isDirectory() && /^assets$/i.test(entry.name)) return this.#files(file);
      return entry.isFile() ? [file] : [];
    });
    const ids = [];
    for (const file of files) {
      // The enhanced format reads its components from sourceDir/powerpagecomponents: sourceDir is the solution root.
      if (!isEnhancedSiteMetadataSource(this.sourceDir, file) || !isSourceFile(this.sourceDir, file)) continue;
      const isLanguage = /powerpagesitelanguages\.xml$/i.test(file);
      const kind = isLanguage ? 'powerpagesitelanguage' : 'powerpagesite';
      try {
        const records = enhancedPortalRecords(fs.readFileSync(file, 'utf8'), kind);
        ids.push(...records.map((record) => (isLanguage ? enhancedSiteLookup(record) : record.attrs.powerpagesiteid)));
      } catch (error) {
        this.warnings.push(`${path.relative(this.sourceDir, file)}: ${error.message}`);
      }
    }
    return ids;
  }

  #readEnhancedComponents(siteIds) {
    const base = path.join(this.sourceDir, 'powerpagecomponents');
    const components = [];
    const seenFiles = new Set();
    for (const entry of fs.readdirSync(base, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      this.#readEnhancedComponent(base, entry, seenFiles, components, siteIds);
    }
    for (const file of this.xmlCache.keys()) {
      if (!seenFiles.has(file)) this.xmlCache.delete(file);
    }
    for (const c of components) {
      if (c.type === COMPONENT.ADVANCED_FORM_STEP && c.content.webform)
        this.stepForms.set(c.id, String(c.content.webform).toLowerCase());
    }
    return components;
  }

  #readEnhancedComponent(base, entry, seenFiles, components, siteIds) {
    const dir = path.join(base, entry.name);
    const file = path.join(dir, 'powerpagecomponent.xml');
    let xml;
    try {
      const stat = sourceFileStat(this.sourceDir, file);
      if (!stat) {
        this.warnings.push(
          `powerpagecomponents/${entry.name}/powerpagecomponent.xml: component is missing or outside the extract`,
        );
        return;
      }
      seenFiles.add(file);
      const stamp = fileStamp(stat);
      const cached = this.xmlCache.get(file);
      xml = cached?.stamp === stamp ? cached.text : fs.readFileSync(file, 'utf8');
      this.xmlCache.set(file, { stamp, text: xml });
    } catch {
      return;
    }
    const envelope = componentEnvelope(xml);
    if (!envelope) {
      this.warnings.push(`powerpagecomponents/${entry.name}/powerpagecomponent.xml: malformed component XML`);
      return;
    }
    siteIds.push(envelope.powerpagesiteid || envelope.websiteid);
    const payload = componentPayload(xml, file);
    if (payload.status === 'placeholder') return;
    const type = Number(envelope.powerpagecomponenttype);
    const inactive = Number(envelope.statecode) === 1;
    // Site setting (component type 9): name and content.value; only read for local web file response headers.
    if (type === ENHANCED_SITE_SETTING) {
      const name = envelope.name?.trim();
      if (payload.status === 'invalid')
        this.warnings.push(`powerpagecomponents/${entry.name}/powerpagecomponent.xml: <content> is not a JSON object`);
      const value = payload.value?.value;
      if (!inactive && name && value != null) this.siteSettings[name] = String(value);
      return;
    }
    if (!Object.values(COMPONENT).includes(type)) return;
    if (inactive) {
      if (type === COMPONENT.WEB_FILE)
        this.inactiveWebFileComponents.push({ content: componentContent(xml) ?? {}, rel: entry.name });
      this.#markInactiveEnhancedComponent(type, entry.name, xml);
      return;
    }
    this.#appendEnhancedComponent(entry, dir, file, xml, type, components, payload.value);
  }

  #markInactiveEnhancedComponent(type, name, xml) {
    if (type === COMPONENT.WEB_PAGE) this.inactivePages.add((componentIdentity(xml) ?? name).toLowerCase());
    if ([COMPONENT.BASIC_FORM, COMPONENT.ADVANCED_FORM].includes(type))
      this.inactiveForms.add((componentIdentity(xml) ?? name).toLowerCase());
    if (type === COMPONENT.ADVANCED_FORM_STEP) this.inactiveSteps.add((componentIdentity(xml) ?? name).toLowerCase());
  }

  #appendEnhancedComponent(entry, dir, file, xml, type, components, content) {
    const attachment = /<filecontent\b([^>]*)>([\s\S]*?)<\/filecontent>/.exec(xml);
    if (!content)
      this.warnings.push(`powerpagecomponents/${entry.name}/powerpagecomponent.xml: <content> is not a JSON object`);
    const decode = (value) => {
      try {
        return xmlUnescape(value);
      } catch {
        this.warnings.push(`powerpagecomponents/${entry.name}/powerpagecomponent.xml: invalid XML character entity`);
        return value;
      }
    };
    components.push({
      id: (componentIdentity(xml) ?? entry.name).toLowerCase(),
      type,
      name: decode(/<name>([\s\S]*?)<\/name>/.exec(xml)?.[1] ?? ''),
      content: content ?? {},
      languageId:
        content?.webpagelanguageid?.id ??
        content?.webpagelanguageid ??
        nestedElementText(xml, 'powerpagesitelanguageid'),
      dir,
      file,
      rel: `powerpagecomponents/${entry.name}/powerpagecomponent.xml`,
      attachment: attachment
        ? { mimeType: /\bmimetype="([^"]*)"/.exec(attachment[1])?.[1] ?? null, name: decode(attachment[2]).trim() }
        : null,
    });
  }

  #indexEnhancedPages(components) {
    // pages: the URL tree lives on root pages; a language copy points at its root
    for (const c of components) {
      if (c.type !== COMPONENT.WEB_PAGE) continue;
      const root = c.content.rootwebpageid ? String(c.content.rootwebpageid).toLowerCase() : null;
      this.#indexPageComponents(c.id, [c.content.entityform, c.content.webform, c.content.entitylist]);
      if (c.content.isroot === false && root) {
        this.pageAlias.set(c.id, root);
        continue;
      }
      this.pages.set(c.id, {
        id: c.id,
        partialUrl: String(c.content.partialurl ?? ''),
        parentId: c.content.parentpageid ? String(c.content.parentpageid).toLowerCase() : null,
        name: c.name,
        dir: c.dir,
        components: [c.content.entityform, c.content.webform, c.content.entitylist]
          .filter(Boolean)
          .map((id) => String(id).toLowerCase()),
      });
    }
    for (const page of this.pages.values()) {
      if (this.pagePath(page.id) == null)
        this.warnings.push(
          `${path.relative(this.sourceDir, page.dir).replaceAll('\\', '/')}: missing parent page or a cycle in the page hierarchy`,
        );
    }
  }

  #indexEnhancedSource(c) {
    const stepId = String(c.content.webformstep ?? '').toLowerCase();
    const formId = c.content.entityform ?? c.content.webform ?? this.stepForms.get(stepId);
    if (isInactiveEnhancedSource(c.type, stepId, formId, this.inactiveSteps, this.inactiveForms)) {
      this.inactiveSources.push({ file: c.file, rel: c.rel });
      return;
    }
    this.#addEnhancedMarkupSources(c, formId);
    if (c.type === COMPONENT.WEB_FILE) {
      this.#addEnhancedWebFile(c);
      return;
    }
    if (isEnhancedNonInlineType(c.type)) return;
    if (isInactiveLanguagePage(c, this.inactivePages)) {
      this.inactiveSources.push({ file: c.file, rel: c.rel });
      return;
    }
    this.#addEnhancedInlineSources(c, enhancedInlineFields(c.type));
  }

  #addEnhancedMarkupSources(c, formId) {
    const page = c.type === COMPONENT.WEB_PAGE;
    // A language copy whose root page is inactive is not rendered; #indexEnhancedSource reports it.
    if (page && isInactiveLanguagePage(c, this.inactivePages)) return;
    // A page title is text, written HTML-encoded into the <title> element of its own page (as Mirage's shell does).
    const placement = page
      ? { encoding: 'html-text', pageField: true, pageUrl: this.pagePath(c.id), usedOn: [] }
      : { pageUrl: null, usedOn: this.pagesShowing(c.type === COMPONENT.BASIC_FORM ? c.id : formId) };
    for (const field of COMPONENT_MARKUP_FIELDS.get(c.type) ?? []) {
      for (const value of markupValues(c.content[field])) {
        const source = {
          kind: 'metadata-markup',
          mode: 'markup',
          tag: null,
          file: c.file,
          sourceDir: this.sourceDir,
          rel: `${c.rel}#${field}${value.jsonPath ? '.' + value.jsonPath.join('.') : ''}`,
          label: `${c.name} (${field})`,
          field,
          fieldPath: [field],
          componentId: c.id,
          ...value,
          ...placement,
          usedOn: [...placement.usedOn],
        };
        source.extract = (xml) => enhancedMarkupField(xml, source, field);
        this.inlineSources.push(source);
      }
    }
  }

  #addEnhancedWebFile(c) {
    const parentPath = this.pagePath(c.content.parentpageid);
    const attachmentRoot = path.join(c.dir, 'filecontent');
    const file = c.attachment?.name ? path.resolve(attachmentRoot, c.attachment.name) : null;
    let contentFile = null;
    if (file) {
      try {
        if (inside(realDirectory(attachmentRoot), realFile(file).real) && isSourceFile(this.sourceDir, file))
          contentFile = file;
      } catch {
        /* missing or unsafe attachment */
      }
    }
    const entry = {
      id: c.id,
      name: c.name,
      yml: c.file,
      file: contentFile,
      partialUrl: c.content.partialurl,
      parentPageId: c.content.parentpageid ?? null,
      url: parentPath == null || c.content.partialurl == null ? null : joinUrl(parentPath, c.content.partialurl),
      mimeType: c.attachment?.mimeType ?? null,
      contentDisposition: c.content.contentdisposition ?? null,
      fileName: c.attachment?.name ?? null,
      problem: null,
    };
    if (!entry.file) entry.problem = 'no regular content file safely inside filecontent/';
    else if (entry.url == null) entry.problem = 'no parent page, cannot build the URL';
    this.#addWebFile(entry, `${c.rel} (${c.name})`);
  }

  /* NOSONAR: single-pass routine, splitting it would change shared state */ #addEnhancedInlineSources(c, fields) {
    for (const [kind, field, mode, tag] of fields) {
      let pageLayer;
      if (c.type === COMPONENT.WEB_PAGE) {
        if (c.content.isroot === false && c.content.rootwebpageid) pageLayer = String(c.languageId ?? c.id);
        else pageLayer = 'root';
      }
      let usedOn = [];
      if (c.type === COMPONENT.BASIC_FORM || c.type === COMPONENT.LIST) usedOn = this.pagesShowing(c.id);
      else if (c.type === COMPONENT.ADVANCED_FORM_STEP) usedOn = this.pagesShowing(c.content.webform);
      this.inlineSources.push({
        kind,
        mode,
        tag: tag ?? null,
        file: c.file,
        sourceDir: this.sourceDir,
        // several sources share one XML file; the field keeps them apart
        rel: `${c.rel}#${field}`,
        label: `${c.name} (${field})`,
        field,
        componentId: c.id,
        exists: Object.hasOwn(c.content, field),
        pageLayer,
        renders: !(c.type === COMPONENT.WEB_PAGE && [...this.pageAlias.values()].includes(c.id)),
        extract: componentField(field),
        pageUrl: c.type === COMPONENT.WEB_PAGE ? this.pagePath(c.id) : null,
        usedOn,
        snippetName: c.type === COMPONENT.CONTENT_SNIPPET ? c.name : undefined,
      });
    }
  }

  /** Registers a web file under its URL, or records why it cannot be served. */
  #addWebFile(entry, label) {
    this.webFiles.push(entry);
    if (entry.problem) {
      this.warnings.push(`${label}: ${entry.problem}`);
      return;
    }
    const key = urlKey(entry.url);
    const existing = this.webFileByUrl.get(key);
    if (existing || this.duplicateWebFileUrls.has(key)) {
      entry.problem = `duplicate URL ${entry.url}; ambiguous local overrides are disabled`;
      if (existing) existing.problem = entry.problem;
      this.duplicateWebFileUrls.add(key);
      this.webFileByUrl.delete(key);
      this.warnings.push(`${label}: ${entry.problem}`);
      return;
    }
    this.webFileByUrl.set(key, entry);
  }

  #loadPages() {
    /** @type {Map<string, {id:string, partialUrl:string, parentId:string|null, name:string, dir:string, isRoot:boolean}>} */
    this.pages = new Map();
    const pagesDir = path.join(this.sourceDir, 'web-pages');
    const pageRecords = this.#files(pagesDir)
      .filter((file) => /\.webpage\.ya?ml$/.test(file))
      .map((file) => ({ file, y: this.#readYaml(file) }));
    // A language record can explicitly identify a root exported in content-pages.
    // Folder placement alone must neither erase that identity nor create an orphan route.
    const referencedRoots = new Set(
      pageRecords.flatMap(({ y }) => {
        const root = yamlValue(y, 'rootwebpageid'),
          id = yamlId(y, 'webpage');
        return id &&
          root &&
          String(root).toLowerCase() !== String(id).toLowerCase() &&
          yamlValue(y, 'webpagelanguageid') &&
          Number(yamlValue(y, 'statecode')) !== 1
          ? [String(root).toLowerCase()]
          : [];
      }),
    );
    for (const { file, y } of pageRecords) this.#loadPageRecord(file, y, referencedRoots);
    this.pagePathCache = new Map();
    for (const page of this.pages.values()) {
      if (this.pagePath(page.id) == null)
        this.warnings.push(
          `web-pages/${path.basename(page.dir)}: missing parent page or a cycle in the page hierarchy`,
        );
    }
  }

  #loadPageRecord(file, y, referencedRoots) {
    if (!yamlId(y, 'webpage')) return;
    const id = String(yamlId(y, 'webpage')).toLowerCase();
    if (Number(yamlValue(y, 'statecode')) === 1) {
      this.inactivePages.add(id);
      return;
    }
    const components = [yamlValue(y, 'entityform'), yamlValue(y, 'webform'), yamlValue(y, 'entitylist')]
      .filter(Boolean)
      .map((value) => String(value).toLowerCase());
    this.#indexPageComponents(id, components);
    const rootId = yamlValue(y, 'rootwebpageid') ? String(yamlValue(y, 'rootwebpageid')).toLowerCase() : null;
    if (rootId && rootId !== id) {
      this.pageAlias.set(id, rootId);
      return;
    }
    // Only an independent active language reference establishes a displaced root.
    if (
      (path.basename(path.dirname(file)) === 'content-pages' ||
        path.basename(path.dirname(path.dirname(file))) === 'content-pages') &&
      !(!rootId && !yamlValue(y, 'webpagelanguageid') && referencedRoots.has(id))
    ) {
      this.warnings.push(
        `${path.relative(this.sourceDir, file).replaceAll('\\', '/')}: language page has no root page`,
      );
      return;
    }
    this.pages.set(id, {
      id,
      partialUrl: String(yamlValue(y, 'partialurl') ?? ''),
      parentId: yamlValue(y, 'parentpageid') ? String(yamlValue(y, 'parentpageid')).toLowerCase() : null,
      name: yamlValue(y, 'name'),
      dir: path.dirname(file),
      // the form / list the page is configured to show
      components,
    });
    this.pageByDir.set(path.dirname(file), id);
  }

  /** URL paths of the pages configured to show the form / list with this id. */
  pagesShowing(componentId) {
    if (!componentId) return [];
    const id = String(componentId).toLowerCase();
    const out = new Set();
    for (const pageId of this.componentPages.get(id) ?? []) {
      const p = this.pagePath(pageId);
      if (p) out.add(p);
    }
    return [...out].sort(/* NOSONAR: preserve default string coercion */);
  }

  /** Full URL path of a web page ("/" for home), or null when the parent chain is broken. */
  pagePath(pageId, seen = new Set()) {
    if (!pageId) return null;
    const given = String(pageId).toLowerCase();
    if (this.pageAlias.has(given)) {
      if (seen.has(given)) return null;
      seen.add(given);
      return this.pagePath(this.pageAlias.get(given), seen);
    }
    const id = given;
    if (this.pagePathCache.has(id)) return this.pagePathCache.get(id);
    const page = this.pages.get(id);
    if (!page || seen.has(id)) return null;
    seen.add(id);
    let result;
    if (!page.parentId) {
      result = joinUrl('/', page.partialUrl);
    } else {
      const parentPath = this.pagePath(page.parentId, seen);
      result = parentPath == null ? null : joinUrl(parentPath, page.partialUrl);
    }
    this.pagePathCache.set(id, result);
    return result;
  }

  #loadWebFiles() {
    /** @type {Array<object>} */
    this.webFiles = [];
    /** @type {Map<string, object>} */
    this.webFileByUrl = new Map();
    const dir = path.join(this.sourceDir, 'web-files');
    if (!fs.existsSync(dir)) return;
    // PAC YAML keeps every web file in web-files/; a .powerpages-site export gives each one a folder.
    const folders = [
      dir,
      ...(this.shortKey
        ? fs
            .readdirSync(dir, { withFileTypes: true })
            .filter((entry) => entry.isDirectory())
            .map((entry) => path.join(dir, entry.name))
        : []),
    ];
    for (const folder of folders) this.#loadWebFilesFromFolder(folder);
    this.webFiles.sort((a, b) => String(a.url).localeCompare(String(b.url), 'en'));
  }

  #loadWebFilesFromFolder(folder) {
    const names = fs
      .readdirSync(folder, { withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => entry.name);
    const nameSet = new Set(names);
    for (const name of names) {
      if (!/\.webfile\.ya?ml$/.test(name)) continue;
      const ymlFile = path.join(folder, name);
      const y = this.#readYaml(ymlFile);
      const base = name.replace(/\.webfile\.ya?ml$/, '');
      if (Number(yamlValue(y, 'statecode')) === 1) {
        this.#markInactiveWebFile(y, ymlFile);
        continue;
      }
      // pac writes the attachment next to the yml: normally under the yml's base name, otherwise
      // under the annotation's original file name
      const candidates = [base, y.filename, yamlValue(y, 'name')].filter(Boolean).map(String);
      const contentName = candidates.find((c) => nameSet.has(c) && !/\.webfile\.ya?ml$/.test(c));
      const parentPath = this.pagePath(yamlValue(y, 'parentpageid'));
      const partialUrl = yamlValue(y, 'partialurl');
      const entry = {
        id: yamlId(y, 'webfile'),
        name: yamlValue(y, 'name'),
        yml: ymlFile,
        file: contentName ? path.join(folder, contentName) : null,
        partialUrl,
        parentPageId: yamlValue(y, 'parentpageid') ?? null,
        url: parentPath == null || partialUrl == null ? null : joinUrl(parentPath, partialUrl),
        mimeType: y.mimetype,
        // The record's Content-Disposition choice and annotation file name (mirage/lib/response-headers.mjs).
        contentDisposition: yamlValue(y, 'contentdisposition') ?? null,
        fileName: y.filename ?? null,
        problem: null,
      };
      if (!entry.file) entry.problem = `no content file on disk next to the .webfile${path.extname(ymlFile)}`;
      else if (entry.url == null) entry.problem = 'parent page not found in web-pages/, cannot build the URL';
      this.#addWebFile(entry, path.relative(this.sourceDir, ymlFile).replaceAll('\\', '/'));
    }
  }

  /** An inactive web file is not served by the portal; its URL is kept to say why a request is not overridden. */
  #markInactiveWebFile(y, ymlFile) {
    const parentPath = this.pagePath(yamlValue(y, 'parentpageid'));
    const partialUrl = yamlValue(y, 'partialurl');
    if (parentPath == null || partialUrl == null) return;
    const key = urlKey(joinUrl(parentPath, partialUrl));
    if (!this.webFileByUrl.has(key)) this.inactiveWebFileUrls.set(key, { file: ymlFile });
  }

  #loadInlineSources() {
    /** @type {Array<object>} */
    this.inlineSources = [];
    this.#loadFormStatuses();
    for (const def of INLINE_KINDS) {
      const dir = path.join(this.sourceDir, def.dir);
      for (const file of this.#files(dir)) this.#indexInlineFile(def, file);
    }
    for (const def of this.shortKey ? SHORT_KEY_MARKUP_KINDS : YAML_MARKUP_KINDS) {
      for (const file of def.file
        ? yamlFileNames(path.join(this.sourceDir, def.file))
        : this.#files(path.join(this.sourceDir, def.dir)))
        this.#indexYamlMarkupFile(def, file);
    }
  }

  /* NOSONAR: single-pass routine, splitting it would change shared state */ #loadFormStatuses() {
    for (const dir of ['basic-forms', 'advanced-forms', 'advanced-form-steps']) {
      for (const file of this.#files(path.join(this.sourceDir, dir))) {
        if (/\.advancedformstep\.ya?ml$/.test(file)) {
          const metadata = this.#readYaml(file);
          const id = yamlId(metadata, 'webformstep') ? String(yamlId(metadata, 'webformstep')).toLowerCase() : null;
          if (id && yamlValue(metadata, 'webform'))
            this.stepForms.set(id, String(yamlValue(metadata, 'webform')).toLowerCase());
          if (id && Number(yamlValue(metadata, 'statecode')) === 1) this.inactiveSteps.add(id);
          continue;
        }
        if (!/\.(?:basicform|advancedform)\.ya?ml$/.test(file)) continue;
        const metadata = this.#readYaml(file);
        const id = /\.basicform\.ya?ml$/.test(file) ? yamlId(metadata, 'entityform') : yamlId(metadata, 'webform');
        if (Number(yamlValue(metadata, 'statecode')) === 1 && id) this.inactiveForms.add(String(id).toLowerCase());
      }
    }
  }

  #indexInlineFile(def, file) {
    if (!file.endsWith(def.suffix)) return;
    const metadataName = file.slice(0, -def.suffix.length) + def.suffix.replace(/\.[^.]+\.[^.]+$/, '.yml');
    const metadataFile = yamlFileNames(metadataName).find((candidate) => this.fileInventory.has(candidate));
    const metadata = metadataFile ? this.#readYaml(metadataFile) : {};
    if (metadata.__error || Number(yamlValue(metadata, 'statecode')) === 1) return;
    // A language copy whose root page is inactive is not rendered online either.
    if (
      def.dir === 'web-pages' &&
      this.inactivePages.has(String(yamlValue(metadata, 'rootwebpageid') ?? '').toLowerCase())
    ) {
      this.inactiveSources.push({ file, rel: path.relative(this.sourceDir, file).replaceAll('\\', '/') });
      return;
    }
    const entry = {
      kind: def.kind,
      mode: def.mode,
      tag: def.tag ?? null,
      file,
      ...(metadataFile ? { metadataFile } : {}),
      sourceDir: this.sourceDir,
      rel: path.relative(this.sourceDir, file).replaceAll('\\', '/'),
      // the one page a page-* source belongs to
      pageUrl: null,
      // pages configured to show a form/list source. Only a hint: forms are also placed with
      // Liquid ({% entityform %}) and opened in modals, which the page configuration does not show.
      usedOn: [],
    };
    if (!this.#setInlineUsage(def, file, metadata, entry)) return;
    this.inlineSources.push(entry);
  }

  #setInlineUsage(def, file, metadata, entry) {
    if (def.dir === 'web-pages') entry.pageUrl = this.#pageUrlForFile(file);
    else if (def.kind === 'basic-form-js') {
      entry.usedOn = this.pagesShowing(yamlId(metadata, 'entityform'));
    } else if (def.kind === 'list-js') {
      entry.usedOn = this.pagesShowing(yamlId(metadata, 'entitylist'));
    } else if (def.kind === 'advanced-form-step-js') {
      // The relationship is authoritative, including steps exported outside the usual folder.
      let formId = yamlValue(metadata, 'webform');
      // <form>/advanced-form-steps/<step>/<Step>.advancedformstep.custom_javascript.js
      const formDir = path.resolve(path.dirname(file), '..', '..');
      const formYml = fs.existsSync(formDir)
        ? fs.readdirSync(formDir).find((n) => /\.advancedform\.ya?ml$/.test(n))
        : null;
      if (!formId && formYml) formId = yamlId(this.#readYaml(path.join(formDir, formYml)), 'webform');
      if (this.inactiveForms.has(String(formId ?? '').toLowerCase())) {
        this.inactiveSources.push({ file, rel: entry.rel });
        return false;
      }
      entry.usedOn = this.pagesShowing(formId);
    } else if (def.kind === 'content-snippet') {
      entry.snippetName = yamlValue(metadata, 'name');
    }
    return true;
  }

  #indexYamlMarkupFile(def, file) {
    if (def.file) {
      try {
        fs.lstatSync(file);
      } catch (error) {
        if (error.code === 'ENOENT') return;
      }
    }
    if (!def.file && !yamlName(file).endsWith(def.suffix)) return;
    const metadata = this.#readYaml(file, true);
    if (metadata.__error) return;
    const rel = path.relative(this.sourceDir, file).replaceAll('\\', '/');
    const records = Array.isArray(metadata) ? metadata.entries() : [[null, metadata]];
    for (const [index, record] of records) this.#indexYamlMarkupRecord(def, file, rel, index, record);
  }

  #indexYamlMarkupRecord(def, file, rel, index, record) {
    if (!record || typeof record !== 'object' || Number(yamlValue(record, 'statecode')) === 1) return;
    const stepId = String(yamlValue(record, 'webformstep') ?? '').toLowerCase();
    const formId = yamlValue(record, 'entityform') ?? yamlValue(record, 'webform') ?? this.stepForms.get(stepId);
    // A language copy whose root page is inactive is not rendered online either.
    const inactiveRoot =
      def.dir === 'web-pages' && this.inactivePages.has(String(yamlValue(record, 'rootwebpageid') ?? '').toLowerCase());
    if (inactiveRoot || this.inactiveSteps.has(stepId) || this.inactiveForms.has(String(formId ?? '').toLowerCase())) {
      this.inactiveSources.push({ file, rel });
      return;
    }
    const recordIdField = [
      'entityformmetadataid',
      'webformmetadataid',
      'webformstepid',
      'weblinkid',
      'pollid',
      'entityformid',
      'weblinksetid',
      'shortcutid',
      'webfileid',
      'contentsnippetid',
      'webpageid',
      'id',
    ]
      .map((name) => yamlFieldKey(record, name))
      .find((key) => key && record[key] != null);
    const recordLanguageField = yamlFieldKey(record, 'contentsnippetlanguageid');
    this.#appendYamlMarkupSources({ def, file, rel, index, record, formId, recordIdField, recordLanguageField });
  }

  #appendYamlMarkupSources({ def, file, rel, index, record, formId, recordIdField, recordLanguageField }) {
    for (const name of def.fields) {
      const field = name.startsWith('adx_') ? yamlFieldKey(record, name.slice(4)) : name;
      if (!field) continue;
      for (const value of markupValues(record[field])) {
        this.#addYamlMarkupSource({
          def,
          file,
          rel,
          index,
          record,
          formId,
          field,
          value,
          recordIdField,
          recordLanguageField,
        });
      }
    }
  }

  #addYamlMarkupSource({ def, file, rel, index, record, formId, field, value, recordIdField, recordLanguageField }) {
    const fieldPath = index === null ? [field] : [index, field];
    // A page field belongs to the page of its root record (a language copy points at its root).
    const pageUrl =
      def.dir === 'web-pages' ? this.pagePath(yamlValue(record, 'rootwebpageid') ?? yamlId(record, 'webpage')) : null;
    const source = {
      kind: 'metadata-markup',
      mode: 'markup',
      tag: null,
      file,
      sourceDir: this.sourceDir,
      rel: `${rel}#${fieldPath.join('.')}${value.jsonPath ? '.' + value.jsonPath.join('.') : ''}`,
      label: `${yamlValue(record, 'name') ?? yamlValue(record, 'attributelogicalname') ?? path.basename(file)} (${field})`,
      format: 'yaml',
      field,
      fieldPath,
      ...value,
      recordId: recordIdField ? record[recordIdField] : undefined,
      recordIdField,
      ...(recordLanguageField ? { recordLanguageField, recordLanguageId: record[recordLanguageField] } : {}),
      ...(def.dir === 'web-pages' ? { encoding: def.encoding, pageField: true } : {}),
      pageUrl,
      usedOn: def.dir === 'web-pages' ? [] : this.pagesShowing(formId),
    };
    source.extract = yamlField(source);
    this.inlineSources.push(source);
  }

  #pageUrlForFile(file) {
    const def = inlineKindOf(file);
    const meta = def
      ? yamlFileNames(file.slice(0, -def.suffix.length) + '.webpage.yml').find((candidate) =>
          this.currentYaml.has(candidate),
        )
      : null;
    if (meta) {
      const id = yamlId(this.currentYaml.get(meta), 'webpage');
      if (id) return this.pagePath(id);
    }
    let dir = path.dirname(file);
    if (path.basename(path.dirname(dir)) === 'content-pages') dir = path.dirname(path.dirname(dir));
    else if (path.basename(dir) === 'content-pages') dir = path.dirname(dir);
    return this.pagePath(this.pageByDir.get(dir));
  }

  /** Changes the overlay cannot render: portal configuration, record creation/deletion and schema. */
  deploymentChanges(baseline, changed) {
    const sources = [...changed].map((file) => ({
      file,
      rel: path.relative(this.sourceDir, file).replaceAll('\\', '/'),
    }));
    const files = sources.filter(
      ({ rel }) =>
        !rel.startsWith('../') &&
        (this.format === 'enhanced'
          ? /^powerpagecomponents\/[^/]+\/powerpagecomponent\.xml$/i.test(rel) || isEnhancedSiteMetadata(rel)
          : CLASSIC_METADATA.test(yamlName(rel))),
    );
    const changes = sources
      .filter(({ rel }) => isServerLogicPath(rel) && /\.[cm]?js$/i.test(rel))
      .map(({ rel }) => ({
        rel,
        reason: 'Server logic runs on the Power Pages server. Deploy to see this change.',
      }));
    baseline.preload?.(files.map(({ file }) => file));
    if (this.format === 'classic') {
      const indexed = new Set(this.inlineSources.map((source) => source.file));
      for (const file of changed) {
        if (!inlineKindOf(file) || indexed.has(file)) continue;
        const rel = path.relative(this.sourceDir, file).replaceAll('\\', '/');
        if (!rel.startsWith('../'))
          changes.push({
            rel,
            reason:
              'This record is deleted, inactive or not indexed, so the page cannot show it. Fix its metadata and deploy.',
          });
      }
    }
    for (const { file, rel } of files) {
      const before = baseline.show(file);
      let after = null;
      try {
        if (isSourceFile(this.sourceDir, file)) after = fs.readFileSync(file, 'utf8');
      } catch {
        /* deleted metadata */
      }
      this.#deploymentChangeForFile(changes, file, rel, before, after);
    }
    return changes;
  }

  #deploymentChangeForFile(changes, file, rel, before, after) {
    if (before === after) return;
    if (before === null || after === null) {
      changes.push({
        rel,
        reason: `${after === null ? 'deleted' : 'new'} portal metadata requires deployment; the overlay cannot create or delete portal records`,
      });
      return;
    }
    if (isEnhancedSiteMetadata(rel)) {
      changes.push({ rel, reason: 'Site or language settings changed. Deploy to see them.' });
      return;
    }
    if (this.format !== 'enhanced') {
      this.#classicDeploymentChange(changes, file, rel, before, after);
      return;
    }
    this.#enhancedDeploymentChange(changes, file, rel, before, after);
  }

  #classicDeploymentChange(changes, file, rel, before, after) {
    let equal = false;
    try {
      const oldContent = YAML.parse(before);
      const newContent = YAML.parse(after);
      const preview = this.inlineSources.filter((source) => source.file === file && source.format === 'yaml');
      stripPreviewFields(oldContent, newContent, preview);
      equal = stableValue(oldContent) === stableValue(newContent);
    } catch {
      /* broken edit is actionable */
    }
    if (!equal)
      changes.push({
        rel,
        reason: 'Metadata changed. URLs, permissions and server settings change only after you deploy.',
      });
  }

  #enhancedDeploymentChange(changes, file, rel, before, after) {
    const oldContent = componentContent(before);
    const newContent = componentContent(after);
    if (!oldContent || !newContent) {
      if (!this.inlineSources.some((source) => source.file === file))
        changes.push({
          rel,
          reason: 'component metadata cannot be compared because its <content> is not a JSON object',
        });
      return;
    }
    const type = Number(/<powerpagecomponenttype>\s*(\d+)\s*</.exec(after)?.[1]);
    const inactive = /<statecode>\s*1\s*<\/statecode>/.test(after);
    const preview = new Set(inactive ? [] : (PREVIEW_FIELDS.get(type) ?? []));
    if (!inactive)
      stripPreviewFields(
        oldContent,
        newContent,
        this.inlineSources.filter((source) => source.file === file && source.kind === 'metadata-markup'),
      );
    const changedFields = [...new Set([...Object.keys(oldContent), ...Object.keys(newContent)])].filter(
      (key) => !preview.has(key) && stableValue(oldContent[key]) !== stableValue(newContent[key]),
    );
    if (changedFields.length || componentOuter(before) !== componentOuter(after)) {
      const changedList = changedFields.length ? ` (${changedFields.join(', ')})` : '';
      changes.push({
        rel,
        reason: `component metadata changed${changedList}; these fields require deployment`,
      });
    }
  }

  /** Looks up the local web file that backs an online URL path. */
  findWebFile(urlPath) {
    return this.webFileByUrl.get(urlKey(urlPath)) ?? null;
  }
}
