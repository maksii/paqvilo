// Entry of a PPTB tool page built by `paqvilo prism pptb`: the same portable view Prism's workbench mounts, hosted by
// PPTB's toolboxAPI with Refract as the tool's .NET worker. The page's JSON block names the original package.
import { pptbHost } from '../ui/adapters/pptb-host.mjs';
import { loadRefractKit } from '../ui/tools/kit.mjs';
import { mountOriginalTool } from '../ui/tools/original-tool.mjs';
import { h } from '../ui/tools/dom.mjs';
import { featuredTool } from '../ui/tools/catalogue.mjs';

const target = document.getElementById('tool');
const say = (text) => target.replaceChildren(h('p', { class: 'prism-tool-status', role: 'status', text }));

async function start() {
  const config = JSON.parse(document.getElementById('prism-tool').textContent);
  say('Starting Refract…');
  const host = await pptbHost({
    kit: await loadRefractKit(new URL('../kit/', import.meta.url)),
    workerId: config.workerId,
    toolId: config.id,
  });
  // PPTB decides the theme; Prism's stylesheet reads data-ui-scheme and tool.css reads data-theme.
  const applyTheme = (theme) => {
    document.documentElement.dataset.theme = theme;
    document.documentElement.dataset.uiScheme = theme;
  };
  applyTheme(host.theme.current());
  host.theme.onChange(applyTheme);
  const installed = (await host.refract.call('refract/plugins/list')).find(
    (item) => item.packageId.toLowerCase() === config.packageId.toLowerCase(),
  );
  if (installed?.version !== config.version) {
    const tool = featuredTool(config.packageId);
    const accepted = await host.ui.confirm({
      title: `Install ${config.name} ${config.version}?`,
      body: tool?.requiresLicense
        ? 'Refract downloads the published package and checks its digest. Installing it accepts the publisher’s licence for this package.'
        : 'Refract downloads the published package from the XrmToolBox catalogue and checks its digest.',
      confirm: tool?.requiresLicense ? 'Accept licence and install' : 'Install',
    });
    if (!accepted) return say('The original tool is not installed.');
    await host.refract.call(installed ? 'refract/plugins/update' : 'refract/plugins/install', {
      packageId: config.packageId,
      version: config.version,
      acceptLicense: tool?.requiresLicense === true,
    });
  }
  const connection = host.connections.active();
  if (!connection) return say('Choose a connection in PPTB first.');
  if (!connection.refractConnectionId)
    return say(
      `Refract has no signed-in profile for ${connection.url} yet. PPTB does not share its sign-in with tools, so Refract signs in itself; add the connection to Refract and sign in, then reopen this tool.`,
    );
  const controller = await mountOriginalTool(target, host, { packageId: config.packageId, title: config.name });
  // PPTB's active connection follows the user's choice there; the tool follows it when Refract can sign in to it.
  host.connections.onChange(async (next) => {
    if (!next || next.id === controller.connection?.id) return;
    if (!next.refractConnectionId)
      return host.ui.notify({
        title: `Refract cannot use ${next.name} yet.`,
        body: 'Sign in to it in Refract first.',
        type: 'warning',
      });
    await controller.rebind(next).catch((error) => {
      if (error?.code !== 'declined')
        host.ui.notify({ title: 'Switching connection failed.', body: error.message, type: 'error' });
    });
  });
}

try {
  await start();
} catch (error) {
  say(error?.message ?? String(error));
}
