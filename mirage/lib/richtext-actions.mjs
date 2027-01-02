import { assertKnownOptions } from './known-options.mjs';
import { requiredArgument } from './required-argument.mjs';

const PAGE_EDITOR = '.ck-editor__editable[role="textbox"]';

/**
 * The editable body of a rendered editor. Mode "page" is the text box that the hosted RichTextEditorControlV2 and Mirage's
 * local editor draw into the page; "native" the body in the frames of the older managed control; "adapter" the body of an
 * editor whose cke_wysiwyg_frame sits directly in the control.
 */
export function richTextBody(
  page = requiredArgument('richTextBody(page, field)', 'a Playwright page'),
  field,
  { mode = 'native', ...unknown } = {},
) {
  assertKnownOptions('richTextBody(page, field, options)', unknown, ['mode']);
  if (!/^[a-z_][a-z0-9_]*$/i.test(field)) throw new Error('Rich text field must be a logical field name.');
  const root = `div.control[data-logical-name="${field}"]`;
  if (mode === 'page') return page.locator(`${root} ${PAGE_EDITOR}`);
  if (mode === 'native')
    return page
      .frameLocator(`${root} iframe.fullPageContentEditorFrame`)
      .frameLocator('iframe.cke_wysiwyg_frame')
      .locator('body');
  if (mode === 'adapter') return page.frameLocator(`${root} iframe.cke_wysiwyg_frame`).locator('body');
  throw new Error('Unsupported rich text control mode.');
}

/** The mode of the rendered editor, as richTextBody takes it. */
export async function resolveRichTextMode(
  page = requiredArgument('resolveRichTextMode(page, field)', 'a Playwright page'),
  field,
  { timeout = 30000, ...unknown } = {},
) {
  assertKnownOptions('resolveRichTextMode(page, field, options)', unknown, ['timeout']);
  if (!/^[a-z_][a-z0-9_]*$/i.test(field)) throw new Error('Rich text field must be a logical field name.');
  const root = `div.control[data-logical-name="${field}"]`;
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await page.locator(`${root} ${PAGE_EDITOR}`).count()) return 'page';
    if (await page.locator(`${root} iframe.fullPageContentEditorFrame`).count()) return 'native';
    if (await page.locator(`${root} iframe.cke_wysiwyg_frame`).count()) return 'adapter';
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`No rich text editor rendered for ${field}.`);
}

/**
 * When `frame` is a frame inside a modal of its parent page, wait (bounded) until the modal has
 * finished showing: Bootstrap moves focus to the modal when its show transition ends, which
 * takes focus from an editor typed into earlier, as it would from a user typing that soon.
 */
export async function settleHostModal(
  frame = requiredArgument('settleHostModal(frame)', 'a Playwright frame'),
  { timeout = 5000, ...unknown } = {},
) {
  assertKnownOptions('settleHostModal(frame, options)', unknown, ['timeout']);
  const host = typeof frame.frameElement === 'function' ? await frame.frameElement().catch(() => null) : null;
  if (!host) return;
  await host
    .evaluate(
      (iframe, timeout) =>
        new Promise((resolve) => {
          const modal = iframe.closest('.modal');
          if (!modal) return resolve();
          const started = Date.now();
          let quietSince = null;
          const check = () => {
            const shown = modal.classList.contains('in') || modal.classList.contains('show');
            const moving = (modal.getAnimations?.({ subtree: true }) ?? []).some(
              (animation) => animation.playState === 'running',
            );
            const focused = modal.contains(iframe.ownerDocument.activeElement);
            if (shown && !moving) quietSince ??= Date.now();
            else quietSince = null;
            // Shown with its transitions finished for a moment, and focus handed to the modal
            // (Bootstrap does that when the transition ends), or a second without it.
            const quiet = quietSince === null ? -1 : Date.now() - quietSince;
            if ((quiet >= 150 && (focused || quiet > 1000)) || Date.now() - started > timeout) return resolve();
            setTimeout(check, 50);
          };
          check();
        }),
      timeout,
    )
    .catch(() => {});
}

