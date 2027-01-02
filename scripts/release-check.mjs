// Audit the distributable file list without creating an archive or contacting a registry.
import { isEntryPoint } from '../lense/entry-point.mjs';
import fs from 'node:fs';
import { packedPackage } from './npm-pack.mjs';
import { runtimeFiles } from './code-review.config.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { CHILD_HANG_GUARD_MS } from './smoke-process.mjs';
import { baseVersion } from './release-version.mjs';

// The C# sources compiled at run time: the plug-in host, the compatible .NET Framework assemblies, the outbound guard and
// the startup hooks of a local Functions worker and of ServiceClient programs.
const CLR_SOURCES =
  /^mirage\/lib\/(?:plugin-clr-host|outbound-guard-hook|functions-startup-hook|service-client-hook|clr-compat-[a-z0-9-]+)\.cs$/;

// The type declarations beside the public entry modules.
const API_DECLARATIONS = new Set([
  'mirage/api.d.mts',
  'mirage/acceptance-api.d.mts',
  'mirage/browser-types.d.mts',
  'mirage/testing.d.mts',
  'mirage/packs.d.mts',
  'mirage/fixtures.d.mts',
  'lense/api.d.mts',
  'lense/dataverse/index.d.mts',
]);
const DOCUMENTATION_ASSETS = new Set([
  'docs/assets/overview.svg',
  'docs/assets/lense-icon.png',
  'docs/assets/mirage-icon.png',
  'docs/assets/lense-visual.png',
  'docs/assets/mirage-visual.png',
]);

const SAMPLE_COMPONENT_LICENSE =
  'examples/project/code-solution/Controls/exa_ExamplePages.ExampleLinearInput/bundle.js.LICENSE.txt';
const CODE_APP_EXAMPLE_FILES = new Set([
  'examples/project/code-app/app.js',
  'examples/project/code-app/index.html',
  'examples/project/code-app/mirage.mjs',
  'examples/project/code-app/power.config.json',
  'examples/project/code-app/server.mjs',
  'examples/project/code-app/solution/Other/Solution.xml',
  'examples/project/code-app/solution/Entities/x_item/Entity.xml',
]);
const MODEL_DRIVEN_FILES = new Set(
  [
    'app.mjs',
    'client-runtime.mjs',
    'pcf-runtime.mjs',
    'catalogue.mjs',
    'metadata-response.mjs',
    'metadata-worker-response.mjs',
    'metadata-worker.mjs',
    'offline.mjs',
    'control-descriptors.mjs',
    'controls.mjs',
    'controls.css',
    'choice-control.mjs',
    'date-control.mjs',
    'date-control.css',
    'duration-control.mjs',
    'duration-control.css',
    'lookup-control.mjs',
    'lookup-dialog.mjs',
    'data.mjs',
    'http.mjs',
    'icons.mjs',
    'index.html',
    'inventory.mjs',
    'power-pages.mjs',
    'providers.mjs',
    'provenance-registry.mjs',
    'provenance-transport.mjs',
    'site-component-tables.mjs',
    'solution.mjs',
    'view-prerequisites.mjs',
    'style.css',
  ].map((name) => `mirage/lib/model-driven/${name}`),
);
// Reusable campaign sources only. Native recordings, configuration snapshots,
// bridge credentials and local invocation manifests stay outside the package.
const COMPANY_QUALIFICATION_SOURCES = new Set(
  [
    'forms/delta.mjs',
    'portal-harness/batch-capture.mjs',
    'portal-harness/native-batch-prototype.mjs',
    'portal-harness/native-browser.mjs',
    'portal-harness/native-capture.mjs',
    'portal-harness/native-prototype.mjs',
    'portal-harness/native-profile.mjs',
    'portal-harness/native-paging.mjs',
    'portal-harness/native-archive.mjs',
    'portal-harness/native-profile-comparison.mjs',
    'test/native-profile-comparison.test.mjs',
    'portal-harness/native-history.mjs',
    'test/native-history.test.mjs',
    'portal-harness/native-campaign.mjs',
    'test/native-campaign.test.mjs',
    'portal-harness/native-mask-window.mjs',
    'test/native-mask-window.test.mjs',
    'portal-harness/native-auth-cohort.mjs',
    'test/native-auth-cohort.test.mjs',
    'portal-harness/native-visibility-lease.mjs',
    'test/native-visibility-lease.test.mjs',
    'portal-harness/private-journal.mjs',
    'test/private-journal.test.mjs',
    'portal-harness/mirage-webapi-replay.mjs',
    'test/mirage-webapi-replay.test.mjs',
    'portal-harness/mirage-liquid-replay.mjs',
    'test/mirage-liquid-replay.test.mjs',
    'portal-harness/mirage-campaign-replay.mjs',
    'test/mirage-campaign-replay.test.mjs',
    'portal-harness/mirage-replay-shards.mjs',
    'test/mirage-replay-shards.test.mjs',
    'portal-harness/mirage-role-replay.mjs',
    'test/mirage-role-replay.test.mjs',
    'portal-harness/metadata-envelope.mjs',
    'test/metadata-envelope.test.mjs',
    'portal-harness/native-registry.mjs',
    'portal-harness/native-role-lease.mjs',
    'portal-security/qualification-domain.mjs',
    'portal-security/qualification-plan.mjs',
    'portal-security/permission-order.mjs',
    'portal-security/permission-order-plan.mjs',
    'portal-security/permission-order-disambiguator.mjs',
    'portal-security/qualification-lease.mjs',
    'portal-security/qualification-priority.mjs',
    'portal-security/qualification-campaign.mjs',
    'test/qualification-campaign.test.mjs',
    'portal-security/qualification-native-adapters.mjs',
    'test/qualification-native-adapters.test.mjs',
    'portal-security/qualification-actor-lease.mjs',
    'test/qualification-actor-lease.test.mjs',
    'portal-security/qualification-endpoints.mjs',
    'test/qualification-endpoints.test.mjs',
    'portal-security/odata-admission-cohorts.mjs',
    'test/odata-admission-cohorts.test.mjs',
    'portal-security/qualification-fixtures.mjs',
    'portal-security/count-limit-fixtures.mjs',
    'test/count-limit-fixtures.test.mjs',
    'portal-security/odata-permission-model.mjs',
    'portal-security/odata-permission-diagnostic.mjs',
    'portal-harness/odata-probes.mjs',
    'portal-harness/query-drop-probes.mjs',
    'test/query-drop-probes.test.mjs',
    'portal-harness/query-budget-probes.mjs',
    'test/query-budget-probes.test.mjs',
    'portal-harness/query-drop-flags.mjs',
    'test/query-drop-flags.test.mjs',
    'plugins/mirage-runtime.mjs',
    'plugins/test/mirage-runtime.test.mjs',
    'plugins/test/collector-worker-lifecycle.test.mjs',
    'plugins/currency-observer-plan.mjs',
    'plugins/test/currency-observer-plan.test.mjs',
    'plugins/sdk-projection-probes.mjs',
    'plugins/test/sdk-projection-probes.test.mjs',
    'plugins/test/sdk-probe-build.test.mjs',
    'plugins/SdkProjectionDriver.cs',
    'plugins/SdkProbes/SdkProbes.csproj',
    'plugins/SdkProbes/packages.lock.json',
    'test/native-capture.test.mjs',
    'test/qualification-domain.test.mjs',
    'test/replay-role-combinations.test.mjs',
    'test/native-batch.test.mjs',
    'test/native-archive.test.mjs',
    'test/native-paging.test.mjs',
    'test/native-profile.test.mjs',
    'test/native-role-lease.test.mjs',
    'test/permission-order.test.mjs',
    'test/permission-order-disambiguator.test.mjs',
    'test/qualification-lease.test.mjs',
    'test/currency-reference.test.mjs',
    'test/odata-permission-model.test.mjs',
    'test/odata-probes.test.mjs',
    'test/temporary-cleanup.test.mjs',
  ].map((name) => `examples/company-operations/${name}`),
);

