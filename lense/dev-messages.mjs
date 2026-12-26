// Shared by the development CLI and generated VS Code background tasks.
export const DEV_READY = 'edit a file under the sources and the browser follows.';
export const DEV_BACKGROUND = Object.freeze({
  activeOnStart: true,
  beginsPattern: String.raw`^browser\s+`,
  endsPattern: String.raw`^edit a file under the sources and the browser follows\.`,
});

// A standalone runtime has no sources to overlay: it is ready when it opens its own workspace.
const STANDALONE_BACKGROUND = Object.freeze({ ...DEV_BACKGROUND, endsPattern: '^Opening https?://' });

// These tasks report readiness only; CLI errors remain visible in the terminal.
export const DEV_PROBLEM_MATCHER = Object.freeze({
  owner: 'paqvilo',
  pattern: { regexp: '^(?!)()()()$', file: 1, location: 2, message: 3 },
  background: DEV_BACKGROUND,
});
export const STANDALONE_PROBLEM_MATCHER = Object.freeze({ ...DEV_PROBLEM_MATCHER, background: STANDALONE_BACKGROUND });
