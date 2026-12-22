// What a hosted site refuses in the address of a page request, for every visitor (captures of 2026-12-22, two equal
// runs; ASP.NET request validation, System.Web.CrossSiteScriptingValidation.IsDangerousString and the invalid path
// characters). A parameter name and a form post are not checked.
const DANGEROUS_VALUE = /<[a-z!?/]|&#/i;
const DANGEROUS_PATH = /[<>&]/;

const refusal = (code, collection) => ({
  status: 500,
  code,
  // Names no parameter and no value.
  message: `A potentially dangerous Request.${collection} value was detected from the client.`,
});

function decodedPath(pathname) {
  try {
    return decodeURIComponent(pathname);
  } catch {
    return pathname;
  }
}

/** `observed.requestValidation: diagnostic` renders the page as if the site accepted the address. */
const validates = (observed) => observed?.requestValidation !== 'diagnostic';

export const pagePathRefusal = (url, observed) =>
  validates(observed) && DANGEROUS_PATH.test(decodedPath(url.pathname))
    ? refusal('PAGE_PATH_REQUEST_VALIDATION', 'Path')
    : null;

/** Inspects every decoded value, including earlier duplicate values that a dictionary would overwrite. */
export const pageQueryRefusal = (url, observed) =>
  validates(observed) && [...url.searchParams.values()].some((value) => DANGEROUS_VALUE.test(value))
    ? refusal('PAGE_QUERY_REQUEST_VALIDATION', 'QueryString')
    : null;
