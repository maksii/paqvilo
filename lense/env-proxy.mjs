// NODE_USE_ENV_PROXY=1 or --use-env-proxy sends every request of Node to HTTP_PROXY unless NO_PROXY names its host; Node
// makes no exception for loopback. The commands ask and stop local runtimes there, where no proxy can reach them.
const LOOPBACK = ['127.0.0.1', 'localhost', '[::1]', '::1'];

const envProxyUsed = (env, execArgv) =>
  env.NODE_USE_ENV_PROXY === '1' || [...execArgv, ...(env.NODE_OPTIONS ?? '').split(/\s+/)].includes('--use-env-proxy');

/**
 * Adds the loopback hosts to NO_PROXY, for this process and those it starts, when Node uses the proxy of the environment.
 * Node reads the variables once, at its start, so `apply` makes it read them again.
 */
export async function keepLoopbackDirect({
  env = process.env,
  execArgv = process.execArgv,
  apply = async () => (await import('node:http')).default.setGlobalProxyFromEnv(),
} = {}) {
  if (!envProxyUsed(env, execArgv)) return;
  // Node prefers the lower-case name.
  const listed = (env.no_proxy || env.NO_PROXY || '')
    .split(',')
    .map((host) => host.trim())
    .filter(Boolean);
  if (listed.includes('*') || LOOPBACK.every((host) => listed.includes(host))) return;
  const value = [...new Set([...listed, ...LOOPBACK])].join(',');
  env.NO_PROXY = value;
  if (env.no_proxy !== undefined) env.no_proxy = value;
  await apply();
}
