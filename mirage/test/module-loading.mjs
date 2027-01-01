// @test-kind tooling: track the local modules initialized by a fresh import in a test process.
import { registerHooks } from 'node:module';

export function trackModules(t, folder = 'lib') {
  const loaded = new Set();
  const hooks = registerHooks({
    load(url, context, next) {
      loaded.add(url);
      return next(url, context);
    },
  });
  t.after(() => hooks.deregister());
  const base = new URL('../' + folder + '/', import.meta.url);
  return (name) => loaded.has(new URL(name + '.mjs', base).href);
}
