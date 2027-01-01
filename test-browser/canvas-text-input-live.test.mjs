import test from 'node:test';
import assert from 'node:assert/strict';
import { stringify } from 'yaml';
import { control, startCanvasPlayer } from './support/canvas-player-page.mjs';

const APP_PATH = (app) => `/_apps/api/canvas/${app}`;

// Serves an invented app whose text input Search filters a gallery and whose OnChange sets a flag shown by a label.
// The clock is paused once the app has started, so the test advances delayed output explicitly.
async function playerPage(t, { textInput = {}, clock = false, extra = [] } = {}) {
  const files = {
    'Src/App.pa.yaml': stringify({
      App: {
        Properties: {
          OnStart: '=ClearCollect(rows, {name: "Alpha"}, {name: "Beta"}); Set(typed, false)',
          StartScreen: '=Home',
        },
      },
    }),
    'Src/Home.pa.yaml': stringify({
      Screens: {
        Home: {
          Children: [
            control('Search', 'Classic/TextInput@2.3.2', {
              Default: '=""',
              OnChange: '=Set(typed, true)',
              X: '=20',
              Y: '=20',
              Width: '=200',
              Height: '=40',
              ...textInput,
            }),
            control(
              'Rows',
              'Gallery@2.15.0',
              {
                Items: '=Filter(rows, StartsWith(name, Search.Text))',
                X: '=20',
                Y: '=80',
                Width: '=300',
                Height: '=200',
                TemplateSize: '=40',
              },
              [
                control('Name', 'Label@2.5.1', {
                  Text: '=ThisItem.name',
                  X: '=0',
                  Y: '=0',
                  Width: '=200',
                  Height: '=40',
                }),
              ],
            ),
            control('Flag', 'Label@2.5.1', {
              Text: '=If(typed, "changed", "idle")',
              X: '=20',
              Y: '=300',
              Width: '=200',
              Height: '=40',
            }),
            ...extra,
          ],
        },
      },
    }),
  };
  const { app, page } = await startCanvasPlayer(t, {
    files,
    viewport: { width: 1280, height: 900 },
    readyControl: 'Flag',
  });
  const path = APP_PATH(app.uniqueName);
  const actionIs = (name) => (response) =>
    response.url().endsWith(path) &&
    response.request().method() === 'POST' &&
    response.request().postDataJSON()?.action === name;
  if (clock) {
    const base = new Date('2030-01-01T00:00:00Z');
    await page.clock.install({ time: base });
    await page.clock.pauseAt(new Date(base.getTime() + 1000));
  }
  return { page, path, actionIs };
}

// Microsoft Learn: https://learn.microsoft.com/power-apps/guidance/coding-guidelines/code-optimization
// @test-kind compatibility: Microsoft Learn code-optimization: with DelayOutput false a gallery filters as soon as text is typed
test('a gallery filters as soon as text is typed, and OnChange runs when the input is committed', async (t) => {
  const { page, actionIs } = await playerPage(t);
  const rows = page.locator('[data-control="Rows"] [data-item-index]');
  await page.locator('[data-control="Search"]').pressSequentially('be');
  await page.waitForFunction(() => document.querySelectorAll('[data-control="Rows"] [data-item-index]').length === 1);
  assert.match(await rows.first().innerText(), /Beta/);
  assert.equal(await page.locator('[data-control="Flag"]').innerText(), 'idle');
  const committed = page.waitForResponse(actionIs('input'));
  await page.keyboard.press('Tab');
  assert.equal((await committed).ok(), true);
  await page.waitForFunction(() => document.querySelector('[data-control="Flag"]')?.textContent === 'changed');
});

