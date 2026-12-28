// SOAP 1.1 request XML for the Organization service. Response parsing stays with each suite.
import { NS } from '../../lib/dataverse-soap-xml.mjs';

export const DECL = Object.entries(NS)
  .map(([p, uri]) => `xmlns:${p}="${uri}"`)
  .join(' ');
export const envelope = (body) => `<s:Envelope ${DECL}><s:Body>${body}</s:Body></s:Envelope>`;
export const valueEl = (type, inner) => `<b:value i:type="${type}">${inner}</b:value>`;
export const pair = (key, valueXml) =>
  `<a:KeyValuePairOfstringanyType><b:key>${key}</b:key>${valueXml}</a:KeyValuePairOfstringanyType>`;
export const str = (value) => valueEl('c:string', value);
export const int = (value) => valueEl('c:int', value);
export const refValue = (logical, id) =>
  valueEl('a:EntityReference', `<a:Id>${id}</a:Id><a:LogicalName>${logical}</a:LogicalName><a:Name i:nil="true"/>`);
export const entityValue = (logical, attributes, keys = '') =>
  valueEl(
    'a:Entity',
    `<a:Attributes>${attributes.join('')}</a:Attributes>${keys}<a:LogicalName>${logical}</a:LogicalName>`,
  );
export const execute = (type, name, pairs = []) =>
  envelope(
    `<Execute xmlns="${NS.svc}"><request i:type="a:${type}"><a:Parameters>${pairs.join('')}</a:Parameters><a:RequestName>${name}</a:RequestName></request></Execute>`,
  );