export const PROJECT_TEMPLATE_FILES = [
  'gitignore.template',
  'gitattributes.template',
  'editorconfig.template',
  'README.md',
  'AGENTS.md',
  'pack.mjs.template',
  'pack.test.mjs.template',
  'pack-README.md',
  'support-mirage.mjs.template',
  'no-pack.test.mjs.template',
  'test-browser.mjs.template',
  'smoke.test.mjs.template',
  'bootstrap.mjs.template',
  'support-site.mjs.template',
  'browser-reporter.mjs.template',
  'acceptance.md.template',
  'configuration.md',
  'configuration.example.yml',
  'data-lifecycle.md',
  'workflows.md',
].map((name) => `templates/project/${name}`);

export const REQUIRED_RELEASE_FILES = [
  'schemas/catalogue.schema.json',
  'schemas/corrections.schema.json',
  'schemas/project.schema.json',
  'lense/model-driven.mjs',
  'lense/commands/model-driven.mjs',
  'lense/model-driven-panel.mjs',
  'lense/model-driven-native-comparison.mjs',
  'lense/model-driven-targets.mjs',
  'lense/owned-page-binding.mjs',
  'lense/model-driven-inspection.mjs',
  'lense/model-driven-inspector.mjs',
  'lense/model-driven-inspector-ui.mjs',
  'lense/model-driven-actions.mjs',
  'lense/model-driven-action-runner.mjs',
  'lense/model-driven-actions-ui.mjs',
  'lense/model-driven-identity.mjs',
  'lense/model-driven-commands.mjs',
  'docs/model-driven-actions.md',
  ...MODEL_DRIVEN_FILES,
  'mirage/docs/model-driven-apps.md',
  'lense/standalone-mirage.mjs',
  'lense/stop-command.mjs',
  'lense/command-payload.mjs',
  'mirage/lib/standalone-runtime.mjs',
  'mirage/lib/dataverse-organization.mjs',
  'mirage/lib/runtime-config.mjs',
  'mirage/lib/simulation-settings.mjs',
  'mirage/lib/simulation-persistence.mjs',
  'mirage/lib/transactional-files.mjs',
  'mirage/lib/file-stamps.mjs',
  'mirage/lib/file-stamps-worker.mjs',
  'mirage/lib/pack-data-files.mjs',
  'mirage/docs/standalone-organization.md',
  'mirage/docs/simulation-levels.md',
  'lense/commands/setup.mjs',
  'lense/setup/store.mjs',
  'lense/setup/server.mjs',
  'lense/setup/app.mjs',
  'lense/setup/index.html',
  'lense/setup/favicon.svg',
  'lense/setup/style.css',
  'lense/setup/quick.mjs',
  'lense/setup/preview.mjs',
  'lense/setup/preview-runner.mjs',
  'lense/setup/preview-command.mjs',
  'lense/setup/config-edit.mjs',
  'docs/setup.md',
  'lense/commands/init.mjs',
  'lense/project-scaffold.mjs',
  'lense/project-check.mjs',
  'lense/project-readiness.mjs',
  'lense/project-workflows.mjs',
  'lense/project-editor.mjs',
  'lense/scaffold.mjs',
  'lense/dev-messages.mjs',
  'lense/editor-tasks.mjs',
  'lense/jsonc.mjs',
  'lense/dev-reports.mjs',
  'lense/dev-source-watch.mjs',
  'docs/project-scaffold.md',
  ...PROJECT_TEMPLATE_FILES,
  'lense/dataverse/index.mjs',
  'lense/dataverse/cli.mjs',
  'lense/dataverse/connection.mjs',
  'lense/dataverse/client.mjs',
  'lense/dataverse/manifest.mjs',
  'lense/dataverse/provision.mjs',
  'lense/dataverse/data.mjs',
  'docs/dataverse-provisioning.md',
  'docs/design/company-operations-demo.md',
  'docs/design/power-pages-permission-test-harness.md',
  'docs/design/dataverse-plugin-observation.md',
  'docs/design/dataverse-api.md',
  'examples/company-operations/README.md',
  'examples/company-operations/package.json',
  'examples/company-operations/prepare-schema.mjs',
  'examples/company-operations/dataverse/manifest.json',
  'examples/company-operations/prepare-data.mjs',
  'examples/company-operations/data/catalogue.json',
  'examples/company-operations/prepare-stress-data.mjs',
  'examples/company-operations/data/stress-catalogue.json',
  'examples/company-operations/forms/catalogue.mjs',
  'examples/company-operations/forms/deploy.mjs',
  'examples/company-operations/forms/import-quickfind.mjs',
  'examples/company-operations/forms/update-quickfind.ps1',
  'examples/company-operations/portal-security/blueprint.mjs',
  'examples/company-operations/portal-security/deploy.mjs',
  'examples/company-operations/portal-security/reference-projections.mjs',
  'examples/company-operations/portal-security/package.mjs',
  'examples/company-operations/test/temporary-cleanup.test.mjs',
  'examples/company-operations/portal-harness/compile.mjs',
  'examples/company-operations/portal-harness/runtime.mjs',
  'examples/company-operations/portal-harness/deploy.mjs',
  'examples/company-operations/portal-harness/shell-source.mjs',
  'examples/company-operations/plugins/registration.mjs',
  'examples/company-operations/plugins/deploy.mjs',
  'examples/company-operations/plugins/Shared/Lab.cs',
  'examples/company-operations/plugins/Shared/Recording.cs',
  'examples/company-operations/plugins/QueryObservation/IncomingQueryObserver.cs',
  'examples/company-operations/plugins/PipelineTests/Pipeline.cs',
  'examples/company-operations/plugins/PipelineTests/Guards.cs',
  'package.json',
  'README.md',
  'CONTRIBUTING.md',
  'AGENTS.md',
  '.env.example',
  'paqvilo.config.yml',
  'paqvilo-lock.json',
  'bin/paqvilo.mjs',
  'lense/cli.mjs',
  'lense/cli-help.mjs',
  'lense/commands/demo.mjs',
  'scripts/ensure-dependencies.mjs',
  'LICENSE',
  'NOTICE',
  'licenses/bootstrap.txt',
  'licenses/jquery.txt',
  'licenses/dompurify.txt',
  'licenses/underscore.txt',
  'licenses/sql4cds.txt',
  'licenses/xrm-portals-community-edition.txt',
  'licenses/cc-by-4.0.txt',
  'mirage/cli.mjs',
  'mirage/server.mjs',
  'mirage/lib/importer.mjs',
  'mirage/functions-host.mjs',
  'mirage/lib/functions-host.mjs',
  'mirage/lib/functions-service-bus.mjs',
  'mirage/lib/functions-startup-hook.cs',
  'mirage/lib/project-config.mjs',
  'mirage/admin/index.html',
  'lense/source-inspection.mjs',
  'lense/definition-query.mjs',
  'lense/inspection-evidence.mjs',
  'lense/inspection-evidence-ui.mjs',
  'lense/inspection-source-open.mjs',
  'lense/inspection-provenance-transport.mjs',
  'lense/response-proof-queue.mjs',
  'lense/dom-provenance.mjs',
  'lense/dom-provenance-transport.mjs',
  'lense/portal-element-provider.mjs',
  'lense/portal-node-observation.mjs',
  'lense/portal-provenance-transport.mjs',
  'lense/model-driven-metadata.mjs',
  'lense/model-driven-observation.mjs',
  'lense/script-source-evidence.mjs',
  'mirage/lib/portal-source-index.mjs',
  'mirage/lib/render-provenance.mjs',
  'mirage/lib/code-components.mjs',
  'mirage/lib/code-components-client.js',
  'mirage/lib/exported-operations.mjs',
  'mirage/lib/exported-operation-worker.mjs',
  'mirage/lib/operation-catalogue.mjs',
  'mirage/lib/exported-plugins.mjs',
  'mirage/lib/liquid-source.mjs',
  'mirage/lib/plugin-clr.mjs',
  'mirage/lib/clr-cache-owner.mjs',
  'mirage/lib/plugin-clr-pool-worker.mjs',
  'mirage/lib/plugin-clr-worker.mjs',
  'mirage/lib/plugin-clr-worker-monitor.mjs',
  'mirage/lib/sync-io-bridge.mjs',
  'mirage/lib/sync-io-worker.mjs',
  'mirage/lib/sync-io-worker-entry.mjs',
  'mirage/lib/work-counter.mjs',
  'mirage/lib/plugin-clr-host.cs',
  'mirage/lib/outbound-guard-hook.cs',
  'mirage/lib/service-client-hook.cs',
  'mirage/lib/outbound-guard-node.cjs',
  'mirage/lib/clr-compat.mjs',
  'mirage/lib/clr-compat-system-web-extensions.cs',
  'mirage/lib/clr-compat-system-web.cs',
  'mirage/lib/clr-compat-system-security-cryptography-protecteddata.cs',
  'mirage/lib/clr-compat-system-security.cs',
  'mirage/lib/clr-sandbox-cultures.json',
  'mirage/lib/plugin-async.mjs',
  'mirage/lib/plugin-query.mjs',
  'mirage/lib/plugin-sdk-query.mjs',
  'mirage/lib/plugin-response.mjs',
  'mirage/lib/flow-runtime.mjs',
  'mirage/lib/flow-triggers.mjs',
  'mirage/lib/committed-work.mjs',
  'mirage/trace.mjs',
  'mirage/runtime-command.mjs',
  'mirage/operations.mjs',
  'mirage/plugins.mjs',
  'mirage/plugins-command.mjs',
  'mirage/dotnet-builds.mjs',
  'mirage/dotnet-builds-command.mjs',
  'mirage/docs/companion-builds.md',
  'mirage/capture-web-files.mjs',
  'mirage/compare-profiles.mjs',
  'mirage/app-inventory.mjs',
  'mirage/reset.mjs',
  'mirage/capture-configuration.mjs',
  'mirage/compare-hosted.mjs',
  'mirage/capture-data.mjs',
  'mirage/compare-data.mjs',
  'mirage/corrections.mjs',
  'mirage/local-resources.mjs',
  'mirage/local-resources-command.mjs',
  'mirage/lib/plugin-assembly-build.mjs',
  'mirage/lib/dotnet-build.mjs',
  'mirage/lib/dotnet-build-api.mjs',
  'mirage/lib/dotnet-build-process.mjs',
  'mirage/lib/dotnet-build-text.mjs',
  'mirage/lib/dotnet-project-build.mjs',
  'mirage/lib/captured-web-files.mjs',
  'mirage/lib/local-resource-download.mjs',
  'mirage/operations-command.mjs',
  'mirage/operations-options.mjs',
  'mirage/scene.mjs',
  'mirage/scene-command.mjs',
  'mirage/scene-options.mjs',
  'mirage/time.mjs',
  'mirage/time-command.mjs',
  'mirage/time-options.mjs',
  'mirage/time-tenant.mjs',
  'mirage/lib/site-runtime.mjs',
  'lense/findings.mjs',
  'lense/printable.mjs',
  'lense/running-report.mjs',
  'mirage/lib/running-summary.mjs',
  'mirage/lib/configuration-watch.mjs',
  'mirage/lib/trace-store.mjs',
  'mirage/lib/trace-settings.mjs',
  'mirage/lib/trace-hosts.mjs',
  'mirage/lib/sim-trace-routes.mjs',
  'mirage/lib/local-organization-service.mjs',
  'mirage/lib/bootstrap-plugins-compat.js',
  'mirage/lib/datetimepicker-compat.js',
  'mirage/lib/jqueryui-dialog-compat.js',
  'mirage/lib/date-format-compat.js',
  'mirage/lib/postpreform-parts-compat.js',
  'mirage/lib/footer-spacing-compat.js',
  'mirage/lib/faceted-search-compat.js',
  'mirage/lib/footer-overlap-check.js',
  'mirage/lib/bootstrap-fonts/glyphicons-halflings-regular.woff2',
  'mirage/admin/app.mjs',
  'mirage/admin/style.css',
  'mirage/admin/persona-manager.mjs',
  'mirage/admin/persona-picker.mjs',
  'mirage/admin/persona-picker.css',
  'mirage/admin/ui-kit.mjs',
  'mirage/admin/ui-kit.css',
  'mirage/admin/shell.css',
  'mirage/admin/shell-menu.js',
  'mirage/admin/help-content.mjs',
  'mirage/admin/view-common.mjs',
  'mirage/admin/observed-text.mjs',
  'mirage/admin/view-services.mjs',
  'mirage/admin/view-flows.mjs',
  'mirage/admin/view-capabilities.mjs',
  'mirage/admin/view-packs.mjs',
  'mirage/admin/view-time.mjs',
  'mirage/admin/view-scenes.mjs',
  'mirage/lib/scene-actor.mjs',
  'mirage/lib/scene-id.mjs',
  'mirage/lib/scenes.mjs',
  'mirage/lib/sim-scene-routes.mjs',
  'mirage/admin/view-activity.mjs',
  'mirage/admin/activity.css',
  'mirage/admin/dashboard-map.mjs',
  'mirage/admin/dashboard-icons.mjs',
  'mirage/admin/dashboard.css',
  'mirage/lib/persona-catalog.mjs',
  'mirage/lib/persona-search.mjs',
  'mirage/lib/persona-picker-view.mjs',
  'mirage/lib/persona-contexts.mjs',
  'mirage/lib/persona-context-settings.mjs',
  'mirage/testing/personas.mjs',
  'mirage/docs/persona-catalog.md',
  'mirage/package.json',
  'mirage/package-lock.json',
  'mirage/README.md',
  'mirage/docs/runtime-evidence.md',
  'mirage/docs/bootstrap-and-sources.md',
  'mirage/docs/dataverse-parity.md',
  'mirage/docs/sim-administration.md',
  'mirage/docs/toolkit-integration.md',
  'mirage/docs/data-packs.md',
  'mirage/docs/parity-evidence.md',
  'mirage/docs/README.md',
  'mirage/docs/forms-lists-parity.md',
  'mirage/docs/code-components.md',
  'mirage/docs/operations.md',
  'mirage/docs/dataverse-plugins.md',
  'mirage/docs/tracing.md',
  'mirage/docs/time.md',
  'mirage/docs/scenes.md',
  'lense/panel-scenes.mjs',
  'mirage/testing/session.mjs',
  'docs/project-extensions.md',
  'docs/architecture.md',
  'docs/index.md',
  'docs/getting-started.md',
  'docs/demo.md',
  'docs/coverage.md',
  'docs/faq.md',
  ...DOCUMENTATION_ASSETS,
  'examples/project/pack/pack.mjs',
  ...API_DECLARATIONS,
  'mirage/lib/code-apps-sdk.js',
  'mirage/lib/code-apps-sdk.d.ts',
  'mirage/lib/code-apps-client.js',
  'mirage/lib/code-apps-client.d.ts',
  'mirage/lib/code-apps-vite.mjs',
  'mirage/lib/code-apps-vite.d.ts',
  'mirage/lib/code-apps-workbench.mjs',
  'mirage/lib/code-apps-workbench.js',
  'mirage/lib/code-apps-workbench.css',
  'lense/code-app-dev-servers.mjs',
  'lense/code-app-dev-wrapper.mjs',
  'lense/child-groups-watchdog.mjs',
  ...CODE_APP_EXAMPLE_FILES,
  'examples/project/AGENTS.md',
  'examples/project/test/portal.test.mjs',
  'examples/project/gitignore.template',
  'examples/project/gitattributes.template',
  'examples/project/editor-workspace.mjs',
  'mirage/api.mjs',
  'mirage/acceptance-api.mjs',
  'mirage/testing.mjs',
  'lense/api.mjs',
  'docs/public-api.md',
  'docs/release-notes.md',
  'docs/branch-packages.md',
  'examples/project/paqvilo.config.yml',
  'examples/project/portal/sitesetting.yml',
  'examples/project/portal/webrole.yml',
  'examples/project/paqvilo-demo.code-workspace',
  'examples/project/.vscode/tasks.json',
  'examples/project/.vscode/launch.json',
  'examples/project/portal/web-files/demo.css',
  'examples/project/portal/web-files/demo-workspace.js',
  'examples/project/portal/web-files/demo.css.webfile.yml',
  'examples/project/portal/web-files/demo-workspace.js.webfile.yml',
  'examples/project/pack/fixtures.json',
  'examples/project/solution/Entities/Account/Entity.xml',
  'examples/project/metadata/Other/Relationships.xml',
  'examples/implicit-grant/README.md',
  'examples/implicit-grant/run-local.mjs',
  'examples/implicit-grant/pack.mjs',
  'examples/implicit-grant/paqvilo.config.yml',
  'examples/implicit-grant/functions/host.json',
  'examples/implicit-grant/functions/package-lock.json',
  'examples/implicit-grant/functions/local.settings.example.json',
  'examples/implicit-grant/functions/src/index.mjs',
  'examples/implicit-grant/portal/web-pages/home/content-pages/Home.en-US.webpage.copy.html',
  'examples/implicit-grant/solution/Entities/Contact/Entity.xml',
];
export function validateReleaseFiles(files, root) {
  const templates = new Set(PROJECT_TEMPLATE_FILES);
  const provisioningSources = [
    /^examples\/company-operations\/(?:README\.md|package(?:-lock)?\.json|prepare-(?:schema|data|stress-data)\.mjs|dataverse\/manifest\.json|data\/(?:catalogue|stress-catalogue)\.json|data\/reconcile-seed-headers\.mjs)$/,
    /^examples\/company-operations\/test\/(?:schema|data|stress|forms|portal-security|plugins)\.test\.mjs$/,
    /^examples\/company-operations\/forms\/(?:catalogue|deploy|import-quickfind)\.mjs$/,
    /^examples\/company-operations\/forms\/update-quickfind\.ps1$/,
    /^examples\/company-operations\/portal-security\/(?:README\.md|blueprint\.json|(?:blueprint|deploy|model-audit|role-variant|deep-variant)\.mjs)$/,
    /^examples\/company-operations\/portal-security\/(?:reference-projections|package|bind-tester|tester-overlay)\.mjs$/,
    /^examples\/company-operations\/portal-harness\/(?:README\.md|(?:browser|parity)\.test\.mjs)$/,
    /^examples\/company-operations\/portal-harness\/(?:compile|core|deploy|shell-source|runtime|test|browser-test|live-test|readiness|parity|compare-parity|replay|replay-parity)\.mjs$/,
    /^examples\/company-operations\/plugins\/(?:README\.md|LabPublicSigning\.snk|(?:registrations|secure-provisioning)\.json)$/,
    /^examples\/company-operations\/plugins\/test\/(?:collector|registration|deploy-plan|plugin-build)\.test\.mjs$/,
    /^examples\/company-operations\/(?:cli|paths)\.mjs$/,
    /^examples\/company-operations\/test\/(?:cli|format-json|forms-membership|generated-files)\.test\.mjs$/,
    /^examples\/company-operations\/plugins\/(?:deploy|registration|inspect-metadata|inspect-trace|verify-live|upload-assemblies|prepare-registration|provision-owner-team|inspect-operation-errors|update-guard-config|audit-evidence|audit-installation)\.mjs$/,
    /^examples\/company-operations\/plugins\/(?:PipelineTests|QueryObservation|Tests)\/(?:[A-Za-z]+\.(?:cs|csproj)|packages\.lock\.json)$/,
    /^examples\/company-operations\/plugins\/Shared\/(?:Lab|Recording)\.cs$/,
    /^examples\/company-operations\/plugins\/collector\/(?:[a-z-]+\.mjs|(?:deployment|flow-secret-contract)\.json)$/,
  ];
  const designDocuments = new Set([
    'docs/design/company-operations-demo.md',
    'docs/design/power-pages-permission-test-harness.md',
    'docs/design/dataverse-plugin-observation.md',
    'docs/design/dataverse-api.md',
    'docs/design/tracing.md',
  ]);
  const demoSources =
    /^examples\/project\/(?:portal|solution|code-solution|metadata|components|deployment)\/[a-zA-Z0-9/_.{}, +()-]+\.(?:yml|html|css|js|mjs|ts|xml|json|resx|md|sl|pcfproj|cdsproj)$/;
  const demoArtifacts = new Set([
    'examples/project/deployment/PaqviloDemoSample.zip',
    'examples/project/deployment/PaqviloDemoCodeComponents.zip',
    'examples/project/deployment/demo-data.zip',
  ]);
  const demoEditorFiles = new Set([
    'examples/project/AGENTS.md',
    'examples/project/paqvilo-demo.code-workspace',
    'examples/project/.vscode/tasks.json',
    'examples/project/.vscode/launch.json',
    'examples/project/gitattributes.template',
    'examples/project/.gitattributes',
    'examples/project/editor-workspace.mjs',
  ]);
  const demoPluginSources =
    /^examples\/project\/components\/DataversePlugins\/[A-Za-z0-9._-]+\.(?:cs|csproj|json|md|snk)$/;
  const demoPluginAssembly =
    /^examples\/project\/solution\/PluginAssemblies\/[A-Za-z0-9_.{} /-]*PaqviloDemoPlugins\.dll$/;
  const allowed = [
    /^(?:package\.json|paqvilo-lock\.json|README\.md|CONTRIBUTING\.md|AGENTS\.md|LICENSE|NOTICE|\.env\.example|paqvilo\.config\.yml|bin\/paqvilo\.mjs|scripts\/ensure-dependencies\.mjs)$/,
    /^licenses\/[a-z0-9-]+(?:\.\d+)?\.txt$/,
    /^lense\/[a-z0-9/-]+\.mjs$/,
    /^lense\/setup\/[a-z0-9-]+\.(?:html|css)$/,
    /^lense\/setup\/favicon\.svg$/,
    /^schemas\/(?:catalogue|corrections|project)\.schema\.json$/,
    /^docs\/[a-z0-9-]+\.md$/,
    /^docs\/baseline\/[a-z0-9-]+\.md$/,
    /^examples\/project\/(?:README\.md|package\.json|paqvilo\.config\.yml|gitignore\.template|cli\.mjs)$/,
    /^examples\/project\/(?:pack|test)\/[a-z0-9.-]+\.mjs$/,
    /^examples\/project\/portal\/[a-zA-Z0-9./_-]+\.(?:yml|html|css|js)$/,
    /^examples\/project\/baseline\/[a-z0-9-]+\.(?:mjs|json)$/,
    /^examples\/project\/baseline\/dataverse\/[a-zA-Z0-9/_.-]+\.(?:json|xml)$/,
    /^examples\/project\/baseline\/data\/catalogue\.json$/,
    /^examples\/project\/baseline\/site\/[a-zA-Z0-9./_ ,-]+\.(?:yml|html|css|js|png)$/,
    /^examples\/project\/baseline\/solution\/[a-zA-Z0-9/_.{}, +()*-]+\.(?:xml|json|yaml|xaml|dll|snk|js|css|html|resx)$/,
    /^examples\/implicit-grant\/(?:README\.md|(?:pack|run-local)\.mjs|paqvilo\.config\.yml)$/,
    /^examples\/implicit-grant\/functions\/(?:\.(?:funcignore|gitignore|npmignore)|host\.json|local\.settings\.example\.json|package(?:-lock)?\.json|src\/(?:config|contact-action|index|services)\.mjs|test\/contact-action\.test\.mjs)$/,
    /^examples\/implicit-grant\/portal\/[A-Za-z0-9_./-]+\.(?:yml|html|css|js)$/,
    /^examples\/implicit-grant\/solution\/[A-Za-z0-9_./ -]+\.xml$/,
    /^mirage\/(?:[a-z0-9-]+\.mjs|package(?:-lock)?\.json|README\.md)$/,
    /^mirage\/lib\/[a-z0-9-]+\.(?:mjs|js|css|json)$/,
    /^mirage\/lib\/bootstrap-fonts\/glyphicons-halflings-regular\.(?:eot|svg|ttf|woff2?)$/,
    /^mirage\/lib\/bootstrap-fonts\/LICENSE-bootstrap\.txt$/,
    /^mirage\/admin\/[a-z0-9-]+\.(?:html|mjs|css|js)$/,
    /^mirage\/testing\/[a-z0-9-]+\.mjs$/,
    /^mirage\/docs\/(?:README|[a-z0-9-]+)\.md$/,
    /^mirage\/docs\/baseline\/[a-z0-9-]+\.md$/,
    /^mirage\/docs\/baseline\/catalog\/[a-z0-9-]+\.json$/,
  ];
  const paths = new Set(files.map((file) => file.path));
  // Personal settings files (<name>.local.yml) can lie beside any packed file, and package.json "files" packs them.
  for (const name of paths)
    if (/\.local\.[^/]+$/i.test(name)) throw new Error(`Personal settings file in the release: ${name}`);
  // Allow only named product illustrations, never arbitrary screenshots or evidence.
  // npm masks GUIDs as *** in pack's JSON output; the archive retains the real filenames.
  for (const name of paths)
    if (
      !allowed.some((pattern) => pattern.test(name)) &&
      !MODEL_DRIVEN_FILES.has(name) &&
      !templates.has(name) &&
      !provisioningSources.some((pattern) => pattern.test(name)) &&
      !COMPANY_QUALIFICATION_SOURCES.has(name) &&
      !designDocuments.has(name) &&
      !CLR_SOURCES.test(name) &&
      name !== 'lense/child-output.cjs' &&
      name !== 'mirage/lib/outbound-guard-node.cjs' &&
      !API_DECLARATIONS.has(name) &&
      name !== 'mirage/lib/code-apps-sdk.d.ts' &&
      name !== 'mirage/lib/code-apps-client.d.ts' &&
      name !== 'mirage/lib/code-apps-vite.d.ts' &&
      !demoSources.test(name.replaceAll('***', 'redacted-id')) &&
      !demoPluginSources.test(name) &&
      !demoPluginAssembly.test(name.replaceAll('***', 'redacted-id')) &&
      !demoArtifacts.has(name) &&
      !demoEditorFiles.has(name) &&
      !CODE_APP_EXAMPLE_FILES.has(name) &&
      name !== 'examples/project/pack/fixtures.json' &&
      name !== SAMPLE_COMPONENT_LICENSE &&
      !DOCUMENTATION_ASSETS.has(name)
    )
      throw new Error(`Unexpected release file: ${name}`);
  // A real pack report must cover the checkout's runtime as well as the explicitly required entry points and assets.
  const required = root ? REQUIRED_RELEASE_FILES.concat(runtimeFiles(root)) : REQUIRED_RELEASE_FILES;
  for (const name of required) if (!paths.has(name)) throw new Error(`Required release file is missing: ${name}`);
  // npm redacts GUIDs in JSON, so distinct archive entries can share a path here.
  return files.length;
}

