# Power Pages contact access with Azure Functions

This demo signs a visitor into Power Pages, requests a portal ID token, and calls an independent HTTP-triggered Azure Function. The Function verifies the token against the portal's public RSA key. It uses the verified subject as the Dataverse contact ID and its own Dataverse application identity to read the contact's current permission. An active, permitted contact receives a guide. A signed-in contact without permission receives a 403.

## Run on localhost

Use the Node version in the toolkit checkout's `.node-version` for Mirage, and install [Azure Functions Core Tools v4](https://learn.microsoft.com/en-us/azure/azure-functions/functions-run-local). The Function uses the [Azure Functions Node.js v4 programming model](https://learn.microsoft.com/en-us/azure/azure-functions/functions-reference-node). On Windows, point `IMPLICIT_GRANT_FUNCTIONS_NODE` to a supported Node 22 or 24 executable if Mirage's Node version is first on PATH. If `func` is unavailable to child processes, set `IMPLICIT_GRANT_FUNC` to the Core Tools executable (`func.exe` on Windows).

From a prepared Paqvilo checkout, run:

```sh
npm --prefix examples/implicit-grant/functions ci
node examples/implicit-grant/run-local.mjs
```

Open [the demo portal](http://127.0.0.1:8788). Choose **Sign in**, pick **Avery Grant** and select **Open guide**. Sign out and repeat with **Morgan Vale** to see the denial. Both decisions show a request reference. Search for that reference in the Core Tools terminal logs. The terminal also prints the local Function and Dataverse URLs.

The launcher starts its own Core Tools host on port 7071 and Mirage with its native Dataverse service on ports 8788 and 8789. It generates a local application secret in memory, passes it to both sides, and stops its processes on Ctrl+C. Set a stable `IMPLICIT_GRANT_DATAVERSE_SECRET` before launching if you want changes to persist across runs under the example's ignored `.paqvilo/local` directory. To change outcomes, open the simulator's data editor, set the contact's **Can open the secure guide** field, then request the guide again. A fresh permission lookup runs on each action.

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

### Use an Azure-hosted Function

1. In Power Platform admin center, upload a dedicated signing certificate under **Security → Custom Certificates**. The management API certificate type for this section is `MANAGED`. In Portal Management, set `CustomCertificates/ImplicitGrantflow` to its thumbprint and register the client ID on that website. Keep the ID token lifetime short. [Power Pages flow and site settings](https://learn.microsoft.com/en-us/power-pages/security/oauth-implicit-grant-flow) · [Certificate upload requirements](https://learn.microsoft.com/en-us/power-pages/admin/manage-custom-certificates)
2. Deploy [the Function project](functions/) to a Node.js 22 or 24 Functions v4 app and enable HTTPS only. Set the portal origin, client ID, Dataverse origin and permission column using the Function app's environment settings. Set the Azure Function app's CORS allowlist to the exact Power Pages origin and leave credentialed CORS disabled. If the site sets a CSP, add the Function origin to the site's `connect-src`. [Azure Functions settings and CORS](https://learn.microsoft.com/en-us/azure/azure-functions/functions-how-to-use-azure-function-app-settings)
3. Enable the Function app's managed identity and register its **application (client) ID** as a Dataverse application user. Assign the Contact read role. Set `DATAVERSE_MANAGED_IDENTITY=system` for the system-assigned identity, or its application GUID for a user-assigned identity. Alternatively, configure `DATAVERSE_TENANT_ID`, `DATAVERSE_CLIENT_ID` and `DATAVERSE_CLIENT_SECRET` for an Entra application user. Leave `DATAVERSE_AUTHORITY_ORIGIN` unset when using Entra. [Managed identity in Azure Functions](https://learn.microsoft.com/en-us/azure/app-service/overview-managed-identity) · [Dataverse application users](https://learn.microsoft.com/en-us/power-platform/admin/manage-application-users)
4. Add a demo page to the target website using the [localized page assets](portal/web-pages/home/content-pages/). Add the two example site settings for the client ID and trigger URL. For the deployed demo, set the URL to `https://<function-app>/api/contact-action` and verify the two contacts receive their respective decisions.

For private sites where the Function cannot read the public-key endpoint, set `PORTAL_PUBLIC_KEY_PEM` to the site's
verified RSA **public** key from an administrator-controlled source. Update the pinned key when rotating the site's
signing certificate. With no pin, the Function retrieves the key from the configured portal's public-key endpoint.

Verify the application user's effective Contact **Read** depth after assigning the role. In the hosted demo, Dataverse
also required user-level **Read** on System Job (`prvReadAsyncOperation`) for the Contact retrieval pipeline. Add that
privilege if Dataverse reports it missing for your application user.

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

The Function logs the decision, status and request reference. Dependency failures also identify the failed service and upstream status when available. The log excludes the bearer, application secret, nonce and contact identity.

### Verify

```sh
npm --prefix examples/implicit-grant/functions test
node --test --import ./test/browser-bootstrap.mjs --test-timeout=120000 examples/implicit-grant/flow-browser.test.mjs
```

The browser test starts Core Tools and Mirage, signs in as both demo contacts, verifies the portal and Function responses, and checks which application identity read Dataverse. It writes screenshots and a sanitized result under the example's ignored `.paqvilo/evidence` directory. The Function tests cover rejection and dependency failures independently of the interactive demo.

The portal endpoint follows the [Microsoft Token Endpoint sample](https://github.com/microsoft/PowerApps-Samples/blob/master/portals/TokenEndpoint.js). The Function follows the issuer, audience and public-key verification contract from the [Microsoft external Web API sample](https://github.com/microsoft/PowerApps-Samples/tree/master/portals/ExternalWebApiConsumingPortalOAuthTokenSample), and uses the Dataverse contact ID as the permission lookup key.
