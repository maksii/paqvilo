import { LiquidError } from './liquid-engine.mjs';
import { portalField } from './portal-field.mjs';
import { portalLanguage } from './portal-languages.mjs';
import { observedValue } from './observed-settings.mjs';

/** The recorded site's answers, the default; `dotliquid` selects the empty output of the pinned reference. */
function observedLiquidServiceTags(options = {}) {
  const observed = options.observed ?? options.config?.observed ?? options.portal?.observed;
  return observedValue(observed, 'liquidServiceTags') === 'observed';
}

const COMPONENT_NAMES = { entitylist: 'List', entityview: 'View', webform: 'Advanced form' };

export function missingLiquidComponent(kind, options, name) {
  if (!observedLiquidServiceTags(options)) return false;
  const fails = kind === 'webform' || kind === 'entitylist';
  // The site's text names no record, so the finding does.
  if (fails || kind === 'entityview')
    options.diagnostic?.({
      code: 'COMPONENT_NOT_EXPORTED',
      severity: 'warning',
      component: kind,
      name,
      message: `${COMPONENT_NAMES[kind]} '${name}' is not in the export. The recorded site ${fails ? 'prints "Liquid error: Sequence contains no matching element"' : 'prints nothing'} for it.`,
    });
  if (fails) throw new LiquidError('Sequence contains no matching element');
  return kind === 'entityview';
}

export function serverLogicFallback(portal, name, observed) {
  const present = (portal.serverLogics ?? []).some(
    (record) => String(record.name ?? '').toLowerCase() === String(name).toLowerCase(),
  );
  const absentObserved = observedLiquidServiceTags({ observed }) && !present;
  return {
    status: absentObserved ? 404 : 501,
    diagnosticCode: absentObserved ? 'SERVER_LOGIC_NOT_FOUND' : 'SERVER_LOGIC_UNSUPPORTED',
  };
}

const attr = (value) =>
  String(value ?? '').replace(
    /[&<>"']/g,
    (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character],
  );

/**
 * The chart tag's markup (captured, hosted session F3 PAGE-06b). The platform chart script draws it from
 * /_services/visualizations/get-chart-builder (portal-chart-builder.mjs); Mirage ships no chart script of its own.
 */
export function observedChartMarkup(args, context, options) {
  if (!observedLiquidServiceTags(options) || args?.id == null || args?.viewid == null) return null;
  const portal = options.portal;
  const websiteId = String(portal.website?.id ?? '')
    .replace(/[{}]/g, '')
    .toLowerCase();
  const language =
    context.website?.selected_language?.code ??
    context.__language?.code ??
    portal.language?.code ??
    portalLanguage({ lcid: portalField(portal.website ?? {}, 'website_language') })?.code ??
    'en-US';
  options.diagnostic?.({
    code: 'LIQUID_CHART_MARKUP_ONLY',
    severity: 'warning',
    component: 'chart',
    message:
      'The observed chart tag emits the chart markup only. The platform chart script, when the page loads it (a captured platform shell), draws it from /_services/visualizations/get-chart-builder; Mirage draws no chart itself.',
  });
  return `<div class="crm-chart" data-chartid="${attr(args.id)}" data-lang="${attr(language)}" data-serviceurl="${attr('/_services/visualizations/get-chart-builder?__portalScopeId__=' + websiteId)}" data-viewid="${attr(args.viewid)}"></div>`;
}

export function observedSearchUnavailable(options) {
  if (observedLiquidServiceTags(options))
    throw new LiquidError('There were no exact matches. Make sure search is enabled for this environment.');
}
