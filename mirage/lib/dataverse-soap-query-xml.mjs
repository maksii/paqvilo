// The query messages' SDK results: QueryExpression in DataContract order (FetchXmlToQueryExpression) and the resultset
// text of the deprecated ExecuteFetch. Member order and value forms are those of Organization Service captures.
import { encodeValue } from './dataverse-soap-xml.mjs';
import { soapSdkResults } from './dataverse-soap-sdk-values.mjs';
import { xmlEscapeAttribute } from './fetchxml-engine.mjs';

const EMPTY_GUID = '00000000-0000-0000-0000-000000000000';
const esc = (value) => xmlEscapeAttribute(String(value));
const tag = (name, inner) => `<a:${name}>${inner}</a:${name}>`;
const member = (name, value) => (value == null || value === '' ? `<a:${name} i:nil="true"/>` : tag(name, esc(value)));
const list = (name, items, write) => tag(name, (items ?? []).map(write).join(''));

// One Results member the dispatcher writes as is.
const result = (key, type, inner) => ({
  rawValueXml: `<a:KeyValuePairOfstringanyType><b:key>${key}</b:key><b:value i:type="${type}">${inner}</b:value></a:KeyValuePairOfstringanyType>`,
});

const columnSetXml = (name, set) =>
  tag(
    name,
    member('AllColumns', set.allColumns) +
      '<a:AttributeExpressions/>' +
      list('Columns', set.columns, (column) => `<f:string>${esc(column)}</f:string>`),
  );

const orderXml = (order) =>
  tag(
    'OrderExpression',
    member('Alias') +
      member('AttributeName', order.attributeName) +
      member('EntityName', order.entityName) +
      member('OrderType', order.descending ? 'Descending' : 'Ascending'),
  );

const conditionXml = (condition) =>
  tag(
    'ConditionExpression',
    member('AttributeName', condition.attributeName) +
      member('CompareColumns', false) +
      member('Operator', condition.operatorName) +
      list('Values', condition.values, (value) => encodeValue('f:anyType', soapSdkResults({ value }).get('value'))) +
      member('EntityName', condition.entityName),
  );

const filterXml = (name, filter) =>
  tag(
    name,
    (filter.anyAllFilterLinkEntity
      ? linkXml('AnyAllFilterLinkEntity', filter.anyAllFilterLinkEntity)
      : member('AnyAllFilterLinkEntity')) +
      list('Conditions', filter.conditions, conditionXml) +
      member('FilterOperator', filter.operatorName) +
      list('Filters', filter.filters, (nested) => filterXml('FilterExpression', nested)) +
      (filter.isQuickFindFilter ? member('IsQuickFindFilter', true) : '') +
      (filter.filterHint ? member('FilterHint', filter.filterHint) : ''),
  );

function linkXml(name, link) {
  return tag(
    name,
    columnSetXml('Columns', link.columns) +
      member('EntityAlias', link.entityAlias) +
      member('JoinOperator', link.joinOperator) +
      filterXml('LinkCriteria', link.linkCriteria) +
      list('LinkEntities', link.linkEntities, (nested) => linkXml('LinkEntity', nested)) +
      member('LinkFromAttributeName', link.linkFromAttributeName) +
      member('LinkFromEntityName', link.linkFromEntityName) +
      member('LinkToAttributeName', link.linkToAttributeName) +
      member('LinkToEntityName', link.linkToEntityName) +
      list('Orders', link.orders, orderXml),
  );
}

/** A converted query (plugin-query-conversion.mjs) as the Query member of FetchXmlToQueryExpressionResponse. */
export function queryExpressionXml(query) {
  const page = query.pageInfo;
  return result(
    'Query',
    'a:QueryExpression',
    columnSetXml('ColumnSet', query.columnSet) +
      filterXml('Criteria', query.criteria) +
      member('Distinct', query.distinct) +
      member('EntityName', query.entityName) +
      list('LinkEntities', query.linkEntities, (link) => linkXml('LinkEntity', link)) +
      list('Orders', query.orders, orderXml) +
      tag(
        'PageInfo',
        member('Count', page.count) +
          member('PageNumber', page.pageNumber) +
          member('PagingCookie', page.pagingCookie) +
          member('ReturnTotalRecordCount', page.returnTotalRecordCount),
      ) +
      member('NoLock', query.noLock) +
      (query.topCount == null ? '' : member('TopCount', query.topCount)) +
      (query.queryHints ? member('QueryHints', query.queryHints) : '<a:QueryHints/>') +
      (query.dataSource ? member('DataSource', query.dataSource) : ''),
  );
}

