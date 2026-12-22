// NODE_USE_ENV_PROXY=1 or --use-env-proxy sends every request of Node to HTTP_PROXY unless NO_PROXY names its host; Node
// makes no exception for loopback. The commands ask and stop local runtimes there, where no proxy can reach them.
const LOOPBACK = ['127.0.0.1', 'localhost', '[::1]', '::1'];

// Node also reads an underscore for each dash of the name, and it ignores a value.
const SWITCH = /^--(no[-_])?use[-_]env[-_]proxy(?:=|$)/;
// In NODE_OPTIONS, double quotes keep a space in an option, and a backslash inside them keeps the next character.
const optionsOf = (text = '') =>
  (text.match(/(?:[^ "]|"(?:\\.|[^"\\])*")+/gs) ?? []).map((option) => option.replace(/\\(.)|"/gs, '$1'));
/** As Node decides it: the last option counts, the command line after NODE_OPTIONS, and any option before the variable. */
const envProxyUsed = (env, execArgv) => {
  const last = [...optionsOf(env.NODE_OPTIONS), ...execArgv].map((option) => SWITCH.exec(option)).findLast(Boolean);
  return last ? !last[1] : env.NODE_USE_ENV_PROXY === '1';
};

/**
 * Adds the loopback hosts to NO_PROXY, for this process and those it starts, when Node uses the proxy of the environment.
 * Node reads the variables once, at its start, so `apply` makes it read them again.
 */
export async function keepLoopbackDirect({
  env = process.env,
  execArgv = process.execArgv,
  apply = async () => (await import('node:http')).default.setGlobalProxyFromEnv(),
} = {}) {
  const usedHere = envProxyUsed(env, execArgv);
  // The options of this command line do not reach the processes it starts; the environment does.
  if (!usedHere && !envProxyUsed(env, [])) return;
  // Node prefers the lower-case name.
  const listed = (env.no_proxy || env.NO_PROXY || '')
    .split(',')
    .map((host) => host.trim())
    .filter(Boolean);
  if (listed.includes('*') || LOOPBACK.every((host) => listed.includes(host))) return;
  const value = [...new Set([...listed, ...LOOPBACK])].join(',');
  env.NO_PROXY = value;
  if (env.no_proxy !== undefined) env.no_proxy = value;
  if (usedHere) await apply();
}
