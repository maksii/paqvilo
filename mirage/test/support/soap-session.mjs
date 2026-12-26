// A Web API and SOAP session over one invented table (x_item, solutionWebApi), with the wire shapes the .NET and
// PowerShell SDK clients send: every value typed with i:type, and an Entity that always carries its Id, empty when unset.
import { solutionWebApi, entityXml, relationshipsXml } from './solution-web-api.mjs';
import { NS } from '../../lib/dataverse-soap-xml.mjs';
import { envelope, str as text, valueEl as typed } from './soap-requests.mjs';

export { text, typed };
export const EMPTY_ID = '00000000-0000-0000-0000-000000000000';

export const pair = (key, value, prefix = 'a') =>
  `<${prefix}:KeyValuePairOfstringanyType><b:key>${key}</b:key>${value}</${prefix}:KeyValuePairOfstringanyType>`;
const pairs = (values, prefix) =>
  Object.entries(values)
    .map(([key, value]) => pair(key, value, prefix))
    .join('');
const keyAttributes = (keys) => (keys ? `<a:KeyAttributes>${pairs(keys, 'o')}</a:KeyAttributes>` : '');
/** An EntityReference value: by id, or by alternate key values with the empty id the SDK sends beside them. */
export const reference = (table, id = EMPTY_ID, keys = null) =>
  typed('a:EntityReference', `<a:Id>${id}</a:Id>${keyAttributes(keys)}<a:LogicalName>${table}</a:LogicalName>`);
export const entityInner = (table, attributes, { id = EMPTY_ID, keys = null } = {}) =>
  `<a:Attributes>${pairs(attributes)}</a:Attributes><a:EntityState i:nil="true"/><a:FormattedValues/><a:Id>${id}</a:Id>` +
  `${keyAttributes(keys)}<a:LogicalName>${table}</a:LogicalName><a:RelatedEntities/><a:RowVersion i:nil="true"/>`;
/** An Entity value; `id` and `keys` as the SDK writes them. */
export const entity = (table, attributes, options) => typed('a:Entity', entityInner(table, attributes, options));
const requestInner = (name, parameters) =>
  `<a:Parameters>${pairs(parameters)}</a:Parameters><a:RequestId i:nil="true"/><a:RequestName>${name}</a:RequestName>`;
/** A request inside an OrganizationRequestCollection. */
export const nestedRequest = (name, parameters) =>
  `<a:OrganizationRequest i:type="a:${name}Request">${requestInner(name, parameters)}</a:OrganizationRequest>`;

/** The attributes and plain results of a response: { name: { type, text } }. */
export const attributesOf = (xml) =>
  Object.fromEntries(
    [
      ...xml.matchAll(/<b:key>([^<]+)<\/b:key><b:value i:type="(?!a:Entity(?:Collection)?")([^"]+)">(.*?)<\/b:value>/g),
    ].map(([, name, type, inner]) => [name, { type, text: inner }]),
  );
export const faultText = (xml) => /<Message>([^<]*)/.exec(xml)?.[1] ?? null;

const options = (values) =>
  '<optionset><OptionSetType>picklist</OptionSetType><options>' +
  values
    .map(
      ([value, label]) =>
        `<option value="${value}"><labels><label description="${label}" languagecode="1033"/></labels></option>`,
    )
    .join('') +
  '</options></optionset>';
const COLUMNS = [
  ['x_name', 'nvarchar', '<MaxLength>200</MaxLength>'],
  ['x_code', 'nvarchar', '<MaxLength>200</MaxLength>'],
  ['x_decimal', 'decimal', '<Accuracy>2</Accuracy>'],
  ['x_float', 'float'],
  ['x_int', 'int'],
  ['x_big', 'bigint'],
  ['x_money', 'money', '<Accuracy>2</Accuracy>'],
  ['x_day', 'datetime', '<Format>date</Format><Behavior>2</Behavior>'],
  ['x_doc', 'file', '<MaxValue>32768</MaxValue>'],
  ['x_image', 'image'],
  [
    'x_choices',
    'multiselectpicklist',
    options([
      [1, 'One'],
      [2, 'Two'],
    ]),
  ],
  ['x_parent', 'lookup'],
];

const keyXml = (names) => {
  const key = `${names.join('_')}_key`;
  const attributes = names.map((name) => `<AttributeName>${name}</AttributeName>`).join('');
  return `<EntityKey Name="${key}"><LogicalName>${key}</LogicalName><EntityKeyAttributes>${attributes}</EntityKeyAttributes></EntityKey>`;
};

/**
 * solutionWebApi over the table x_item (alternate key x_code_key on x_code and one for each list of columns in `keys`,
 * lookup x_parent to itself), extended with
 * execute(name, parameters) -> { status, xml } over SOAP and create(body) -> the new row's id over the Web API.
 */
export async function soapSession({ files = {}, columns = [], keys = [], ...settings } = {}) {
  const session = await solutionWebApi(
    {
      'Entities/x_item/Entity.xml': entityXml({
        table: 'x_item',
        set: 'x_items',
        name: 'x_name',
        attributes: [...COLUMNS, ...columns],
      }).replace('</entity>', `<EntityKeys>${[['x_code'], ...keys].map(keyXml).join('')}</EntityKeys></entity>`),
      'Other/Relationships/x_item.xml': relationshipsXml([
        {
          schemaName: 'x_item_parent',
          type: 'OneToMany',
          referencing: 'x_item',
          referenced: 'x_item',
          lookup: 'x_parent',
        },
      ]),
      ...files,
    },
    settings,
  );
  const execute = async (name, parameters) => {
    const response = await session.request('../../../XRMServices/2011/Organization.svc/web', {
      method: 'POST',
      headers: {
        'content-type': 'text/xml; charset=utf-8',
        soapaction: '"http://schemas.microsoft.com/xrm/2011/Contracts/Services/IOrganizationService/Execute"',
      },
      body: envelope(
        `<Execute xmlns="${NS.svc}"><request i:type="a:${name}Request">${requestInner(name, parameters)}</request></Execute>`,
      ),
    });
    return { status: response.status, xml: await response.text() };
  };
  const create = async (body, set = 'x_items', id = 'x_itemid') => {
    const answer = await session.call(set, { method: 'POST', body, headers: { prefer: 'return=representation' } });
    if (answer.status !== 201)
      throw new Error(`${set} create answered ${answer.status}: ${JSON.stringify(answer.body)}`);
    return answer.body[id];
  };
  return { ...session, execute, create };
}
