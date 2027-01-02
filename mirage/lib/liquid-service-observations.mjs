import { LiquidError } from './liquid-engine.mjs';
import { portalField } from './portal-field.mjs';
import { portalLanguage } from './portal-languages.mjs';

const COMPONENT_NAMES = { entitylist: 'List', entityview: 'View', webform: 'Advanced form' };

/** Reports a list, view or advanced form that the export does not have. The error the site prints for it; a view has none. */
export function missingLiquidComponent(kind, options, name) {
  const fails = kind !== 'entityview';
  // The site's text names no record, so the finding does.
  options.diagnostic?.({
    code: 'COMPONENT_NOT_EXPORTED',
    severity: 'warning',
    component: kind,
    name,
    message: `${COMPONENT_NAMES[kind]} '${name}' is not in the export. The recorded site ${fails ? 'prints "Liquid error: Sequence contains no matching element"' : 'prints nothing'} for it.`,
  });
  return fails ? new LiquidError('Sequence contains no matching element') : null;
}

export function serverLogicFallback(portal, name) {
  const present = (portal.serverLogics ?? []).some(
    (record) => String(record.name ?? '').toLowerCase() === String(name).toLowerCase(),
  );
  return {
    status: present ? 501 : 404,
    diagnosticCode: present ? 'SERVER_LOGIC_UNSUPPORTED' : 'SERVER_LOGIC_NOT_FOUND',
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
  if (args?.id == null || args?.viewid == null) return null;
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
