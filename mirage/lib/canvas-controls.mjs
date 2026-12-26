// Canvas control catalogue for the headless runtime (canvas-runtime.mjs): which source control types it hosts, under
// which kind, with the documented property names it reads, the input/output properties it maintains and the defaults it
// assumes for properties the source leaves out (pa.yaml serializes only properties that differ from their default).
// Every other control type is listed as unsupported (by name and type) and keeps only its declared formulas.

const LEARN = 'https://learn.microsoft.com/power-apps/maker/canvas-apps/controls/';

/**
 * kind → { title, doc, defaults }. `defaults` are values (not formulas) used when the source omits the property.
 * Every default below is a guess except Form DefaultMode (FormMode.Edit is the documented Form default) and Visible
 * (controls are visible unless Visible is false).
 */
export const CONTROL_CATALOGUE = Object.freeze({
  addmedia: { title: 'Add picture', doc: `${LEARN}control-add-picture`, defaults: {} },
  icon: { title: 'Icon', doc: `${LEARN}control-shapes-icons`, defaults: {} },
  rectangle: { title: 'Rectangle', doc: `${LEARN}control-shapes-icons`, defaults: {} },
  circle: { title: 'Circle', doc: `${LEARN}control-shapes-icons`, defaults: {} },
  htmlviewer: { title: 'HTML text', doc: `${LEARN}control-html-text`, defaults: { HtmlText: '' } },
  codecomponent: { title: 'Code component', doc: `${LEARN}../code-components/`, defaults: {} },
  screen: { title: 'Screen', doc: `${LEARN}control-screen`, defaults: {} },
  label: { title: 'Label', doc: `${LEARN}control-text-box`, defaults: { Text: '' } },
  textinput: { title: 'Text input', doc: `${LEARN}control-text-input`, defaults: { Default: '' } },
  button: { title: 'Button', doc: `${LEARN}control-button`, defaults: { Text: '' } },
  gallery: { title: 'Gallery', doc: `${LEARN}control-gallery`, defaults: {} },
  form: { title: 'Edit form', doc: `${LEARN}control-form-detail`, defaults: { DefaultMode: 'Edit' } },
  formviewer: { title: 'Display form', doc: `${LEARN}control-form-detail`, defaults: {} },
  card: { title: 'Card', doc: `${LEARN}control-card`, defaults: { Required: false } },
  dropdown: { title: 'Drop down', doc: `${LEARN}control-drop-down`, defaults: {} },
  combobox: { title: 'Combo box', doc: `${LEARN}control-combo-box`, defaults: {} },
  checkbox: { title: 'Check box', doc: `${LEARN}control-check-box`, defaults: { Default: false } },
  toggle: { title: 'Toggle', doc: `${LEARN}control-toggle`, defaults: { Default: false } },
  datepicker: { title: 'Date picker', doc: `${LEARN}control-date-picker`, defaults: {} },
  image: { title: 'Image', doc: `${LEARN}control-image`, defaults: { Image: '' } },
  container: {
    title: 'Container',
    doc: `${LEARN}control-container`,
    defaults: { PaddingLeft: 0, PaddingRight: 0, PaddingTop: 0, PaddingBottom: 0 },
  },
  slider: { title: 'Slider', doc: `${LEARN}control-slider`, defaults: { Default: 50, Min: 0, Max: 100 } },
  numberinput: {
    title: 'Number input',
    doc: `${LEARN}modern-controls/modern-control-number-input`,
    defaults: { Default: 0 },
  },
  radio: { title: 'Radio', doc: `${LEARN}control-radio`, defaults: {} },
  progress: { title: 'Progress bar', doc: `${LEARN}modern-controls/modern-control-progress-bar`, defaults: {} },
  spinner: { title: 'Spinner', doc: `${LEARN}modern-controls/modern-control-spinner`, defaults: {} },
  timer: {
    title: 'Timer',
    doc: `${LEARN}control-timer`,
    defaults: { Duration: 60000, Repeat: false, AutoStart: false, AutoPause: true, Start: false },
  },
  audio: { title: 'Audio', doc: `${LEARN}control-audio-video`, defaults: {} },
  video: { title: 'Video', doc: `${LEARN}control-audio-video`, defaults: {} },
});
/** Defaults every hosted control shares; DisplayMode.Edit for every control is a guess. */
export const COMMON_DEFAULTS = Object.freeze({
  Visible: true,
  DisplayMode: 'Edit',
  X: 0,
  Y: 0,
  Width: 100,
  Height: 40,
});