const braced = (id) => `{${String(id).toUpperCase()}}`;

/**
 * A typed EntityCollection as the ExecuteFetch resultset. typeCodeOf(table) is the object type code; isTableName(table,
 * column) tells the columns that hold a table name, which this result numbers.
 */
export function resultsetXml(collection, { typeCodeOf, isTableName }) {
  const columnXml = (entity, key, outer) => {
    if (outer == null) return '';
    const value = outer.type === 'AliasedValue' ? outer.value : outer;
    const text = entity.formattedValues.get(key);
    const element = (content, attributes = {}) =>
      `<${key}${Object.entries(attributes)
        .filter(([, item]) => item != null)
        .map(([name, item]) => ` ${name}="${esc(item)}"`)
        .join('')}>${esc(content)}</${key}>`;
    switch (value.type) {
      case 'guid':
        return element(braced(value.value));
      case 'EntityReference':
        return element(braced(value.id), { name: value.name, type: typeCodeOf(value.logicalName) });
      case 'boolean':
        return element(value.value ? 1 : 0, { name: text });
      case 'OptionSetValue':
        return element(value.value, { name: text });
      case 'dateTime': {
        const [date, ...time] = (text ?? '').split(' ');
        const moment = value.value instanceof Date ? value.value.toISOString() : value.value;
        return element(moment, { date: date || null, time: time.join(' ') || null });
      }
      case 'string': {
        if (!isTableName(outer.entity ?? entity.logicalName, outer.attribute ?? key)) return element(value.value);
        const code = value.value === 'none' ? 0 : typeCodeOf(value.value);
        return element(code, { name: '', formattedvalue: code });
      }
      default:
        return element(value.value, { formattedvalue: text });
    }
  };
  const cookie = collection.pagingCookie ? ` paging-cookie="${esc(collection.pagingCookie)}"` : '';
  const rows = collection.entities.map(
    (entity) =>
      `<result>${[...entity.attributes].map(([key, value]) => columnXml(entity, key, value)).join('')}</result>`,
  );
  return `<resultset morerecords="${collection.moreRecords ? 1 : 0}"${cookie}>${rows.join('')}</resultset>`;
}

/** [table, row count] pairs as the EntityRecordCountCollection of RetrieveTotalRecordCountResponse. */
export const recordCountsXml = (counts) =>
  result(
    'EntityRecordCountCollection',
    'x9:EntityRecordCountCollection',
    counts
      .map(
        ([table, count]) =>
          `<x9:KeyValuePairOfstringlong><b:key>${esc(table)}</b:key><b:value>${count}</b:value></x9:KeyValuePairOfstringlong>`,
      )
      .join(''),
  );

/** The RolePrivileges of RetrieveUserPrivilegesResponse. A privilege without a record filter names the empty one. */
export const rolePrivilegesXml = (privileges) =>
  result(
    'RolePrivileges',
    'g:ArrayOfRolePrivilege',
    privileges
      .map((row) => {
        const members = {
          BusinessUnitId: row.BusinessUnitId ?? EMPTY_GUID,
          Depth: row.Depth,
          PrivilegeId: row.PrivilegeId,
          PrivilegeName: row.PrivilegeName,
          RecordFilterId: row.RecordFilterId ?? EMPTY_GUID,
          RecordFilterUniqueName: row.RecordFilterUniqueName ?? '',
        };
        return `<g:RolePrivilege>${Object.entries(members)
          .map(([name, value]) => `<g:${name}>${esc(value)}</g:${name}>`)
          .join('')}</g:RolePrivilege>`;
      })
      .join(''),
  );
