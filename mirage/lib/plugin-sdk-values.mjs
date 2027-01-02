import { cloneStateData } from './state-clone.mjs';
import { DataError } from './data-error.mjs';
import { exactNumeric, isExactNumeric } from './exact-numeric.mjs';

export const sdkGuidPattern = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
export const canonicalSdkId = (id) =>
  String(id ?? '')
    .replace(/[{}]/g, '')
    .toLowerCase();
export const typedSdkValue = (type, value) => ({ $type: type, value });

export function unsupportedSdk(message) {
  throw new DataError(message, 501, 'LocalPluginSdkUnsupported');
}

function fail(message) {
  throw new DataError(message, 501, 'LocalOrganizationServiceUnsupported');
}

/** SDK wire values carry their .NET type instead of erasing Money/lookups/options. */
function sdkDoubleToRecord(raw) {
  let number;
  if (typeof raw === 'number') number = raw;
  else if (typeof raw === 'string' && /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(raw)) number = Number(raw);
  else number = Number.NaN;
  if (!Number.isFinite(number)) fail('SDK Double requires a finite numeric value.');
  return number;
}

export function sdkValueToRecord(value) {
  if (isExactNumeric(value)) return cloneStateData(value);
  if (Array.isArray(value)) return value.map(sdkValueToRecord);
  if (!value || typeof value !== 'object') return value;
  switch (value.$type) {
    case 'Guid':
    case 'DateTime':
      return value.value;
    case 'Money':
    case 'Decimal':
      return exactNumeric(value.value, value.$type);
    case 'Int64':
      return exactNumeric(value.value, 'Int64');
    // The empty byte array of a removed image in a Target (dataverse-files.mjs NO_BYTES).
    case 'Bytes':
      if (value.value !== '') fail('Unsupported SDK value type: ' + value.$type);
      return cloneStateData(value);
    case 'Double':
      return sdkDoubleToRecord(value.value);
    case 'OptionSetValueCollection':
      return value.values.map((v) => v.value ?? v);
    case 'OptionSetValue':
      return value.value;
    case 'EntityReference':
      return {
        id: value.id,
        logical_name: value.logicalName,
        ...(value.name ? { name: value.name } : {}),
        ...(value.keyAttributes ? { keyAttributes: sdkValueToRecord(value.keyAttributes) } : {}),
      };
    case 'AliasedValue':
      return sdkValueToRecord(value.value);
    // A party list in a plug-in Target (an Entity[] of activityparty entities) returns as its row objects.
    case 'SdkArray':
      if (value.elementType !== 'Entity') fail('Unsupported SDK array element type: ' + value.elementType);
      return (value.values ?? []).map(sdkValueToRecord);
    case 'EntityCollection':
      return (value.entities ?? []).map(sdkValueToRecord);
    case 'Entity':
      return Object.fromEntries(Object.entries(value.attributes ?? {}).map(([k, v]) => [k, sdkValueToRecord(v)]));
    default:
      if (Object.hasOwn(value, '$type')) fail('Unsupported SDK value type: ' + value.$type);
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, sdkValueToRecord(v)]));
  }
}