// pa.yaml `Control: [Classic/]Type@version` (the Classic/ prefix names the classic variant of a control that also has a modern one).
// Type ids beyond Label, Gallery and Button are guessed from the control names.
const PA_TYPES = {
  addmedia: 'addmedia',
  addmediabutton: 'addmedia',
  addpicture: 'addmedia',
  icon: 'icon',
  rectangle: 'rectangle',
  circle: 'circle',
  htmltext: 'htmlviewer',
  htmlviewer: 'htmlviewer',
  codecomponent: 'codecomponent',
  screen: 'screen',
  label: 'label',
  text: 'label',
  textinput: 'textinput',
  button: 'button',
  gallery: 'gallery',
  form: 'form',
  formviewer: 'formviewer',
  typeddatacard: 'card',
  datacard: 'card',
  dropdown: 'dropdown',
  combobox: 'combobox',
  checkbox: 'checkbox',
  toggle: 'toggle',
  datepicker: 'datepicker',
  image: 'image',
  groupcontainer: 'container',
  container: 'container',
  slider: 'slider',
  numberinput: 'numberinput',
  radio: 'radio',
  radiogroup: 'radio',
  progress: 'progress',
  progressbar: 'progress',
  spinner: 'spinner',
  timer: 'timer',
  audio: 'audio',
  video: 'video',
};
// .fx.yaml `Name As type[.variant]`; `text` is the text input there (a retired format with no published type list).
const FX_TYPES = {
  screen: 'screen',
  icon: 'icon',
  rectangle: 'rectangle',
  circle: 'circle',
  htmltext: 'htmlviewer',
  label: 'label',
  text: 'textinput',
  button: 'button',
  gallery: 'gallery',
  form: 'form',
  formviewer: 'formviewer',
  typeddatacard: 'card',
  datacard: 'card',
  dropdown: 'dropdown',
  combobox: 'combobox',
  checkbox: 'checkbox',
  toggleswitch: 'toggle',
  datepicker: 'datepicker',
  image: 'image',
  addmedia: 'addmedia',
  addpicture: 'addmedia',
  groupcontainer: 'container',
  slider: 'slider',
  numberinput: 'numberinput',
  radio: 'radio',
  timer: 'timer',
  audio: 'audio',
  video: 'video',
};

/** The hosted kind of a source control type, or null when the runtime does not host it. */
export function controlKind(control, format = 'pa.yaml') {
  if (!control) return null;
  const name = String(control);
  if (/[\r\n\u2028\u2029]/.test(name)) return null;
  const bare = name
    .split('@', 1)[0]
    .replace(/^classic\//i, '')
    .replace(/^modern/i, '');
  const base = (format === 'fx.yaml' ? bare.split('.')[0] : bare).toLowerCase();
  return (format === 'fx.yaml' ? FX_TYPES : PA_TYPES)[base] ?? null;
}

export const NESTED_GALLERY =
  'A gallery inside a gallery is not hosted: the local runtime keeps one level of rows (selection, input and actions).';
/** The names of the galleries that stand inside another gallery's template, given a screen's controls. */
export function nestedGalleries(controls, format = 'pa.yaml') {
  const byName = new Map(controls.map((control) => [control.name, control]));
  const isGallery = (control) => controlKind(control?.control ?? control?.type, format) === 'gallery';
  const inGallery = (control) => {
    for (let at = byName.get(control.parent); at; at = byName.get(at.parent)) if (isGallery(at)) return true;
    return false;
  };
  return controls.filter((control) => isGallery(control) && inGallery(control)).map((control) => control.name);
}

/**
 * Controls of every screen the runtime lists but does not host: `{ screen, name, control }` (a component instance names its
 * component), with `reason` for a hosted type in an unsupported place.
 */
export function unsupportedControls(source) {
  const format = source.app?.format ?? source.tree?.format ?? 'pa.yaml';
  const rows = [];
  for (const screen of source.tree?.screens ?? source.screens ?? []) {
    const nested = new Set(nestedGalleries(screen.controls ?? [], format));
    for (const control of screen.controls ?? [])
      if (nested.has(control.name))
        rows.push({
          screen: screen.name,
          name: control.name,
          control: String(control.control),
          reason: NESTED_GALLERY,
        });
      else if (
        (control.componentName && controlKind(control.control, format) !== 'codecomponent') ||
        !controlKind(control.control, format)
      )
        rows.push({
          screen: screen.name,
          name: control.name,
          control: control.componentName ? `component ${control.componentName}` : String(control.control ?? 'unknown'),
        });
  }
  return rows;
}
