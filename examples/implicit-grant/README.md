# Power Pages contact access with Azure Functions

This demo signs a visitor into Power Pages, requests a portal ID token, and calls an independent HTTP-triggered Azure Function. The Function verifies the token against the portal's public RSA key. It uses the verified subject as the Dataverse contact ID and its own Dataverse application identity to read the contact's current permission. An active, permitted contact receives a guide. A signed-in contact without permission receives a 403.

## Run on localhost

Use the Node version in the toolkit checkout's `.node-version` for Mirage. Install Azure Functions Core Tools v4 and make Node.js 22 or 24 available for the Function worker. When your shell's `node` runs Mirage's newer version, set `IMPLICIT_GRANT_FUNCTIONS_NODE` to the Function's Node executable. The launcher finds MSI and npm installations on the Windows PATH. Use `IMPLICIT_GRANT_FUNC` to select a particular Core Tools executable. [Azure Functions Core Tools](https://learn.microsoft.com/en-us/azure/azure-functions/functions-run-local) · [Supported Node.js versions](https://learn.microsoft.com/en-us/azure/azure-functions/functions-versions)

From a prepared Paqvilo checkout, run:

```sh
npm --prefix examples/implicit-grant/functions ci
node examples/implicit-grant/run-local.mjs
```

To check the installed tools and all three ports without starting the demo, run `node examples/implicit-grant/run-local.mjs --check`. Startup performs the same checks and waits for the Function to accept the portal's origin and reject an anonymous invocation before displaying the URLs.

Open [the demo portal](http://127.0.0.1:8788). Choose **Sign in**, pick **Avery Grant** and select **Open guide**. Sign out and repeat with **Morgan Vale** to see the denial. Both decisions show a request reference. Search for that reference in the Core Tools terminal logs. The terminal also prints the local Function and Dataverse URLs.

The launcher starts Core Tools on port 7071, Mirage on port 8788, and Mirage's native Dataverse service on port 8789. It passes an in-memory local application secret to both sides and stops the owned processes on Ctrl+C. Set a stable `IMPLICIT_GRANT_DATAVERSE_SECRET` before launching if you want changes to persist under the example's ignored `.paqvilo/local` directory. To change outcomes, open the simulator's data editor, set the contact's **Can open the secure guide** field, then request the guide again. The Function checks the current permission on each request.

### Configure your portal and Function

| Component   | Setting                                                                                                                                                                                                                                                                                        |
| ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Power Pages | Include the client ID in `ImplicitGrantFlow/RegisteredClientId`. The demo uses `paqvilo-guide`. Other registered IDs are separated by semicolons.                                                                                                                                              |
| Power Pages | `Demo/ImplicitGrant/ClientId` supplies the browser client ID. `Demo/ImplicitGrant/FunctionUrl` supplies the full HTTPS trigger URL, or its loopback HTTP equivalent. These two settings belong to this example.                                                                                |
| Mirage      | Set `browserAccess: true` on the HTTP service in [the example catalogue](paqvilo.config.yml) or in **Setup → Outside services** if portal confinement is enabled. Keep the Function at a separate origin.                                                                                      |
| Function    | Set `PORTAL_ORIGIN` to the portal's exact origin and `PORTAL_CLIENT_ID` to its registered ID. The Function uses the configured origin for CORS and public-key retrieval.                                                                                                                       |
| Dataverse   | Create a Contact Yes/No column with default **No** (sample logical name `pqdemo_allowaction`). Create a security role with organization-level **Read** on Contact, assign it to the Function's application user, then select the permission on the demo contact that should receive the guide. |
| Function    | Set `DATAVERSE_ORIGIN` to the organization origin and set `DATAVERSE_PERMISSION_COLUMN` if your column uses another logical name.                                                                                                                                                              |

Keep the guide permission column writable only by administrators or a trusted approval process. Apply that rule to
portal forms, the portal Web API and flows that can update contacts.

To run the services in separate terminals, set `IMPLICIT_GRANT_DATAVERSE_SECRET` in the terminal that runs Mirage, and start it with:

```sh
node bin/paqvilo.mjs mirage dev --config examples/implicit-grant/paqvilo.config.yml --site implicit-grant
```

In the Function terminal, use [the local settings template](functions/local.settings.example.json) as a reference and supply the same value as `DATAVERSE_CLIENT_SECRET`. Set these values in that terminal or copy the template to the ignored `functions/local.settings.json`. Run `func start` from [the Function directory](functions/). Use the exact host names in the settings. `localhost` and `127.0.0.1` represent different browser origins.

### Verify a portal token without Dataverse

Use `POST /api/verify-token` to check the Power Pages signing certificate and token claims independently of contact
permissions. Follow the signing, HTTPS, CORS and CSP steps below. Before deploying, set `PORTAL_ORIGIN` to the exact
HTTPS site origin and `PORTAL_CLIENT_ID` to one registered client ID. Leave all `DATAVERSE_*` settings unset.
The Functions host registers only `verifyToken` at startup. The guide endpoint requires a Dataverse origin and
either a managed identity setting or all three client credentials. Keep the demo page pointed at the guide endpoint.

Use this example in a signed-in page's JavaScript. Replace the client ID and Function hostname with your own
trusted settings. Call `verifyPortalToken()` from a button handler. Each request uses independent random state and
nonce values of exactly 20 URL-safe characters. The HTTP triggers use anonymous Functions authentication so the
browser never needs a Function key. The application verifies the portal bearer on every POST.

```js
async function verifyPortalToken() {
  const challenge = () =>
    btoa(String.fromCodePoint(...crypto.getRandomValues(new Uint8Array(15))))
      .replaceAll('+', '-')
      .replaceAll('/', '_');
  const state = challenge();
  const nonce = challenge();
  const query = new URLSearchParams({ client_id: 'paqvilo-guide', response_type: 'token', state, nonce });
  const portal = await fetch('/_services/auth/token?' + query, {
    method: 'POST',
    headers: { 'X-Requested-With': 'XMLHttpRequest' },
    credentials: 'same-origin',
    cache: 'no-store',
    redirect: 'error',
  });
  if (!portal.ok || portal.headers.get('state') !== state) throw new Error('Portal token request failed.');
  const token = (await portal.text()).trim();
  if (token.length >= 16384 || !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(token)) throw new Error('Invalid token format.');
  const response = await fetch('https://function-app.example/api/verify-token', {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ nonce }),
    credentials: 'omit',
    cache: 'no-store',
    redirect: 'error',
  });
  const { verified, correlationId } = await response.json();
  return { verified: response.status === 200 && verified === true, correlationId };
}
```

A successful check returns HTTP 200 with `{"verified":true,"correlationId":"<request reference>"}`. It grants no
contact permissions. A missing or invalid bearer or a mismatched nonce returns 401. A malformed body or an
`action` field returns 400 with a valid bearer. Check the allowed origin for 403, public-key retrieval for 502
and Function settings for 503. Record only the result and request reference. Keep tokens and nonces out of logs.

### Use an Azure-hosted Function

1. In Power Platform admin center, upload a dedicated signing certificate under **Security → Custom Certificates**. The management API certificate type for this section is `MANAGED`. In Portal Management, set `CustomCertificates/ImplicitGrantflow` to its thumbprint and register the client ID on that website. Keep the ID token lifetime short. [Power Pages flow and site settings](https://learn.microsoft.com/en-us/power-pages/security/oauth-implicit-grant-flow) · [Certificate upload requirements](https://learn.microsoft.com/en-us/power-pages/admin/manage-custom-certificates)
2. Deploy [the Function project](functions/) to a Node.js 22 or 24 Functions v4 app and enable HTTPS only. Set the portal origin, client ID, Dataverse origin and permission column using the Function app's environment settings. Set the Azure Function app's CORS allowlist to the exact Power Pages origin and leave credentialed CORS disabled. If the site sets a CSP, add the Function origin to the site's `connect-src`. [Azure Functions settings and CORS](https://learn.microsoft.com/en-us/azure/azure-functions/functions-how-to-use-azure-function-app-settings)
3. Enable the Function app's managed identity and register its **application (client) ID** as a Dataverse application user. Assign the Contact read role. Set `DATAVERSE_MANAGED_IDENTITY=system` for the system-assigned identity, or its application GUID for a user-assigned identity. Alternatively, configure `DATAVERSE_TENANT_ID`, `DATAVERSE_CLIENT_ID` and `DATAVERSE_CLIENT_SECRET` for an Entra application user. Leave `DATAVERSE_AUTHORITY_ORIGIN` unset when using Entra. [Managed identity in Azure Functions](https://learn.microsoft.com/en-us/azure/app-service/overview-managed-identity) · [Dataverse application users](https://learn.microsoft.com/en-us/power-platform/admin/manage-application-users)
4. Add a demo page to the target website using the [localized page assets](portal/web-pages/home/content-pages/). Add the two example site settings for the client ID and trigger URL. For the deployed demo, set the URL to `https://<function-app>/api/contact-action` and verify the two contacts receive their respective decisions.

To offer both English and German, publish both website languages and add the same demo assets to each localized page.
Use the page's **English** and **Deutsch** links to check switching languages and returning from sign-in.

For private sites where the Function cannot read the public-key endpoint, set `PORTAL_PUBLIC_KEY_PEM` to the site's
verified RSA **public** key from an administrator-controlled source. Update the pinned key when rotating the site's
signing certificate. With no pin, the Function retrieves the key from the configured portal's public-key endpoint.

Verify the application user's effective Contact **Read** depth after assigning the role. In the hosted demo, Dataverse
also required user-level **Read** on System Job (`prvReadAsyncOperation`) for the Contact retrieval pipeline. Add that
privilege if Dataverse reports it missing for your application user.

### Find hosted request references in Azure

Connect the Function app to workspace-based Application Insights with `APPLICATIONINSIGHTS_CONNECTION_STRING`.
For the system-assigned identity, grant **Monitoring Metrics Publisher** on that Application Insights resource and
set `APPLICATIONINSIGHTS_AUTHENTICATION_STRING=Authorization=AAD`. Disable local authentication on the Function's
dedicated Application Insights resource. If you also enable
[Power Pages server diagnostics](https://learn.microsoft.com/en-us/power-pages/go-live/monitor-server-diagnostics-application-insights),
use a separate Application Insights resource for the portal. Its preview integration requires local authentication.
Use a dedicated workspace and set its retention and daily ingestion cap to fit your demo. The sample disables automated
dependency collection because Dataverse record URLs can identify contacts. [Configure Azure Functions monitoring](https://learn.microsoft.com/en-us/azure/azure-functions/configure-monitoring)

Copy the request reference from the demo. In the linked Log Analytics workspace, open **Logs** and run this query
with that reference to find the Function decision and elapsed time. For a dependency failure, read the service,
upstream status and upstream request ID alongside the reference. For `/api/verify-token`, replace `contact_action`
with `token_verification` in the filter.

```kusto
let requestReference = "<request reference>";
AppTraces
| where TimeGenerated > ago(1h)
| where Message contains '"contact_action"'
| extend Event = parse_json(Message)
| where tostring(Event.correlationId) == requestReference
| project TimeGenerated, Status = toint(Event.status), Code = tostring(Event.code),
          DurationMs = todouble(Event.durationMs), Service = tostring(Event.service),
          UpstreamStatus = toint(Event.upstreamStatus), UpstreamRequestId = tostring(Event.upstreamRequestId)
| order by TimeGenerated desc
```

### Authorization and diagnostics

The browser generates independent state and nonce values per request. It compares the returned state and sends the token and nonce to the configured Function without cookies. The Function verifies the RS256 signature, expected issuer, audience, application ID, validity period, signed nonce and contact subject before looking up permissions. The token authorizes only the call to this consumer. Dataverse receives a separate application access token. The demo action has no side effects. For writes, use an idempotency key to prevent duplicate submissions and a server-issued, single-use challenge bound to the action to prevent replay. The browser nonce is a request binding and can be repeated with the same bearer while it is valid.

| What you see                       | What to check                                                                                                                |
| ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| Sign-in prompt                     | Select a contact, or sign in again after session expiry.                                                                     |
| `PortalSTS0001`                    | Check the client ID against `ImplicitGrantFlow/RegisteredClientId`.                                                          |
| `PortalSTS0018`                    | Check the signing certificate selection or the Mirage private key file.                                                      |
| Function rejects the token         | Check portal origin, registered client ID, clock and signing key.                                                            |
| Function unreachable from the page | Check the Function URL, CORS, site CSP and Mirage's **Outside services** status.                                             |
| 403 access denied                  | Check the contact is active and the guide access field is true.                                                              |
| Function dependency error          | Look up the request reference in the Function logs, then check the key endpoint, application user and Dataverse permissions. |

The Function returns the same request reference in its JSON response and `X-Correlation-Id` header. Its structured log
records the decision, status, reference and duration. Dependency failures identify the failed service and include
validated upstream error codes and request identifiers when available. The log excludes the bearer, application secret,
nonce and contact identity. When Dataverse rejects a cached application grant, the Function refreshes it once and
retries the read within the same request budget.

### Verify

Run these checks from the root of a prepared Paqvilo source checkout after installing the Function dependencies.
The npm package includes the demo and launcher. Only the source checkout has the tests of the launcher and the browser.
The browser test launches Microsoft Edge on every platform, including Linux. Install Edge before running it.

```sh
npm run test:implicit-grant
node --test --import ./test/browser-bootstrap.mjs --test-timeout=120000 examples/implicit-grant/flow-browser.test.mjs
```

The examples CI lane runs the launcher and Function tests. The browser test starts Core Tools and Mirage, signs in as
both demo contacts, verifies the portal and Function responses, and checks which application identity read Dataverse.
It writes screenshots and a sanitized result under the example's ignored `.paqvilo/evidence` directory.

The portal endpoint follows the [Microsoft Token Endpoint sample](https://github.com/microsoft/PowerApps-Samples/blob/master/portals/TokenEndpoint.js). The Function follows the issuer, audience and public-key verification contract from the [Microsoft external Web API sample](https://github.com/microsoft/PowerApps-Samples/tree/master/portals/ExternalWebApiConsumingPortalOAuthTokenSample), and uses the Dataverse contact ID as the permission lookup key.