function checkEditorTasks(root) {
  const tasks = JSON.parse(fs.readFileSync(path.join(root, '.vscode/tasks.json'), 'utf8'));
  const launch = JSON.parse(fs.readFileSync(path.join(root, '.vscode/launch.json'), 'utf8'));
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const labels = new Set(tasks.tasks.map((task) => task.label));
  if (labels.size !== tasks.tasks.length) throw new Error('Duplicate editor task labels');
  for (const task of tasks.tasks) validateEditorTask(task, labels, pkg, root);
  for (const config of launch.configurations) validateLaunchConfiguration(config, labels, root);
}

function validateEditorTask(task, labels, pkg, root) {
  for (const dependency of [task.dependsOn ?? []].flat())
    if (!labels.has(dependency)) throw new Error(`Missing editor task: ${dependency}`);
  // Generated tasks run `npm run <script>`; the tasks of this checkout use the task type npm.
  const generated = task.command === 'npm' && task.args?.[0] === 'run';
  const script = generated ? task.args[1] : task.script;
  if ((generated || task.type === 'npm') && !pkg.scripts[script])
    throw new Error(`Missing npm script in editor task: ${script}`);
  if (
    task.command === 'node' &&
    task.args[0] !== '${workspaceFolder}/node_modules/paqvilo/bin/paqvilo.mjs' &&
    !fs.existsSync(path.resolve(root, task.args[0].replace('${workspaceFolder}', root)))
  )
    throw new Error(`Missing editor task program: ${task.args[0]}`);
}

