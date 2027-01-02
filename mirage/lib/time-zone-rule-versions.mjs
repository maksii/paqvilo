// Generated from two captures, do not edit by hand: the version of every time zone whose rules all have the
// same version (88 of 141; 72 of them have one rule).
// Source: Dataverse Web API reads of 2027-01-01 in two hosted environments, with identical zones: timezonedefinitions
// (timezonecode) joined to timezonerules (timezoneruleversionnumber) by timezonedefinitionid. The captures are kept in the
// private evidence, so no test here can read them:
//   zones2-20270101T081707.json sha256 328d94a33b31ac1113f628484166f5e9ef0f725e7bca8b1aba1e7b50f1aea33b
//   zones2-20270101T081715.json sha256 d69f45069ad9a328f2c818d0c1f0e65cab02380efb816e4815c7cda54f769346
// To generate again: refuse captures whose zones differ, keep the zones whose rules have one version, group their
// codes by version.
import { UTC_CODE } from './platform-time-zones.mjs';

// [rule version, the time zone codes whose rules all have it].
const ZONES_BY_VERSION = Object.freeze([
  [
    0,
    [
      0, 2, 3, 4, 10, 13, 15, 20, 25, 30, 33, 35, 45, 50, 55, 70, 75, 83, 85, 90, 95, 100, 105, 110, 113, 115, 125, 130,
      140, 150, 155, 165, 173, 175, 185, 190, 193, 195, 200, 203, 205, 210, 215, 230, 235, 245, 250, 251, 255, 256, 260,
      265, 266, 275, 280, 290, 300,
    ],
  ],
  [1, [220]],
  [4, [92]],
  [6, [228]],
  [7, [6, 76, 284]],
  [17, [151, 174, 279]],
  [22, [176, 208, 241, 278]],
  [24, [7, 8, 9, 11, 44, 72, 77, 211, 231, 274, 276, 299]],
  [26, [197]],
  [27, [302]],
  [33, [303]],
  [53, [306, 307, 308]],
]);

const VERSIONS = new Map(ZONES_BY_VERSION.flatMap(([version, codes]) => codes.map((code) => [code, version])));

/**
 * The timezoneruleversionnumber of a row whose writer has this time zone. Stored rows are recorded for UTC and Chisinau. Which
 * rule a row takes in a zone whose rules have different versions is not recorded: such a zone gets the version of UTC, which
 * can differ from the one that Dataverse stores.
 */
export const timeZoneRuleVersion = (code = UTC_CODE) => VERSIONS.get(code) ?? VERSIONS.get(UTC_CODE);
