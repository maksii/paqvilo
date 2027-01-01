// Shared by the offline PCF audit and live source inspection.
import { stripLiquidLiteralBlocks } from '../mirage/lib/liquid-source.mjs';
import { codeComponentGuid } from '../mirage/lib/pcf-sources.mjs';

/**
 * Liquid codecomponent tags, each up to its first `%}`: the engine ends a tag there, also inside quotes, so an open quote
 * hides none of the tags after it. Returns regex-like matches: [0] the tag, [1] its arguments.
 */
function componentTags(text, limit = 500) {
  const rows = [];
  const opener = /\{%-?\s*codecomponent\b/gi;
  for (let match = opener.exec(text); match && rows.length < limit; match = opener.exec(text)) {
    const start = opener.lastIndex;
    const close = text.indexOf('%}', start);
    if (close < 0) break;
    rows.push(Object.assign([text.slice(match.index, close + 2), text.slice(start, close)], { index: match.index }));
    opener.lastIndex = close + 2;
  }
  return rows;
}

/**
 * The control name of one codecomponent tag, read as the Power Pages Liquid host reads it (as in Mirage
 * liquid.mjs codeComponentName): the raw text of the exact `name` argument. An unquoted
 * token is the literal name (a schema name or a customcontrolid GUID), never a variable; a quoted name renders nothing
 * on Power Pages (`quoted`), and neither does a braced one (`braced`, Mirage PCF_LIQUID_NAME_BRACED): both end the rest
 * of the template there.
 */
// An unquoted GUID in braces ({<customcontrolid>}; any other braced name is an ordinary name), as Mirage liquid.mjs codeComponentName halts on it: upper-case and
// hyphenless GUIDs render, a braced one ends the page there (pcf-parity summary-F section 3).
const BRACED_NAME = /^\{[^{}]*\}$/;
function codeComponentNameOf(markup) {
  // The tag key is case-insensitive.
  const parameter = /(?:^|\s)name\s*:\s*/i.exec(markup);
  const text = parameter ? markup.slice(parameter.index + parameter[0].length) : '';
  const value = /^(?:'([^']*)'|"([^"]*)"|([^\s,%]+))/.exec(text);
  if (!value) return { name: '', dynamic: false, missing: true };
  if (value[3] !== undefined)
    // A name without a namespace is read as literal too; no capture has observed that form (Mirage marks it the same).
    return {
      name: value[3],
      dynamic: false,
      ...(BRACED_NAME.test(value[3]) && codeComponentGuid(value[3].slice(1, -1)) ? { braced: true } : {}),
      ...(!value[3].includes('.') && !codeComponentGuid(value[3]) ? { unobserved: 'undotted-name' } : {}),
    };
  return { name: value[1] ?? value[2], dynamic: false, quoted: true };
}

/** The codecomponent tags of one Liquid body as `{ name, dynamic, quoted?, braced?, duplicate?, expression }`. */
export function codeComponentReferences(source) {
  // A tag inside {% raw %} or {% comment %} renders nothing (the inspection reads stripped bodies too).
  const body = stripLiquidLiteralBlocks(String(source));
  const seen = new Set();
  return componentTags(body).map((match) => {
    const reference = { ...codeComponentNameOf(match[1]), expression: match[0], match };
    const key = (codeComponentGuid(reference.name) ?? reference.name).toLowerCase();
    // two-instances: a second tag of the same control renders neither.
    if (!reference.quoted && !reference.braced && key && seen.has(key)) reference.duplicate = true;
    seen.add(key);
    return reference;
  });
}