function validateLaunchConfiguration(config, labels, root) {
  if (config.preLaunchTask && !labels.has(config.preLaunchTask))
    throw new Error(`Missing debugger task: ${config.preLaunchTask}`);
  if (config.program && !fs.existsSync(config.program.replace('${workspaceFolder}', root)))
    throw new Error(`Missing debugger program: ${config.program}`);
}

// Shipped files and every directory that contains one, from the npm pack file list.
function shippedPaths(packedFiles) {
  const files = new Set(packedFiles.map((file) => file.replaceAll('\\', '/')));
  const directories = new Set(['.']);
  for (const file of files) {
    let directory = path.posix.dirname(file);
    while (!directories.has(directory)) {
      directories.add(directory);
      directory = path.posix.dirname(directory);
    }
  }
  return { files, directories };
}

// Markdown files under a directory, skipping hidden and generated directories.
function markdownUnder(root, directory, found) {
  if (!fs.existsSync(path.join(root, directory))) return found;
  for (const entry of fs.readdirSync(path.join(root, directory), { withFileTypes: true })) {
    if (entry.name.startsWith('.') || ['node_modules', 'bin', 'obj', 'out', 'coverage'].includes(entry.name)) continue;
    const name = path.posix.join(directory, entry.name);
    if (entry.isDirectory()) markdownUnder(root, name, found);
    else if (entry.isFile() && name.endsWith('.md')) found.push(name);
  }
  return found;
}

