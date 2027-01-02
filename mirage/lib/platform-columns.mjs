// Columns whose value the platform gives: autonumber, calculated, rollup and formula columns of the Solution. A declarative
// rule that fills one hides what the platform does, so it is reported (RULE_FILLS_PLATFORM_COLUMN).
import { unknownRuleKeys } from './rule-keys.mjs';

// The SourceType of a column in a Solution export.
const SOURCE_TYPES = { 1: 'calculated', 2: 'rollup', 3: 'formula' };
const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const member = (bag, name) => (bag && Object.hasOwn(bag, name) ? bag[name] : undefined);

/** Who gives the value of a column (a schema attribute or a field definition): one of the kinds above, or null. */
export function platformValueKind(definition) {
  if (definition?.autoNumberFormat) return 'autonumber';
  const sourceType = definition?.sourceType ?? definition?.columnMetadata?.sourceType;
  return SOURCE_TYPES[Number(sourceType?.Value ?? sourceType)] ?? null;
}

/** The kind of a column by table and name, from the Solution schema and then from the mappings of a state. */
function platformColumns(schema, mappings = {}) {
  return (table, column) => {
    const mapping = member(mappings, table);
    const definitions = [
      member(member(schema?.tables, table)?.attributes, column),
      member(mapping?.fields, column),
      member(mapping?.fieldMetadata, column),
    ];
    for (const definition of definitions) {
      const kind = platformValueKind(definition);
      if (kind) return kind;
    }
    return null;
  };
}

// The columns a rule writes: { table, column, path }. A null clears a column, so it fills nothing.
function* writtenColumns(rule) {
  const bags = [
    [rule.entity, 'defaults', rule.defaults],
    [rule.entity, 'set', rule.set],
    ...(Array.isArray(rule.secondary) ? rule.secondary : []).map((action, index) => [
      action?.entity,
      `secondary[${index}].set`,
      action?.set,
    ]),
  ];
  for (const [table, path, bag] of bags)
    if (typeof table === 'string' && isObject(bag))
      for (const [column, value] of Object.entries(bag))
        if (value !== null && !(isObject(value) && value.literal === null))
          yield { table, column, path: `${path}.${column}` };
}

const REASONS = {
  autonumber: 'the platform numbers it on create. Leave it out, unless a plug-in step of the Solution writes it too',
  calculated: 'the platform works it out and ignores a written value. Leave it out',
  rollup: 'the platform works it out and ignores a written value. Leave it out',
  formula: 'the platform works it out and ignores a written value. Leave it out',
};

/** One warning per platform column that a rule fills: { code, severity, pack, rule, path, table, column, kind, message }. */
function filledColumns(rules, packOf, kindOf) {
  return rules.filter(isObject).flatMap((rule) =>
    [...writtenColumns(rule)].flatMap(({ table, column, path }) => {
      const kind = kindOf(table, column);
      if (!kind) return [];
      const pack = packOf(rule);
      const id = rule.id ?? rule.name ?? null;
      const owner = pack ? ` of data pack ${pack}` : '';
      const message = `Rule ${id ?? '(no ID)'}${owner} fills ${table}.${column} (${path}), which the Solution defines as ${kind === 'autonumber' ? 'an' : 'a'} ${kind} column: ${REASONS[kind]}.`;
      return [
        {
          code: 'RULE_FILLS_PLATFORM_COLUMN',
          severity: 'warning',
          pack,
          rule: id,
          path,
          table,
          column,
          kind,
          message,
        },
      ];
    }),
  );
}

/** What to report about declarative rules: keys that nothing reads, and platform columns that a rule fills. */
export const ruleFindings = (rules = [], { packOf = () => null, schema, mappings } = {}) => [
  ...unknownRuleKeys(rules, packOf),
  ...filledColumns(rules, packOf, platformColumns(schema, mappings)),
];
