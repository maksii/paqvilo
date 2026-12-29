// Entry of a PPTB tool page built by `paqvilo prism pptb`: the same portable view Prism's workbench mounts, hosted by
// PPTB's toolboxAPI with Refract as the tool's .NET worker. The page's JSON block names the original package.
import { pptbHost } from '../ui/adapters/pptb-host.mjs';
import { loadRefractKit } from '../ui/tools/kit.mjs';
import { mountOriginalTool } from '../ui/tools/original-tool.mjs';
import { h } from '../ui/tools/dom.mjs';
import { featuredTool } from '../ui/tools/catalogue.mjs';

const target = document.getElementById('tool');
const status = document.getElementById('status');
function say(text, retry = null) {
  target.inert = Boolean(text);
  status.hidden = !text;
  status.dataset.tone = retry ? 'bad' : 'info';
  status.replaceChildren(h('span', { text }));
  if (retry)
    status.append(
      h('button', { type: 'button', class: 'prism-button prism-button-secondary', onclick: retry, text: 'Try again' }),
    );
}

// Keep the previous session intact if consent is declined, but do not let the user act on a different organization
// than the one PPTB displays. A selection can change while a plugin or its consent dialog is opening.
function followSelection(host, config) {
  let controller;
  let revision = 0;
  let pending = Promise.resolve();
  function sync() {
    const request = ++revision;
    const suspended = host.connections.suspended();
    if (suspended) return say(suspended);
    const next = host.connections.active();
    say('Checking the selected connection…');
    pending = pending
      .then(async () => {
        if (request !== revision) return;
        if (!next) return say('Choose a connection in PPTB first.');
        if (!next.refractConnectionId)
          return say(
            `Configure exactly one Refract profile for ${next.url}, then select the connection again in PPTB.`,
          );
        if (!controller) {
          controller = await mountOriginalTool(target, host, { packageId: config.packageId, title: config.name });
        } else if (JSON.stringify(controller.connection) !== JSON.stringify(next)) {
          await controller.rebind(next);
        }
        if (request === revision) say('');
      })
      .catch((error) => {
        if (request === revision) say(error.message, sync);
      });
  }
  const unsubscribe = host.connections.onCheck(sync);
  sync();
  return () => {
    revision++;
    unsubscribe();
    controller?.destroy();
  };
}

async function start() {
  const config = JSON.parse(document.getElementById('prism-tool').textContent);
  say('Starting Refract…');
  const host = await pptbHost({
    kit: await loadRefractKit(new URL('../kit/', import.meta.url)),
    workerId: config.workerId,
    toolId: config.id,
  });
  let stop;
  const dispose = () => {
    stop?.();
    void host.dispose().catch(() => say('Refract could not stop. Close this tool in PPTB.'));
  };
  window.addEventListener('pagehide', dispose, { once: true });
  try {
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
    stop = followSelection(host, config);
  } finally {
    if (!stop) {
      window.removeEventListener('pagehide', dispose);
      dispose();
    }
  }
}

try {
  await start();
} catch (error) {
  say(error?.message ?? String(error));
}
