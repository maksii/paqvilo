// The names of a request's query options, read before the request reaches its resource. A name written twice is refused:
// an OData option by the service itself, any other by the routing in front of it, whose error is not an OData one
// (live open21 option.*, open22 twice.*).
import { DataError } from './data-error.mjs';

const ODATA_OPTIONS = new Set(
  '$apply $compute $count $deltatoken $expand $filter $format $id $index $orderby $search $select $skip $skiptoken $top'.split(
    ' ',
  ),
);
const ROUTE_STACK = [
  '   at Microsoft.Crm.Extensibility.OData.CrmODataUtilities.<>c__DisplayClass20_0`2.<InvokeActionAndLogMetric>b__0()',
  '   at Microsoft.PowerApps.CoreFramework.ActivityLoggerExtensions.Execute[TResult](ILogger logger, EventId eventId, ActivityType activityType, Func`1 func, IEnumerable`1 additionalCustomProperties)',
  '   at Microsoft.Xrm.Telemetry.XrmTelemetryExtensions.Execute[TResult](ILogger logger, XrmTelemetryActivityType activityType, Func`1 func)',
  '   at Microsoft.Crm.Extensibility.OData.CrmODataUtilities.InvokeActionAndLogMetric[R,T](Func`1 action, XrmTelemetrySingletonActivityType`1 activityType, IHttpContext httpContext)',
];
const MATCH_STACK = [
  '   at Microsoft.AspNet.OData.Routing.ODataPathRouteConstraint.Match(HttpRequestMessage request, IHttpRoute route, String parameterName, IDictionary`2 values, HttpRouteDirection routeDirection)',
  '   at System.Web.Http.Routing.HttpRoute.ProcessConstraint(HttpRequestMessage request, Object constraint, String parameterName, HttpRouteValueDictionary values, HttpRouteDirection routeDirection)',
  '   at System.Web.Http.Routing.HttpRoute.ProcessConstraints(HttpRequestMessage request, HttpRouteValueDictionary values, HttpRouteDirection routeDirection)',
  '   at System.Web.Http.Routing.HttpRoute.GetRouteData(String virtualPathRoot, HttpRequestMessage request)',
  '   at System.Web.Http.WebHost.Routing.HttpWebRoute.GetRouteData(HttpContextBase httpContext)',
];
// A path the parser does not implement: a reference to a metadata set or item (live open27 path.006, .010).
const PATH_STACK = [
  '   at Microsoft.OData.UriParser.PathSegmentHandler.Handle(ReferenceSegment segment)',
  '   at Microsoft.OData.UriParser.ODataPath.WalkWith(PathSegmentHandler handler)',
  '   at Microsoft.AspNet.OData.Routing.DefaultODataPathHandler.Parse(String serviceRoot, String odataPath, IServiceProvider requestContainer, Boolean template)',
  '   at Microsoft.AspNet.OData.Routing.DefaultODataPathHandler.Parse(String serviceRoot, String odataPath, IServiceProvider requestContainer)',
  '   at Microsoft.Crm.Extensibility.ODataV4.Routing.CrmODataPathHandler.ParseODataPathWithExceptionHandling(String serviceRoot, String odataPath, IServiceProvider requestContainer)',
  '   at Microsoft.Crm.Extensibility.ODataV4.Routing.CrmODataPathHandler.<>c__DisplayClass1_0.<Parse>b__0()',
  ...ROUTE_STACK,
  '   at Microsoft.AspNet.OData.Routing.ODataPathRouteConstraint.GetODataPath(String oDataPathString, String uriPathString, String queryString, Func`1 requestContainerFactory)',
  ...MATCH_STACK,
].join('\r\n');
// A parameter alias of an unbound function that the query does not give (live cov-operations alias-declared-missing-value).
const FUNCTION_IMPORT_STACK = [
  '   at Microsoft.AspNet.OData.Routing.ODataPathSegmentHandler.TranslateNode(Object node, String functionName, String parameterName)',
  '   at System.Linq.Enumerable.ToDictionary[TSource,TKey,TElement](IEnumerable`1 source, Func`2 keySelector, Func`2 elementSelector, IEqualityComparer`1 comparer)',
  '   at Microsoft.AspNet.OData.Routing.ODataPathSegmentHandler.Handle(OperationImportSegment segment)',
  '   at Microsoft.AspNet.OData.Routing.ODataPath..ctor(IEnumerable`1 segments)',
  ...PATH_STACK.split('\r\n').slice(2),
].join('\r\n');
const REPEATED_NAME_STACK = [
  '   at Microsoft.Crm.Extensibility.OData.Extensions.CRMHttpRequestExtensions.QueryParameterDictionary(HttpRequestMessage request)',
  '   at Microsoft.Crm.Extensibility.OData.CrmODataHeaders.ProcessVersioningQueryParameters()',
  '   at Microsoft.Crm.Extensibility.OData.CrmODataHeaders..ctor(HttpRequestMessage request, IHttpContextProvider httpContextProvider, IFeatureEnabledHelper featureEnabledHelper, IDVPlatformConfigResolver platformConfigResolver)',
  '   at Microsoft.Crm.Extensibility.ODataV4.Edm.EdmExtensions.GetCrmODataRequestHeader(HttpRequestMessage request)',
  '   at Microsoft.Crm.Extensibility.ODataV4.Routing.CrmODataRoutingConvention.SelectControllerImplementation(ODataPath odataPath, HttpRequestMessage request)',
  ...ROUTE_STACK,
  '   at Microsoft.AspNet.OData.Routing.ODataPathRouteConstraint.SelectControllerName(ODataPath path, HttpRequestMessage request)',
  ...MATCH_STACK,
].join('\r\n');

const STACKS = { functionImport: FUNCTION_IMPORT_STACK };

const decoded = (text) => {
  try {
    return decodeURIComponent(text.replaceAll('+', ' '));
  } catch {
    return text;
  }
};
const partsOf = (url) => (url.search ? url.search.slice(1).split('&') : []);
/** Whether a query has an option without a name; an empty part between two `&` is one (live open24 empty.*). */
export const hasUnnamedOption = (url) => partsOf(url).some((part) => decoded(part.split('=')[0]) === '');
/** Refuse a query that names an option twice. The routing looks at one of a resource it knows alone (`routed`). */
export function assertQueryNames(url, { routed = true } = {}) {
  if (!url.search) return;
  const seen = new Set(),
    repeated = new Set();
  for (const part of partsOf(url)) {
    const name = decoded(part.split('=')[0]);
    if (seen.has(name)) repeated.add(name);
    seen.add(name);
  }
  if (!repeated.size) return;
  const option = [...repeated].find((name) => ODATA_OPTIONS.has(name));
  if (!option && !routed) return;
  const name = option ?? [...repeated][0];
  throw new DataError(
    `Query option '${name}' was specified more than once, but it must be specified at most once.`,
    400,
    'InvalidRequest',
    { innerCode: '0x80060888', route: true, ...(option ? {} : { routing: true }) },
  );
}
/** The body the routing answers instead of an OData error: `details.exception` names another class than the repeated name's. */
export const routingErrorBody = ({ message, details }) => ({
  Message: message,
  ExceptionMessage: message,
  ExceptionType: details.exception ?? 'Microsoft.OData.ODataException',
  StackTrace: STACKS[details.stack] ?? (details.exception ? PATH_STACK : REPEATED_NAME_STACK),
  ErrorCode: details.innerCode,
});
