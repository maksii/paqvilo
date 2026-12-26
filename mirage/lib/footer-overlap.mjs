// The report of lib/footer-overlap-check.js: what the footer of a page covers, as findings. The page that sends it is the
// visitor's, so every text in it is untrusted: only the known fields are read, bounded and without control characters.
export const FOOTER_OVERLAP_ROUTE = '/__sim/footer-overlap';
export const FOOTER_OVERLAP_LIMIT = 8 * 1024;
const FOOTER_OVERLAP_CODE = 'PAGE_FOOTER_OVERLAP';
const ITEMS = 5;
const TEXT = 200;
// The entries one runtime lists: a page that names ever new elements cannot push other findings out of the list.
const ENTRIES = 50;

// Control, format, unassigned and line separator characters, which a list or a terminal would act on.
const text = (value) =>
  typeof value === 'string'
    ? value
        .replace(/[\p{C}\p{Zl}\p{Zp}]+/gu, ' ')
        .trim()
        .slice(0, TEXT)
    : '';
const whole = (value, most) => (Number.isFinite(value) ? Math.min(most, Math.max(0, Math.round(value))) : 0);

function overlapFinding(item, path, width) {
  const selector = text(item?.selector),
    footer = text(item?.footer),
    coveredPixels = whole(item?.pixels, 100_000),
    coveredPercent = whole(item?.percent, 100);
  if (!selector || !footer || !coveredPixels) return null;
  return {
    code: FOOTER_OVERLAP_CODE,
    severity: 'warning',
    path,
    selector,
    footer,
    width,
    coveredPixels,
    coveredPercent,
    message:
      `The footer ${footer} covers ${selector} at the end of ${path}: ${coveredPixels} pixels of its height, ` +
      `${coveredPercent}% of its area, in a window ${width} pixels wide. ` +
      'Mirage shows the layout as the sources define it. Correct the styles of the page or its footer.',
  };
}

/** The findings of one report, [] for a body that is none. */
function footerOverlapFindings(report) {
  const path = text(report?.page),
    width = whole(report?.width, 100_000);
  if (!path.startsWith('/') || !width || !Array.isArray(report.items)) return [];
  return report.items
    .slice(0, ITEMS)
    .map((item) => overlapFinding(item, path, width))
    .filter(Boolean);
}

/**
 * Answers the report of a page: `accepts(token)` tells whether the page's request token is this visitor's, `body()` reads
 * the JSON body, `listed()` answers the findings the runtime lists and `record(finding)` adds one.
 */
export async function answerFooterOverlap(req, res, { origin, accepts, body, listed, record }) {
  const answer = (status, headers = {}) => {
    res.writeHead(status, { 'cache-control': 'no-store', ...headers });
    res.end();
  };
  if (req.method !== 'POST') return answer(405, { allow: 'POST' });
  if (req.headers.origin && req.headers.origin !== origin) return answer(403);
  const report = await body();
  if (!accepts(report?.__RequestVerificationToken)) return answer(403);
  for (const finding of footerOverlapFindings(report)) {
    const entries = listed().filter((entry) => entry.code === FOOTER_OVERLAP_CODE);
    const known = entries.some((entry) => entry.path === finding.path && entry.selector === finding.selector);
    if (known || entries.length < ENTRIES) record(finding);
  }
  return answer(204);
}