/** Edit and assert actions use the rendered editor, whatever mode a flow names: it may name one of an earlier editor. */
async function actionMode(page, field, mode = 'native') {
  if (!['auto', 'page', 'native', 'adapter'].includes(mode)) throw new Error('Unsupported rich text control mode.');
  return resolveRichTextMode(page, field);
}

/** Edit a rich text control. Returns the mode of the rendered editor. */
export async function editRichText(
  page = requiredArgument('editRichText(page, field, text)', 'a Playwright page'),
  field,
  text,
  options,
) {
  assertKnownOptions('editRichText(page, field, text, options)', options, ['mode']);
  const mode = await actionMode(page, field, options?.mode);
  const body = richTextBody(page, field, { mode });
  await body.waitFor({ state: 'visible' });
  await settleHostModal(page);
  const documentBefore = await page.evaluate(() => performance.timeOrigin).catch(() => null);
  await body.click();
  // Select the existing text to replace it: Command+A on macOS, where Control+A only moves to the line start.
  await body.press('ControlOrMeta+A');
  if (text === '') await body.press('Delete');
  else await body.pressSequentially(text);
  // Native PCF batches editor changes. Blur commits its model before authored
  // Save handlers read the hidden JSON-valued control.
  await body.press('Tab');
  try {
    await page.waitForFunction(
      ({ field, text }) => {
        const input = document.getElementById(field);
        if (!input) return false;
        try {
          // An untouched empty editor may have no encoded value. A cleared one commits empty HTML.
          const html = input.value === '' ? '' : JSON.parse(input.value);
          if (typeof html !== 'string') return false;
          const committed = new DOMParser().parseFromString(html, 'text/html').body.textContent;
          return text === '' ? committed === '' : committed.includes(text);
        } catch {
          return false;
        }
      },
      { field, text },
    );
  } catch (error) {
    // Say what the editor held when its value did not commit.
    const state = await page
      .evaluate((field) => {
        const container = document.querySelector(`div.control[data-logical-name="${field}"]`);
        const chrome = container?.querySelector('iframe.fullPageContentEditorFrame')?.contentDocument;
        const frames = [...((chrome ?? container)?.querySelectorAll('iframe.cke_wysiwyg_frame') ?? [])];
        return {
          page: container?.querySelector('.ck-editor__editable')?.textContent.slice(0, 80) ?? null,
          documentStart: performance.timeOrigin,
          mounted: container?.querySelector('[data-sim-richtext-editor]')?.dataset.mounted ?? null,
          frames: frames.map((frame) => ({
            connected: frame.isConnected,
            editable: frame.contentDocument?.body?.isContentEditable ?? false,
            text: frame.contentDocument?.body?.textContent?.slice(0, 80) ?? null,
          })),
          input: document.getElementById(field)?.value?.slice(0, 120) ?? null,
        };
      }, field)
      .catch((cause) => ({ unavailable: cause.message }));
    throw new Error(
      `Rich text ${field} did not commit the typed text: ${JSON.stringify({ documentBefore, ...state })}`,
      { cause: error },
    );
  }
  return mode;
}

export async function assertRichText(
  page = requiredArgument('assertRichText(page, field, text)', 'a Playwright page'),
  field,
  text,
  options,
) {
  assertKnownOptions('assertRichText(page, field, text, options)', options, ['mode']);
  const mode = await actionMode(page, field, options?.mode);
  const body = richTextBody(page, field, { mode });
  await body.waitFor({ state: 'visible' });
  const visible = await body.innerText();
  // An empty editable can retain a single caret placeholder (<br>).
  const matched = text === '' ? visible === '' || visible === '\n' : visible.includes(text);
  if (!matched) throw new Error(`Visible rich text value did not match ${field}.`);
}