// The guides, the documentation trees and, when the pack list is known, the shipped Markdown files.
function documentationFiles(root, shipped) {
  const names = ['README.md', 'AGENTS.md', 'CONTRIBUTING.md', 'SECURITY.md', 'mirage/README.md'];
  for (const directory of ['docs', 'mirage/docs', 'examples']) markdownUnder(root, directory, names);
  // Template-relative links are checked after generation by installed-package smoke.
  if (shipped)
    for (const file of shipped.files) if (file.endsWith('.md') && !file.startsWith('templates/')) names.push(file);
  return names;
}

// Guides describe current behaviour. Evidence ledgers, benchmark results and
// test receipts belong in ignored storage or a private project.
function evidenceLedgerProblem(name, text) {
  const ledger =
    /-(?:feedback|receipts?|ledger|qualification|ux-(?:review|inventory))\.md$/.test(name) ||
    /\b[0-9a-f]{40}\b/.test(text) ||
    /\b(?:results?|verification|measurements?|receipts?|runs?)\b[^\n]{0,40}\bon 20\d\d-\d\d-\d\d\b/i.test(text);
  return ledger ? `Evidence ledger or receipt in documentation: ${name}` : undefined;
}

// Removes trailing slashes with a bounded scan.
function trimTrailingSlashes(value) {
  let end = value.length;
  while (end > 0 && value[end - 1] === '/') end -= 1;
  return value.slice(0, end);
}

