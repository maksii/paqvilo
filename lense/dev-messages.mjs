// Shared by the development CLI and generated VS Code background tasks.
export const DEV_READY = 'edit a file under the sources and the browser follows.';
export const MODEL_DRIVEN_READY = 'Model-driven overlay installed;';
// Lines the commands print before the ready line. `init --check` tries an editor task's patterns on them.
export const openingLine = (target) => `opening ${target}`;
export const openingRuntimeLine = (url) => `Opening ${url}. Close the dedicated browser or press Ctrl+C to stop.`;
export const openingAppLine = (origin) => `Opening model-driven app at ${origin}.`;
/**
 * The one line for editors and scripts (docs/cli.md, "The ready line"): `paqvilo lense dev` and `paqvilo mirage dev`
 * print it once, on a line of its own, when they serve and the first page has loaded. Its words and order do not change;
 * the other start-up lines are prose and may.
 */
export const readyLine = (tool, url) => `PAQVILO READY ${tool} ${new URL(url).origin}`;
const READY_PATTERN = String.raw`^PAQVILO READY (lense|mirage) (https?://\S+)$`;
export const DEV_BACKGROUND = Object.freeze({
  activeOnStart: true,
  beginsPattern: String.raw`^browser\s+`,
  endsPattern: READY_PATTERN,
});

// These tasks report readiness only; CLI errors remain visible in the terminal. A standalone runtime prints the same line.
export const DEV_PROBLEM_MATCHER = Object.freeze({
  owner: 'paqvilo',
  pattern: { regexp: '^(?!)()()()$', file: 1, location: 2, message: 3 },
  background: DEV_BACKGROUND,
});
