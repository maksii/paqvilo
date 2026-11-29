// Loads the Refract renderer kit from where the current host serves it: `/kit/` in Prism, `./kit/` beside a PPTB
// tool page. The kit ships with the Refract build so the renderer always matches its control contract.

/** Imports the kit modules relative to `base` and returns the members a tool view uses. */
export async function loadRefractKit(base) {
  const url = (file) => new URL(file, base).href;
  const [controls, dialogs] = await Promise.all([import(url('live-controls.js')), import(url('live-dialogs.js'))]);
  return {
    LiveControlView: controls.LiveControlView,
    OriginalDialogs: dialogs.OriginalDialogs,
    originalNavigationAction: dialogs.originalNavigationAction,
  };
}