// Yields the raw target of each inline Markdown link, `[text](target)`, found by an index-based scan.
function* markdownLinkTargets(text) {
  let searchFrom = 0;
  while (searchFrom < text.length) {
    const open = text.indexOf('[', searchFrom);
    if (open < 0) break;
    const close = text.indexOf(']', open + 1);
    if (close < 0) break;
    if (close === open + 1 || text[close + 1] !== '(') {
      searchFrom = close + 1;
      continue;
    }
    const end = text.indexOf(')', close + 2);
    if (end < 0) break;
    if (end === close + 2) {
      searchFrom = close + 1;
      continue;
    }
    searchFrom = end + 1;
    yield text.slice(close + 2, end);
  }
}

// Fenced examples supply neither headings nor links.
function* markdownProse(text) {
  let fence;
  for (const line of text.split(/\r?\n/)) {
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence) {
      if (marker?.startsWith(fence) && line.trim() === marker) fence = undefined;
      continue;
    }
    fence = marker;
    if (!fence) yield line;
  }
}

function markdownHeadings(lines) {
  // Track the last suffix used for each heading, including headings that already end in a number.
  const ids = new Map();
  for (const line of lines) {
    const heading = /^ {0,3}#{1,6}[ \t](.*)$/.exec(line)?.[1];
    if (!heading) continue;
    const base = heading
      .replaceAll(/\[([^[\]]*)\]\([^)]*\)/g, '$1')
      .trim()
      .replace(/[ \t]#+$/, '')
      .trim()
      .toLowerCase()
      .replaceAll(/[^\p{L}\p{N}\p{M}_ -]/gu, '')
      .replaceAll(' ', '-');
    let id = base;
    while (ids.has(id)) {
      const count = ids.get(base) + 1;
      ids.set(base, count);
      id = `${base}-${count}`;
    }
    ids.set(id, 0);
  }
  return ids;
}

