// The sql option of a direct Dataverse collection read: one SELECT statement, translated to the FetchXML that answers it.
// Recorded against a live organization (2026-12-17): what the translation keeps, ignores and refuses is the service's own.
import { DataError } from './data-error.mjs';
import { tokenize } from './dataverse-tds-sql-lexer.mjs';
import { parseBatch } from './dataverse-tds-sql-parser.mjs';

const AGGREGATES = new Map([
  ['SUM', 'sum'],
  ['AVG', 'avg'],
  ['MIN', 'min'],
  ['MAX', 'max'],
  ['COUNT', 'countcolumn'],
]);
const OPERATORS = { '=': 'eq', '<>': 'ne', '!=': 'ne', '<': 'lt', '<=': 'le', '>': 'gt', '>=': 'ge' };
const FLIPPED = { '<': '>', '<=': '>=', '>': '<', '>=': '<=' };
// Any other first word is another statement, a bare name being a procedure call.
const READ_STATEMENT = /^(?:select|with|declare|set|\()$/i;
const ENTITY = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' };
const escape = (text) => String(text).replace(/[&<>"]/g, (ch) => ENTITY[ch]);
const element = (name, attributes, body = '') => {
  const text = Object.entries(attributes)
    .filter(([, value]) => value !== undefined)
    .map(([key, value]) => ` ${key}="${escape(value)}"`)
    .join('');
  return body ? `<${name}${text}>${body}</${name}>` : `<${name}${text} />`;
};

// The translation's refusals carry no CDS error annotations.
const refuse = (message, innerCode = '0x80040203', httpStatus = 400) =>
  new DataError(message, httpStatus, 'InvalidQuery', { httpStatus, innerCode, unannotated: true });
const unsupported = (message) => refuse(message, '0x80040216');
const SELECT_STAR = 'SELECT * is not supported. Please specify columns explicitly.';
const DIRECT_COLUMNS =
  "Only direct column references and aggregates are allowed in SELECT clause. Expressions and '*' are not supported.";

// SQL Server's own answer to a statement its parser cannot nest; the limits are the simulator's.
const MAX_BRACKETS = 100;
const MAX_OPERATORS = 1000;
function assertDepth(tokens) {
  let brackets = 0,
    operators = 0;
  for (const { raw } of tokens) {
    if (raw === '(') brackets++;
    else if (raw === ')') brackets--;
    else if (/^(?:and|or|not|case|union|except|intersect|[-+*/%])$/i.test(raw)) operators++;
    if (brackets > MAX_BRACKETS || operators > MAX_OPERATORS)
      throw refuse(
        'Some part of your SQL statement is nested too deeply. Rewrite the query or break it up into smaller queries.',
      );
  }
}

function parse(sql) {
  let tokens;
  try {
    tokens = tokenize(sql);
    if (!tokens.length) throw refuse('SQL script must contain exactly one batch');
    assertDepth(tokens);
    // The service reads OFFSET and FETCH and ignores them.
    const offset = tokens.findIndex((token) => /^offset$/i.test(token.raw));
    const { statements } = parseBatch(offset > 0 ? sql.slice(0, tokens[offset].pos) : sql, { unnamedColumns: true });
    if (statements.length !== 1 || !['Select', 'SetOperation'].includes(statements[0].type))
      throw refuse('SQL batch must contain exactly one SELECT statement');
    return statements[0];
  } catch (error) {
    if (error?.name !== 'TdsSqlError') throw error;
    if (!READ_STATEMENT.test(tokens?.[0]?.raw ?? 'select'))
      throw refuse('SQL batch must contain exactly one SELECT statement');
    // SET starts a statement of its own, whose target is then the unexpected word; a point needs the name after it.
    const at = error.pos == null ? -1 : (tokens ?? []).findIndex((token) => token.pos === error.pos);
    const near = tokens?.[at + (/^(?:set|\.)$/i.test(tokens[at]?.raw) ? 1 : 0)];
    throw refuse(near ? `Incorrect syntax near ${near.raw}.` : 'Unexpected end of file occurred.', '0x0', 500);
  }
}

// The value of a literal operand as FetchXML text; undefined when the expression is none.
function literal(node) {
  if (node?.type === 'Unary' && node.operator === '-' && node.operand.kind === 'number') return `-${node.operand.text}`;
  if (node?.type !== 'Literal') return undefined;
  return node.kind === 'null' ? null : (node.value ?? node.text);
}

// The column an operand names, through a function around it.
function conditionColumn(operand, columnOf) {
  // A function around the column is dropped.
  if (operand?.type === 'FunctionCall' && operand.args.length) return conditionColumn(operand.args[0], columnOf);
  if (operand?.type !== 'ColumnRef') throw unsupported('Condition not supported');
  return columnOf(operand);
}

const conditionElement = (attribute, operator, values) =>
  values.length > 1 || /in$|between$/.test(operator)
    ? element('condition', { attribute, operator }, values.map((value) => `<value>${escape(value)}</value>`).join(''))
    : element('condition', { attribute, operator, value: values[0] });

// A binary comparison: AND and OR nest a filter, any other operator compares a column with a literal on either side.
function binaryCondition(node, columnOf) {
  if (['AND', 'OR'].includes(node.operator))
    return element(
      'filter',
      { type: node.operator.toLowerCase() },
      conditionOf(node.left, columnOf) + conditionOf(node.right, columnOf),
    );
  const flipped = literal(node.left) !== undefined;
  const [left, right] = flipped ? [node.right, node.left] : [node.left, node.right];
  const operator = OPERATORS[flipped ? (FLIPPED[node.operator] ?? node.operator) : node.operator];
  const value = literal(right);
  if (!operator || value === undefined) throw unsupported('Condition not supported');
  const attribute = conditionColumn(left, columnOf);
  // A comparison with NULL is never true.
  if (value === null) return conditionElement(attribute, 'null', []) + conditionElement(attribute, 'not-null', []);
  return conditionElement(attribute, operator, [value]);
}

function conditionOf(node, columnOf) {
  const column = (operand) => conditionColumn(operand, columnOf);
  const condition = conditionElement;
  switch (node.type) {
    case 'Binary':
      return binaryCondition(node, columnOf);
    case 'IsNull':
      return condition(column(node.operand), node.negated ? 'not-null' : 'null', []);
    case 'Like':
      return condition(column(node.operand), node.negated ? 'not-like' : 'like', [literal(node.pattern)]);
    case 'Between':
      return condition(column(node.operand), node.negated ? 'not-between' : 'between', [
        literal(node.low),
        literal(node.high),
      ]);
    case 'In':
      if (node.subquery) throw unsupported('Condition not supported. Subqueries are not allowed in the IN list.');
      return condition(column(node.operand), node.negated ? 'not-in' : 'in', node.list.map(literal));
    case 'Exists':
      throw unsupported(
        'EXISTS is not supported in comparisons. The comparison must be between a column and a literal.',
      );
    case 'Unary':
      if (node.operator === 'NOT') throw unsupported('BooleanNotExpression is currently not supported.');
  }
  throw unsupported('Condition not supported');
}

// The join of a table, or of the first table of a derived one (live 2026-12-17: the rest of a derived table is read as the
// query's own, see derivedOf).
function joinOf(join, columnOf, tables) {
  if (join.kind === 'CROSS')
    throw refuse('FromClause must contain a NamedTableReference as the first table reference.');
  const name = { INNER: 'Inner', LEFT: 'LeftOuter', RIGHT: 'RightOuter', FULL: 'FullOuter' }[join.kind];
  if (!['INNER', 'LEFT'].includes(join.kind))
    throw refuse(`Unsupported join operator: ${name}.  Accepted values are ('Inner', 'LeftOuter').`, '0x80041121');
  const source = join.source.type === 'Derived' ? join.source.query.from?.[0].source : join.source;
  if (source?.type !== 'TableRef') throw unsupported('Condition not supported');
  const table = source.name.toLowerCase();
  const link = { table, alias: source.alias ?? table, attributes: [], orders: [] };
  if (join.source.type === 'Derived') link.derived = derivedOf(join.source.query, columnOf);
  tables.set(link.alias.toLowerCase(), link);
  const conjuncts = (node) =>
    node.type === 'Binary' && node.operator === 'AND' && !node.bracketed
      ? [...conjuncts(node.left), ...conjuncts(node.right)]
      : [node];
  const parts = conjuncts(join.on).map((node) => ({ node, pair: columnPair(node, columnOf, link) }));
  const found = parts.find(({ pair }) => pair?.other);
  if (!found)
    throw unsupported(
      `No valid link found in JOIN condition for alias: ${link.alias}, type:  ${name}. Ensure the ON clause contains a valid equality comparison between columns from related entities.`,
    );
  if (parts.some(({ pair }) => pair && !pair.other))
    throw unsupported('Join condition cannot currently reference columns not in the current join table.');
  if (parts.some(({ pair }) => pair && pair !== found.pair))
    throw refuse('An item with the same key has already been added.', '0x0', 500);
  return Object.assign(link, {
    from: found.pair.own.name,
    to: found.pair.other.name,
    parent: found.pair.other.owner.alias,
    type: join.kind === 'LEFT' ? 'outer' : 'inner',
    filters: parts.filter(({ pair }) => !pair).map(({ node }) => node),
  });
}

// A comparison of two columns of an ON clause: { own, other } when it links the joined table to another, {} when it does
// not, null for any other condition.
function columnPair(node, columnOf, link) {
  if (node.type !== 'Binary' || [node.left, node.right].some((side) => side.type !== 'ColumnRef')) return null;
  const sides = [node.left, node.right].map((side) => columnOf(side));
  const own = sides.find((side) => side.owner === link);
  const other = sides.find((side) => side.owner !== link);
  return node.operator === '=' && !node.bracketed && own && other ? { own, other } : {};
}

// What a derived table adds to the query: its columns, WHERE, ORDER BY and TOP are the query's own (live open47 sql.join.*).
function derivedOf(query, columnOf) {
  if (query.type !== 'Select') throw unsupported('Condition not supported');
  assertSelectShape(query);
  if (query.orderBy?.length && !query.top)
    throw refuse(
      'The ORDER BY clause is not valid in views, inline functions, derived tables, sub-queries, and common table expressions, unless TOP or FOR XML or OFFSET is also specified.',
      '0x0',
      500,
    );
  const columns = query.columns.map(({ kind, expr }) => {
    if (kind === 'Star') throw unsupported(SELECT_STAR);
    if (expr?.type !== 'ColumnRef') throw unsupported(DIRECT_COLUMNS);
    return columnOf(expr);
  });
  return { query, columns };
}

/**
 * Translate one SELECT over `table` to FetchXML.
 * page: { number, size } of the request; TOP is the page size of the query when it names one. assertTable(name) and
 * assertColumn(table, column), called for a condition on a linked table's column, throw what the platform does not know.
 */
export function sqlToFetchXml(sql, { table, idColumn, page = {}, assertTable = () => {}, assertColumn = () => {} }) {
  const select = parse(sql);
  assertSelectShape(select);
  // Only the first table of a comma list is read.
  const [{ source, joins }] = select.from;
  if (source.type !== 'TableRef')
    throw refuse('FromClause must contain a NamedTableReference as the first table reference.');
  const rootName = source.name.toLowerCase();
  const root = { alias: source.alias ?? rootName, table: rootName, attributes: [], orders: [] };
  const tables = new Map([[root.alias.toLowerCase(), root]]);
  const columnOf = (node) => {
    const name = node.parts.at(-1).toLowerCase();
    if (node.parts.length < 2) return { owner: root, name };
    const owner = tables.get(node.parts.at(-2).toLowerCase());
    if (!owner)
      throw unsupported(`Unknown table alias: '${node.parts.at(-2)}' in column reference '${node.parts.join('.')}'.`);
    return { owner, name };
  };
  // A join names the tables before it and its own.
  const links = joins.map((join) => joinOf(join, columnOf, tables));
  const derived = links.flatMap((link) => link.derived ?? []);
  const grouped = Boolean(select.groupBy) || select.columns.some((item) => item.expr?.type === 'FunctionCall');
  const query = { root, idColumn, columnOf, grouped };
  // The columns of the derived tables come first.
  const inner = grouped ? [] : derived.flatMap((item) => item.query.columns);
  const { aliases, groups } = selectedColumns({ columns: [...inner, ...select.columns] }, query);
  if (!grouped && !select.distinct && !root.attributes.includes(element('attribute', { name: idColumn })))
    root.attributes.push(element('attribute', { name: idColumn }));
  // The database removes the duplicates of a join by sorting the selected columns.
  if (select.distinct && links.length && !grouped && !select.orderBy?.length) distinctOrders(select, query);
  for (const order of [select, ...derived.map(({ query }) => query)].flatMap((item) => item.orderBy ?? []))
    addOrder(order, { ...query, aliases, groups });
  // WHERE names its columns on the root table, whatever alias they carry.
  const borrowed = [];
  const onRoot = (column) => {
    const { owner, name } = columnOf(column);
    if (owner !== root) borrowed.push([owner.table, name]);
    return name;
  };
  // A condition of an ON clause names the joined table's own columns.
  const onLink = (link) => (column) => {
    const { owner, name } = columnOf(column);
    if (owner === link) return name;
    const [alias, entity] = column.parts.length > 1 ? [column.parts.at(-2), owner.table] : [root.alias, root.alias];
    throw refuse(
      `On conditions inside a link-entity cannot reference other linked or root entities. Attribute: ${alias}.${name}, Entity: ${entity}`,
      '0x80041108',
    );
  };
  const filterOf = (nodes, named) => {
    const text = nodes.map((node) => conditionOf(node, named)).join('');
    return text && element('filter', { type: 'and' }, text);
  };
  const where = filterOf(
    [select, ...derived.map(({ query }) => query)].flatMap((item) => item.where ?? []),
    onRoot,
  );
  assertTable(rootName);
  if (rootName !== table)
    throw refuse(`The root entity '${rootName}' does not match the expected platform name '${table}'.`);
  const nest = (parent) =>
    links
      .filter((link) => link.parent.toLowerCase() === parent.alias.toLowerCase())
      .map((link) =>
        element(
          'link-entity',
          { name: link.table, from: link.from, to: link.to, alias: link.alias, 'link-type': link.type },
          link.attributes.join('') + filterOf(link.filters, onLink(link)) + link.orders.join('') + nest(link),
        ),
      )
      .join('');
  const body = root.attributes.join('') + where + root.orders.join('') + nest(root);
  for (const { owner, name } of derived.flatMap(({ columns }) => columns)) assertColumn(owner.table, name);
  for (const [name, column] of borrowed) assertColumn(name, column);
  return element(
    'fetch',
    fetchAttributes(
      { ...select, top: [select, ...derived.map(({ query }) => query)].find(({ top }) => top)?.top },
      page,
      grouped,
    ),
    element('entity', { name: table }, body),
  );
}

// The statement must be one SELECT with a FROM clause and no HAVING.
function assertSelectShape(select) {
  if (select.type !== 'Select')
    throw refuse('Unexpected SelectStatement.QueryExpression type, a QuerySpecification instance is required.');
  if (!select.from) throw refuse('SQL query must contain a FROM clause.');
  if (select.having)
    throw unsupported(
      'Unsupported operation: HAVING is not allowed in this query. Only WHERE, JOIN, TOP, and ORDER BY are supported within SELECT statements.',
    );
}

// The attributes of the selected columns, on the table each names: the aliases ORDER BY can name, and the groups.
function selectedColumns(select, query) {
  const aliases = new Map();
  const groups = [];
  let aggregates = 0;
  for (const column of select.columns) {
    if (column.kind === 'Star') throw unsupported(SELECT_STAR);
    const { expr, alias } = column;
    if (expr?.type === 'FunctionCall') {
      const method = AGGREGATES.get(expr.name.toUpperCase());
      if (!method)
        throw unsupported(
          `Unsupported aggregate function: ${expr.name}.  Accepted values are ('COUNT', 'SUM', 'AVG', 'MIN', 'MAX').`,
        );
      const label = aggregateAttribute(expr, alias, method, aggregates++, query);
      aliases.set(label.toLowerCase(), { label });
      continue;
    }
    selectedColumn(expr, alias, { ...query, aliases, groups });
  }
  // The aggregates are written before the groups.
  for (const [owner, text] of groups) owner.attributes.push(text);
  return { aliases, groups };
}

// The column an aggregate reads, or null when it counts the rows: COUNT(*) and COUNT of a literal other than NULL.
function aggregateColumn(expr, columnOf) {
  const name = expr.name.toUpperCase();
  if (expr.star && name !== 'COUNT')
    throw unsupported("Column references need to be of the form alias.column or column for '<null>'");
  if (expr.star) return null;
  const [argument] = expr.args;
  if (!argument)
    throw refuse(
      'Index was out of range. Must be non-negative and less than the size of the collection.\r\nParameter name: index',
      '0x0',
      500,
    );
  if (name === 'COUNT' && expr.args.length > 1) throw unsupported('COUNT function must have exactly one argument.');
  if (argument.type === 'ColumnRef') return columnOf(argument);
  if (name !== 'COUNT' || argument.type !== 'Literal' || literal(argument) === null)
    throw unsupported(`Unsupported argument type in function ${name}.`);
  if (expr.distinct)
    throw unsupported('COUNT function with DISTINCT is not supported for COUNT(*) or COUNT(<non-null literal>).');
  return null;
}

// An aggregate column's attribute; answers its label.
function aggregateAttribute(expr, alias, method, index, { root, idColumn, columnOf }) {
  const column = aggregateColumn(expr, columnOf);
  const target = column ?? { owner: root, name: idColumn };
  const label =
    alias ?? (!column ? `count_star_${index}` : `${expr.name}_${target.owner.table}_${target.name}_${index}`);
  target.owner.attributes.push(
    element('attribute', {
      name: target.name,
      alias: label,
      aggregate: column ? method : 'count',
      distinct: expr.distinct ? 'true' : undefined,
    }),
  );
  return label;
}

// A plain column's attribute: written now, or kept with the groups when the query groups.
function selectedColumn(expr, alias, { columnOf, grouped, aliases, groups }) {
  if (expr?.type !== 'ColumnRef') throw unsupported(DIRECT_COLUMNS);
  const { owner, name } = columnOf(expr);
  const label = alias ?? (grouped ? `${owner.alias}_${name}` : undefined);
  if (label) aliases.set(label.toLowerCase(), { label, owner, name });
  const text = element('attribute', { name, alias: label, groupby: grouped ? 'true' : undefined });
  if (grouped) groups.push([owner, text, name, label]);
  else if (!owner.attributes.includes(text)) owner.attributes.push(text);
}

// The root's selected columns, as orders.
function distinctOrders(select, { root, columnOf }) {
  for (const { expr } of select.columns) {
    const { owner, name } = columnOf(expr);
    if (owner === root) owner.orders.push(element('order', { attribute: name }));
  }
}

// One ORDER BY item, as an order on the table it names; a grouped query orders by the column's alias.
function addOrder({ expr, direction }, { root, columnOf, grouped, aliases, groups }) {
  if (expr.type !== 'ColumnRef') throw unsupported('ORDER BY must reference direct columns only.');
  const named = expr.parts.length === 1 ? aliases.get(expr.parts[0].toLowerCase()) : undefined;
  const { owner, name } = orderTarget(named, expr, root, columnOf);
  const label = grouped
    ? (named?.label ?? groups.find(([table_, , column]) => table_ === owner && column === name)?.[3])
    : undefined;
  owner.orders.push(
    element('order', {
      ...(label ? { alias: label } : { attribute: name }),
      descending: direction === 'DESC' ? 'true' : undefined,
    }),
  );
}

// The column an ORDER BY item names: a selected column's alias, an aggregate's alias (on the root), or a column.
function orderTarget(named, expr, root, columnOf) {
  if (named?.owner) return named;
  return named ? { owner: root } : columnOf(expr);
}

// The fetch element's attributes: TOP or the request's page size, the page, grouping and DISTINCT.
function fetchAttributes(select, page, grouped) {
  const top = select.top && !select.top.percent ? Number(literal(select.top.count)) : 0;
  const size = top > 0 ? top : page.size;
  return {
    count: size > 0 && size <= 5000 ? size : undefined,
    page: page.number > 1 ? page.number : undefined,
    aggregate: grouped ? 'true' : undefined,
    distinct: select.distinct ? 'true' : undefined,
  };
}