// Types 'be' with the given text input properties and checks that the text is registered only once half a second has
// passed on the paused clock.
async function registersAfterHalfSecond(t, textInput) {
  const { page, path } = await playerPage(t, { clock: true, textInput });
  const sent = [];
  page.on('request', (request) => {
    if (request.url().endsWith(path) && request.method() === 'POST' && request.postDataJSON()?.action === 'text')
      sent.push(request.postDataJSON().value);
  });
  await page.locator('[data-control="Search"]').pressSequentially('be');
  await page.clock.runFor(499);
  assert.deepEqual(sent, []);
  const registered = page.waitForResponse(
    (response) => response.url().endsWith(path) && response.request().postDataJSON()?.action === 'text',
  );
  await page.clock.runFor(1);
  assert.equal((await registered).ok(), true);
  assert.deepEqual(sent, ['be']);
}

// Microsoft Learn: https://learn.microsoft.com/power-apps/maker/canvas-apps/controls/control-text-input
// @test-kind compatibility: Microsoft Learn control-text-input: DelayOutput registers input after half a second
test('DelayOutput registers the typed text once half a second has passed', async (t) => {
  await registersAfterHalfSecond(t, { DelayOutput: '=true' });
});

// Microsoft Learn: https://learn.microsoft.com/power-apps/maker/canvas-apps/controls/modern-controls/modern-control-text-input
// @test-kind unproven: local approximation: TriggerOutput Delayed uses the same half second
test('TriggerOutput Delayed registers the typed text after the same half second', async (t) => {
  await registersAfterHalfSecond(t, { TriggerOutput: '=TriggerOutput.Delayed' });
});

// The button's script click keeps the focus in the input, as an app's own reset does while the user is typing. The app
// already holds the text that was sent, so the rebuilt input shows the app's empty value and typing goes on from it.
// @test-kind contract: the app's value wins over text that was already sent
test("the app's value wins over text that was already sent, and typing continues", async (t) => {
  const { page, actionIs } = await playerPage(t, {
    extra: [
      control('Clear', 'Classic/Button@2.2.0', {
        Text: '="Clear"',
        OnSelect: '=Reset(Search)',
        X: '=20',
        Y: '=360',
        Width: '=200',
        Height: '=40',
      }),
    ],
  });
  const search = page.locator('[data-control="Search"]');
  const sentText = (value) => (response) =>
    actionIs('text')(response) && response.request().postDataJSON()?.value === value;
  const typed = page.waitForResponse(sentText('ab'));
  await search.pressSequentially('ab');
  assert.equal((await typed).ok(), true);
  // The player draws the answer after it has read its body, and each draw rebuilds the input. No row starts with
  // "ab", so the empty gallery is that draw; the input taken after it is replaced only by the reset's draw.
  await page.waitForFunction(() => document.querySelectorAll('[data-control="Rows"] [data-item-index]').length === 0);
  const before = await search.elementHandle();
  const reset = page.waitForResponse(actionIs('select'));
  await page.locator('[data-control="Clear"]').evaluate((button) => button.click());
  assert.equal((await reset).ok(), true);
  await page.waitForFunction((old) => !old.isConnected, before);
  assert.equal(await search.inputValue(), '');
  assert.equal(await page.evaluate(() => document.activeElement?.dataset.control), 'Search');
  const next = page.waitForResponse(sentText('c'));
  await search.pressSequentially('c');
  assert.equal((await next).ok(), true);
  assert.equal(await search.inputValue(), 'c');
});

function recordTextActions(page, path) {
  const sent = [];
  page.on('request', (request) => {
    if (!request.url().endsWith(path) || request.method() !== 'POST') return;
    const { action, value } = request.postDataJSON();
    if (action === 'input' || action === 'text') sent.push([action, value]);
  });
  return sent;
}

// Dispatch an unrelated driver action without moving focus away from the pending input.
async function redraw(page) {
  await page.getByTestId('canvas-resolution').evaluate((picker) => picker.dispatchEvent(new Event('change')));
  await page.locator('[data-testid="canvas-stage"][aria-busy="false"]').waitFor();
}