// A local target must exist, and a shipped document may only link to shipped files.
function localDocument(root, name, target, shipped) {
  if (!target) return name;
  const localPath = decodeURIComponent(target);
  if (!fs.existsSync(path.resolve(root, path.dirname(name), localPath)))
    throw new Error(`Broken documentation link in ${name}: ${target}`);
  const repoPath = trimTrailingSlashes(path.posix.normalize(path.posix.join(path.posix.dirname(name), localPath)));
  if (shipped?.files.has(name) && !shipped.files.has(repoPath) && !shipped.directories.has(repoPath))
    throw new Error(`Documentation link in ${name} links to a file that is not shipped: ${target}`);
  return repoPath;
}

const repositoryRoot = 'https://github.com/maksii/paqvilo/blob/main/';

// Absolute GitHub links may refer to repository-only guides outside the package.
function repositoryDocument(root, name, target) {
  const repoPath = decodeURIComponent(target.slice(repositoryRoot.length).split('?')[0]);
  if (
    repoPath.endsWith('.md') &&
    (repoPath.split('/').includes('..') ||
      /[\\:]/.test(repoPath) ||
      !fs.statSync(path.join(root, repoPath), { throwIfNoEntry: false })?.isFile())
  )
    throw new Error(`Broken documentation link in ${name}: ${target}`);
  return repoPath;
}

