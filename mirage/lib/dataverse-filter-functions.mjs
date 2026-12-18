// The functions of the OData grammar the Dataverse $filter reader knows by name: their overloads, as its refusal lists them,
// and their result types. Evidence: the Dataverse filter runs of 2026-12-17.
const STRING = 'Edm.String Nullable=true';
const pairs = (name, ...types) => types.flatMap((type) => [`${name}(${type})`, `${name}(${type} Nullable=true)`]);
const rounding = (name) => [
  `${name}(Edm.Double)`,
  `${name}(Edm.Decimal)`,
  `${name}(Edm.Double Nullable=true)`,
  `${name}(Edm.Decimal Nullable=true)`,
];
const POINT_IN_TIME = ['Edm.DateTimeOffset', 'Edm.Date'];
const CLOCK = ['Edm.DateTimeOffset', 'Edm.Duration', 'Edm.TimeOfDay'];
const NUMBERS = ['Edm.Int32', 'Edm.Int64', 'Edm.Single', 'Edm.Double', 'Edm.Decimal'];

const text = (name, count, result) => [
  name,
  {
    overloads: [`${name}(${new Array(count).fill(STRING).join(', ')})`],
    accepts: [new Array(count).fill(['Edm.String'])],
    result,
  },
];
// A date reads where a date and time does.
const one = (name, types, result, overloads = pairs(name, ...types)) => [
  name,
  { overloads, accepts: [[types.includes('Edm.DateTimeOffset') ? [...types, 'Edm.Date'] : types]], result },
];
const none = (name) => [name, { overloads: [`${name}()`], accepts: [[]], result: 'Edm.DateTimeOffset' }];
const round = (name) => one(name, NUMBERS, ([type]) => (type === 'Edm.Decimal' ? type : 'Edm.Double'), rounding(name));
const integers = ['Edm.Int32', 'Edm.Int32 Nullable=true'];
const shape = (name, type, count) => {
  const parameter = `${type} Nullable=true`;
  return `${name}(${new Array(count).fill(parameter).join(', ')})`;
};

export const FILTER_FUNCTIONS = new Map([
  text('contains', 2, 'Edm.Boolean'),
  text('startswith', 2, 'Edm.Boolean'),
  text('endswith', 2, 'Edm.Boolean'),
  text('matchesPattern', 2, 'Edm.Boolean'),
  text('concat', 2, 'Edm.String'),
  text('indexof', 2, 'Edm.Int32'),
  text('tolower', 1, 'Edm.String'),
  text('toupper', 1, 'Edm.String'),
  text('trim', 1, 'Edm.String'),
  text('length', 1, 'Edm.Int32'),
  one('year', POINT_IN_TIME, 'Edm.Int32'),
  one('month', POINT_IN_TIME, 'Edm.Int32'),
  one('day', POINT_IN_TIME, 'Edm.Int32'),
  one('hour', CLOCK, 'Edm.Int32'),
  one('minute', CLOCK, 'Edm.Int32'),
  one('second', CLOCK, 'Edm.Int32'),
  one('fractionalseconds', ['Edm.DateTimeOffset', 'Edm.TimeOfDay'], 'Edm.Decimal'),
  one('date', ['Edm.DateTimeOffset'], 'Edm.Date'),
  one('time', ['Edm.DateTimeOffset'], 'Edm.TimeOfDay'),
  one('totaloffsetminutes', ['Edm.DateTimeOffset'], 'Edm.Int32'),
  one('totalseconds', ['Edm.Duration'], 'Edm.Decimal'),
  round('round'),
  round('floor'),
  round('ceiling'),
  none('now'),
  none('mindatetime'),
  none('maxdatetime'),
  [
    'substring',
    {
      overloads: [
        ...integers.map((start) => `substring(${STRING}, ${start})`),
        ...integers.flatMap((length) => integers.map((start) => `substring(${STRING}, ${start}, ${length})`)),
      ],
      accepts: [
        [['Edm.String'], ['Edm.Int32']],
        [['Edm.String'], ['Edm.Int32'], ['Edm.Int32']],
      ],
      result: 'Edm.String',
    },
  ],
  [
    'geo.distance',
    {
      overloads: [shape('geo.distance', 'Edm.GeographyPoint', 2), shape('geo.distance', 'Edm.GeometryPoint', 2)],
      accepts: ['Edm.GeographyPoint', 'Edm.GeometryPoint'].map((point) => [[point], [point]]),
      result: 'Edm.Double',
    },
  ],
  [
    'geo.length',
    {
      overloads: [shape('geo.length', 'Edm.GeometryLineString', 1), shape('geo.length', 'Edm.GeographyLineString', 1)],
      accepts: [[['Edm.GeometryLineString']], [['Edm.GeographyLineString']]],
      result: 'Edm.Double',
    },
  ],
  // A point and a polygon of one kind: named, then refused as unsupported (live cov-odata-query filter.function.geoIntersects).
  [
    'geo.intersects',
    {
      overloads: ['Geography', 'Geometry'].map(
        (kind) => `geo.intersects(Edm.${kind}Point Nullable=true, Edm.${kind}Polygon Nullable=true)`,
      ),
      accepts: ['Geography', 'Geometry'].map((kind) => [[`Edm.${kind}Point`], [`Edm.${kind}Polygon`]]),
      result: 'Edm.Boolean',
    },
  ],
]);

/** The result type of a call with these argument types (null for a null), or undefined when no overload takes them. */
export function filterFunctionResult({ accepts, result }, types) {
  const fits = accepts.some(
    (parameters) =>
      parameters.length === types.length &&
      parameters.every((allowed, index) => types[index] === null || allowed.includes(types[index])),
  );
  if (!fits) return undefined;
  return typeof result === 'function' ? result(types) : result;
}