// @test-kind contract: a redraw preserves the original delayed deadline but a newer commit cancels it
test('delayed text follows the redrawn input and cannot overwrite a later commit', async (t) => {
  const { page, path } = await playerPage(t, { clock: true, textInput: { DelayOutput: '=true' } });
  const search = page.locator('[data-control="Search"]');
  const sent = recordTextActions(page, path);
  await search.fill('a');
  await page.clock.runFor(300);
  await redraw(page);
  assert.equal(await search.inputValue(), 'a');
  await page.clock.runFor(199);
  assert.deepEqual(sent, []);
  await page.clock.runFor(1);
  await redraw(page);
  assert.deepEqual(sent, [['text', 'a']]);

  await search.fill('al');
  await redraw(page);
  await search.fill('be');
  await page.keyboard.press('Tab');
  await page.clock.runFor(500);
  await redraw(page);
  assert.deepEqual(sent, [
    ['text', 'a'],
    ['input', 'be'],
  ]);
  assert.equal(await search.inputValue(), 'be');
  assert.equal(await page.locator('[data-control="Flag"]').innerText(), 'changed');
});

// @test-kind contract: removing a pending input discards its delayed output
test('an input removed by a redraw sends no delayed text', async (t) => {
  const { page, path } = await playerPage(t, {
    clock: true,
    textInput: { TriggerOutput: '=TriggerOutput.Delayed', Visible: '=Not(typed)' },
    extra: [control('Hide', 'Classic/Button@2.2.0', { OnSelect: '=Set(typed, true)' })],
  });
  const sent = recordTextActions(page, path);
  const search = page.locator('[data-control="Search"]');
  await search.fill('b');
  await page.locator('[data-control="Hide"]').evaluate((button) => button.click());
  await search.waitFor({ state: 'detached' });
  await page.clock.runFor(500);
  await redraw(page);
  assert.deepEqual(sent, []);
  assert.equal(await page.locator('[data-control="Rows"] [data-item-index]').count(), 2);
});

// @test-kind contract: Restart must discard pending typing from the previous instance
test('restarting the player drops unsent delayed text and its dirty mark', async (t) => {
  const { page, path, actionIs } = await playerPage(t, { clock: true, textInput: { DelayOutput: '=true' } });
  const sent = recordTextActions(page, path);
  const search = page.locator('[data-control="Search"]');
  await search.fill('be');
  const started = page.waitForResponse(actionIs('start'));
  await page.getByTestId('canvas-restart').evaluate((button) => button.click());
  assert.equal((await started).ok(), true);
  await page.clock.runFor(500);
  await redraw(page);
  assert.deepEqual(sent, []);
  assert.equal(await search.inputValue(), '');
  assert.notEqual(await search.getAttribute('data-dirty'), 'true');
});

// @test-kind contract: a pending text input follows its gallery record through a sort
test('delayed text follows the focused gallery row when its position changes', async (t) => {
  const { page } = await playerPage(t, {
    clock: true,
    extra: [
      control('Flip', 'Classic/Button@2.2.0', { OnSelect: '=Set(typed, true)' }),
      control(
        'Entries',
        'Gallery@2.15.0',
        {
          Items: '=If(typed, Sort(rows, name, SortOrder.Descending), rows)',
          Y: '=360',
          Width: '=300',
          Height: '=150',
          TemplateSize: '=60',
        },
        [
          control('Edit', 'Classic/TextInput@2.3.2', {
            Default: '=ThisItem.name',
            DelayOutput: '=true',
            Width: '=200',
            Height: '=40',
          }),
        ],
      ),
    ],
  });
  const edits = page.locator('[data-control="Edit"]');
  await edits.first().fill('Alpha edit');
  await page.locator('[data-control="Flip"]').evaluate((button) => button.click());
  await page.locator('[data-testid="canvas-stage"][aria-busy="false"]').waitFor();
  assert.equal(await edits.first().inputValue(), 'Beta');
  assert.equal(await edits.last().evaluate((input) => input === document.activeElement), true);
  await page.clock.runFor(500);
  await redraw(page);
  assert.equal(await edits.first().inputValue(), 'Beta');
  assert.equal(await edits.last().inputValue(), 'Alpha edit');
});