function checkLink(root, name, rawTarget, shipped, headings) {
  const link = rawTarget.replace(/^<|>$/g, '');
  const hash = link.indexOf('#');
  const target = hash < 0 ? link : link.slice(0, hash);
  const fragment = hash < 0 ? '' : link.slice(hash + 1);
  let repoPath;
  if (target.startsWith(repositoryRoot)) {
    repoPath = repositoryDocument(root, name, target);
    // In the source view a line reference names no Markdown heading.
    if (/^L\d+(?:-L\d+)?$/.test(fragment) && new URL(target).searchParams.get('plain') === '1') return;
  } else if (/^[a-z][a-z0-9+.-]*:/i.test(target)) return;
  else repoPath = localDocument(root, name, target, shipped);
  if (fragment && repoPath.endsWith('.md') && !headings.get(repoPath)?.has(decodeURIComponent(fragment)))
    throw new Error(`Broken documentation fragment in ${name}: ${link}`);
}

// Pages uses absolute GitHub URLs. Compare their sections with this checkout without accessing the network.
function siteGuideLinks(root, links) {
  const site = path.join(root, 'site');
  if (!fs.existsSync(site)) return;
  for (const entry of fs.readdirSync(site, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.html')) continue;
    const html = fs.readFileSync(path.join(site, entry.name), 'utf8');
    const targets = [...html.matchAll(/\shref\s*=\s*(?:"([^"]+)"|'([^']+)')/gi)].map((match) => match[1] ?? match[2]);
    links.set(
      `site/${entry.name}`,
      targets.filter((target) => target.startsWith(repositoryRoot)),
    );
  }
}

export function checkDocumentation(root, packedFiles) {
  const shipped = packedFiles && shippedPaths(packedFiles);
  const headings = new Map();
  const links = new Map();
  for (const name of new Set(documentationFiles(root, shipped))) {
    const text = fs.readFileSync(path.join(root, name), 'utf8');
    const problem = evidenceLedgerProblem(name, text);
    if (problem) throw new Error(problem);
    const lines = [...markdownProse(text)];
    headings.set(name, markdownHeadings(lines));
    links.set(name, [...markdownLinkTargets(lines.join('\n'))]);
  }
  siteGuideLinks(root, links);
  for (const [name, targets] of links) {
    for (const target of targets) checkLink(root, name, target, shipped, headings);
  }
  for (const name of ['.env', 'paqvilo.config.local.yml']) {
    if (!fs.readFileSync(path.join(root, '.gitignore'), 'utf8').includes(name))
      throw new Error(`Personal state is not ignored: ${name}`);
  }
}

// npm provenance rejects a publish whose repository.url does not name the source repository.
export function checkPackageMetadata(pkg) {
  if (!/^git\+https:\/\/github\.com\/[\w.-]+\/[\w.-]+\.git$/.test(pkg.repository?.url ?? ''))
    throw new Error('package.json repository.url must be git+https://github.com/<owner>/<repo>.git for npm provenance');
}

function checkLockConsistency(root, pkg) {
  const packageLock = fs.readFileSync(path.join(root, 'package-lock.json'), 'utf8');
  const shrinkwrap = fs.readFileSync(path.join(root, 'paqvilo-lock.json'), 'utf8');
  if (packageLock !== shrinkwrap) throw new Error('paqvilo-lock.json must match package-lock.json');
  baseVersion(pkg.version);
  const lock = JSON.parse(packageLock);
  if (lock.version !== pkg.version || lock.packages?.['']?.version !== pkg.version)
    throw new Error('The package and lockfile versions must agree');
}

if (isEntryPoint(import.meta.url)) {
  const [arg] = process.argv.slice(2);
  if (arg === '--help' || arg === '-h') {
    console.log(`Usage: npm run release:check   (node scripts/release-check.mjs under npm)
Checks lockfile consistency, package metadata, editor tasks, the npm pack --dry-run file allowlist and the shipped
documentation links. Takes no options; --help prints this help.`);
    process.exit(0);
  }
  if (arg) {
    console.error(`Release check failed: unknown option ${arg}; it takes no options (see --help).`);
    process.exit(1);
  }
  try {
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    checkLockConsistency(root, pkg);
    checkPackageMetadata(pkg);
    checkEditorTasks(root);
    checkEditorTasks(path.join(root, 'examples/project'));
    const npmCli = process.env.npm_execpath;
    if (!npmCli || !fs.existsSync(npmCli))
      throw new Error('Run npm run release:check so the configured npm CLI is used');
    const packed = spawnSync(process.execPath, [npmCli, 'pack', '--dry-run', '--json', '--ignore-scripts'], {
      cwd: root,
      encoding: 'utf8',
      windowsHide: true,
      timeout: CHILD_HANG_GUARD_MS,
    });
    if (packed.status !== 0) throw new Error(packed.error?.message ?? packed.stderr.trim());
    const report = packedPackage(packed.stdout);
    checkDocumentation(
      root,
      report.files.map((file) => file.path),
    );
    const count = validateReleaseFiles(report.files, root);
    console.log(
      `Release check passed: ${count} allowlisted files, ${report.unpackedSize} bytes; documentation links and editor tasks valid.`,
    );
  } catch (error) {
    console.error(`Release check failed: ${error.message}`);
    process.exitCode = 1;
  }
}
