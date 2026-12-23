// @test-kind contract: the model-driven Actions panel runs on an invented loopback page with stubbed action bindings.
import { ownedFixture } from '../mirage/testing/owned-fixture.mjs';
import { lensePage } from '../test/helpers/browser-ui-coverage.mjs';
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { browserLaunchOptions } from '../mirage/lib/browser-launch.mjs';
import { installModelPanel } from './helpers/model-driven-panel.mjs';
import { modelDrivenActionsUi } from '../lense/model-driven-actions-ui.mjs';
import { installModelDrivenCommands } from '../lense/model-driven-commands.mjs';
import { MODEL_DRIVEN_ACTIONS } from '../lense/model-driven-actions.mjs';
import { modelDrivenActionAvailability } from '../lense/model-driven-action-runner.mjs';

async function capture(page, name) {
  if (process.env.PAQVILO_ACTIONS_SCREENSHOTS) {
    await fs.mkdir(process.env.PAQVILO_ACTIONS_SCREENSHOTS, { recursive: true });
    await page.screenshot({ path: path.join(process.env.PAQVILO_ACTIONS_SCREENSHOTS, name + '.png') });
  }
}

let browser;
before(async () => {
  browser = await chromium.launch(browserLaunchOptions());
});
after(() => browser?.close());

async function fixture(t, localSimulation = false, hasTouch = false, commands) {
  const server = http.createServer((_request, response) =>
    response.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><title>Invented native app</title>'),
  );
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  ownedFixture(t).add(async () => {
    server.closeAllConnections();
  });
  ownedFixture(t).add(async () => {
    await new Promise((resolve) => server.close(resolve));
  });
  const context = await browser.newContext({ viewport: { width: 900, height: 900 }, hasTouch });
  const page = await lensePage(t, context);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(origin);
  if (commands)
    await page.evaluate(([key, file]) => localStorage.setItem(key, file), [commandKey, commandFile(commands)]);
  const data = {
    origin,
    localSimulation,
    token: 'invented-token',
    revision: 1,
    resourceCount: 0,
    resources: [],
    diagnostics: [],
    problems: [],
    catalogue: { forms: [], commands: [] },
    context: {},
  };
  await installModelPanel(page, data);
  await page.evaluate(installModelDrivenCommands, data);
  const actions = [
    { id: 'read', label: 'Read values', group: 'Inspect', description: 'Read an invented record.', inputs: [] },
    {
      id: 'open',
      label: 'Open table',
      group: 'Open',
      description: 'Requires a native table.',
      inputs: [{ name: 'entity', label: 'Table logical name', type: 'table', required: true }],
    },
    {
      id: 'open-id',
      label: 'Open by ID',
      group: 'Open',
      description: 'Open a saved record.',
      inputs: [
        { name: 'entity', label: 'Table logical name', type: 'table', required: true },
        { name: 'id', label: 'Record ID', type: 'guid', required: true },
      ],
    },
    {
      id: 'identity:users',
      label: 'Find directory users',
      group: 'Identity',
      description: 'Search the directory.',
      inputs: [{ name: 'query', label: 'Directory search', type: 'text' }],
    },
    {
      id: 'identity:status',
      label: 'Identity support',
      group: 'Identity',
      description: 'Read native privilege support.',
      inputs: [],
    },
  ];
  const update = {
    origin,
    token: data.token,
    actions,
    availability: actions.map((action) => ({
      id: action.id,
      available: action.id !== 'open',
      reason: action.id === 'open' ? 'Native navigation is unavailable.' : undefined,
    })),
  };
  await page.evaluate(() => {
    window.uiRequests = [];
    window.secret = 'PRIVATE_NATIVE_VALUE';
    window.__paqviloModelAction = async (request) => {
      window.uiRequests.push(request);
      const host = document.getElementById('paqvilo-panel');
      const result =
        request.action === 'identity:users'
          ? {
              status: 'ok',
              title: 'Directory',
              users: [{ label: 'Invented user', objectId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' }],
            }
          : {
              status: 'ok',
              title: 'Invented result',
              columns: ['Value'],
              rows: [[window.secret], ['<img src=x onerror=alert(1)>']],
              copyText: window.secret,
              links: [
                { label: 'Native record', url: location.origin + '/main.aspx?pagetype=entityrecord' },
                { label: 'Unsafe link', url: 'javascript:alert(1)' },
              ],
            };
      queueMicrotask(() => host.__paqModelActions.receive(request.requestId, result));
      return { accepted: true, requestId: request.requestId };
    };
    window.__paqviloModelIdentity = async (request) => {
      window.uiRequests.push(request);
      queueMicrotask(() =>
        document.getElementById('paqvilo-panel').__paqModelActions.receive(request.requestId, {
          status: 'ok',
          title: 'Identity',
          message: 'Updated',
          identity: { active: Boolean(request.objectId), label: 'Invented user' },
        }),
      );
      return { accepted: true, requestId: request.requestId };
    };
  });
  await page.evaluate(modelDrivenActionsUi, update);
  return { page, data, update, errors };
}

const commandKey = 'paqvilo.modelActions.commands.v1';
const commandFile = (commands) => JSON.stringify({ version: 1, commands });
const commandText = (page) => page.evaluate((key) => localStorage.getItem(key), commandKey);
// The browser hands a localStorage write to the other tabs some time after it was made: wait until this one has it.
async function commandsReached(page, writer) {
  await page.waitForFunction(
    ([key, text]) => localStorage.getItem(key) === text,
    [commandKey, await commandText(writer)],
  );
}
async function savedCommands(page, writer = page) {
  if (writer !== page) await commandsReached(page, writer);
  return JSON.parse(await commandText(page))?.commands ?? [];
}
async function showCustom(page) {
  await page.getByRole('tab', { name: 'Actions', exact: true }).click();
  await page.getByRole('button', { name: 'Custom', exact: true }).click();
  return page;
}
const freshCommands = async ({ page, data, update, errors }) => {
  const other = await page.context().newPage();
  other.on('pageerror', (error) => errors.push(error.message));
  await other.goto(data.origin);
  await installModelPanel(other, data);
  await other.evaluate(installModelDrivenCommands, data);
  await other.evaluate(modelDrivenActionsUi, update);
  return showCustom(other);
};
const chooseCommand = (page, label) => page.getByLabel('Saved custom commands').selectOption({ label });
const commandButton = (page, name) => page.getByRole('button', { name, exact: true });
async function editCommand(page, label, code) {
  await page.getByLabel('Command label').fill(label);
  await page.getByLabel('Command JavaScript').fill(code);
}
const waitForCommandSave = (page) => page.getByText('Command saved in this browser.', { exact: true }).waitFor();
async function saveCommand(page) {
  await commandButton(page, 'Save command').click();
  await waitForCommandSave(page);
}
async function twoEditors(t) {
  const initial = await fixture(t, false, false, [
    { id: 'one', label: 'Alpha', code: 'return 1', description: 'First' },
    { id: 'two', label: 'Bravo', code: 'return 2' },
  ]);
  const a = await freshCommands(initial);
  const b = await showCustom(initial.page);
  t.after(() => assert.deepEqual(initial.errors, []));
  return { a, b };
}

test('Custom commands added in two pre-opened tabs both survive in a fresh tab', async (t) => {
  const initial = await fixture(t);
  const a = await freshCommands(initial);
  const b = await showCustom(initial.page);
  await editCommand(a, 'Alpha', 'return 1');
  await editCommand(b, 'Bravo', 'return 2');
  await saveCommand(a);
  await saveCommand(b);
  const fresh = await freshCommands(initial);
  assert.deepEqual(await fresh.locator('.actions-panel select option').allTextContents(), [
    'New command',
    'Alpha',
    'Bravo',
  ]);
  assert.deepEqual(await savedCommands(a, b), await savedCommands(b));
  assert.deepEqual(initial.errors, []);
});

async function holdCommandLock(page, submit) {
  await page.evaluate((key) => {
    const gate = Promise.withResolvers();
    const acquired = Promise.withResolvers();
    window.releaseCommands = gate.resolve;
    void navigator.locks.request(key, () => {
      acquired.resolve();
      return gate.promise;
    });
    return acquired.promise;
  }, commandKey);
  try {
    await submit();
  } finally {
    await page.evaluate(() => window.releaseCommands());
  }
}
const pendingSaves = (page, count) =>
  page.waitForFunction(
    async ([key, expected]) =>
      (await navigator.locks.query()).pending.filter((lock) => lock.name === key).length === expected,
    [commandKey, count],
  );

test('Custom serializes simultaneous saves of the same command and keeps the second draft', async (t) => {
  const { a, b } = await twoEditors(t);
  await chooseCommand(a, 'Alpha');
  await chooseCommand(b, 'Alpha');
  await editCommand(a, 'First edit', 'return 11');
  await editCommand(b, 'Second edit', 'return 12');
  // Hold the shared lock until both tabs have submitted their stale copies.
  await holdCommandLock(a, async () => {
    await commandButton(a, 'Save command').click();
    await pendingSaves(a, 1);
    await commandButton(b, 'Save command').press('Enter');
    await pendingSaves(b, 2);
    assert.equal((await savedCommands(a))[0].code, 'return 1');
  });
  await waitForCommandSave(a);
  await commandButton(b, 'Save a copy').waitFor();
  assert.equal(await active(b), 'Save a copy');
  assert.equal((await savedCommands(b))[0].code, 'return 11');
  assert.equal(await b.getByLabel('Command JavaScript').inputValue(), 'return 12');
});

// A tab in another process can get the lock before the browser hands it the write of the tab that released it. The page
// keeps the text it has now, also in a storage event, until it writes the key itself, as a browser does.
const holdCommandText = (page) =>
  page.evaluate((key) => {
    const { getItem, setItem } = Storage.prototype,
      text = localStorage.getItem(key),
      newValue = Object.getOwnPropertyDescriptor(StorageEvent.prototype, 'newValue');
    Object.defineProperty(StorageEvent.prototype, 'newValue', {
      ...newValue,
      get() {
        return this.key === key ? text : newValue.get.call(this);
      },
    });
    Storage.prototype.getItem = function (item) {
      return item === key ? text : getItem.call(this, item);
    };
    Storage.prototype.setItem = function (item, value) {
      if (item === key) {
        Object.assign(Storage.prototype, { getItem, setItem });
        Object.defineProperty(StorageEvent.prototype, 'newValue', newValue);
      }
      setItem.call(this, item, value);
    };
  }, commandKey);
const commandOutcome = async (page) => {
  const status = page.locator('.actions-command-status').filter({ hasText: /saved in this browser|in another tab/ });
  await status.waitFor();
  return status.innerText();
};

test('Custom finds the conflict when the save of another tab has not reached this tab yet', async (t) => {
  const { a, b } = await twoEditors(t);
  await chooseCommand(a, 'Alpha');
  await chooseCommand(b, 'Alpha');
  await editCommand(a, 'First edit', 'return 11');
  await editCommand(b, 'Second edit', 'return 12');
  await holdCommandText(b);
  await saveCommand(a);
  await commandButton(b, 'Save command').click();
  assert.match(await commandOutcome(b), /changed in another tab/);
  assert.equal((await savedCommands(b))[0].code, 'return 11');
  assert.equal(await b.getByLabel('Command JavaScript').inputValue(), 'return 12');
  await commandButton(b, 'Load saved version').click();
  assert.equal(await b.getByLabel('Command JavaScript').inputValue(), 'return 11');
});

test('Custom keeps every save of another tab that has not reached this tab yet', async (t) => {
  const { a, b } = await twoEditors(t);
  await chooseCommand(a, 'Alpha');
  await chooseCommand(b, 'Bravo');
  const codes = async () => (await savedCommands(b)).map(({ code }) => code);
  // The first round starts from a text without a revision, the second from a text this panel wrote. Tab a saves twice.
  for (const round of [1, 2]) {
    await commandsReached(a, b);
    await holdCommandText(b);
    for (const step of [1, 2]) {
      await editCommand(a, 'First', `return ${round}${step}`);
      await saveCommand(a);
    }
    await editCommand(b, 'Second', `return 2${round}`);
    await saveCommand(b);
    assert.deepEqual(await codes(), [`return ${round}2`, `return 2${round}`]);
  }
});

test('Custom keeps commands that an earlier release saved after this one', async (t) => {
  const { a, b } = await twoEditors(t);
  await chooseCommand(b, 'Bravo');
  await editCommand(b, 'Second', 'return 22');
  await saveCommand(b);
  await commandsReached(a, b);
  const text = commandFile([...(await savedCommands(a)), { id: 'three', label: 'Earlier', code: 'return 3' }]);
  await a.evaluate(([key, value]) => localStorage.setItem(key, value), [commandKey, text]);
  await commandsReached(b, a);
  await editCommand(b, 'Second', 'return 222');
  await saveCommand(b);
  assert.deepEqual(
    (await savedCommands(b)).map(({ code }) => code),
    ['return 1', 'return 222', 'return 3'],
  );
});

// A tab of an earlier release writes the commands without a revision: undoing a save gives exactly the text before it.
test('Custom does not bring back a command that a tab of an earlier release deleted', async (t) => {
  const alpha = { id: 'one', label: 'Alpha', code: 'return 1', description: '' };
  for (const [name, adding] of [
    ['the tab that saved it', ({ a }) => a],
    ['a tab that only waited', ({ b }) => b],
    ['a page opened later', ({ initial }) => freshCommands(initial)],
  ]) {
    const initial = await fixture(t, false, false, [alpha]);
    const a = await freshCommands(initial);
    const b = await showCustom(initial.page);
    const earlier = await commandText(a);
    await editCommand(a, 'Bravo', 'return 2');
    await saveCommand(a);
    await b.evaluate(
      ([key, text]) =>
        new Promise((resolve) => {
          const check = () => {
            if (localStorage.getItem(key) !== text) return;
            removeEventListener('storage', check);
            resolve();
          };
          addEventListener('storage', check);
          check();
        }),
      [commandKey, await commandText(a)],
    );
    await a.evaluate(([key, text]) => localStorage.setItem(key, text), [commandKey, earlier]);
    await commandsReached(b, a);
    const tab = await adding({ a, b, initial });
    await chooseCommand(tab, 'New command');
    await editCommand(tab, 'Charlie', 'return 3');
    await saveCommand(tab);
    assert.deepEqual(
      (await savedCommands(tab)).map(({ label }) => label),
      ['Alpha', 'Charlie'],
      name,
    );
    assert.deepEqual(initial.errors, []);
  }
});

test('Custom does not bring back commands after its local storage was cleared', async (t) => {
  const initial = await fixture(t);
  const a = await showCustom(initial.page);
  await editCommand(a, 'Alpha', 'return 1');
  await saveCommand(a);
  await a.evaluate(() => localStorage.clear());
  const fresh = await freshCommands(initial);
  await editCommand(fresh, 'Bravo', 'return 2');
  await saveCommand(fresh);
  assert.deepEqual(
    (await savedCommands(fresh)).map(({ label }) => label),
    ['Bravo'],
  );
});

test('Custom saves without Cache storage', async (t) => {
  const { a, b } = await twoEditors(t);
  await b.evaluate(() => {
    CacheStorage.prototype.open = () => Promise.reject(new DOMException('Blocked', 'SecurityError'));
  });
  await chooseCommand(b, 'Alpha');
  await editCommand(b, 'Edited', 'return 11');
  await saveCommand(b);
  assert.equal((await savedCommands(a, b))[0].code, 'return 11');
});

test('favorites, hidden and recent actions of two pre-opened tabs are all kept', async (t) => {
  const initial = await fixture(t);
  const a = initial.page;
  const b = await freshCommands(initial);
  for (const page of [a, b]) {
    await page.getByRole('tab', { name: 'Actions', exact: true }).click();
    await page.getByRole('button', { name: 'Built-in', exact: true }).click();
  }
  const labels = (page) => page.evaluate(() => localStorage.getItem('paqvilo.modelActions.labels.v1'));
  await commandButton(a, 'Favorite Read values').click();
  await commandButton(a, 'Run Read values').click();
  await a.getByRole('cell', { name: 'PRIVATE_NATIVE_VALUE', exact: true }).waitFor();
  await b.waitForFunction((text) => localStorage.getItem('paqvilo.modelActions.labels.v1') === text, await labels(a));
  await commandButton(b, 'Favorite Open by ID').click();
  await commandButton(b, 'Hide Open by ID').click();
  assert.deepEqual(JSON.parse(await labels(b)), {
    version: 1,
    favorites: ['Read values', 'Open by ID'],
    hidden: ['Open by ID'],
    recent: ['Read values'],
  });
  assert.deepEqual(initial.errors, []);
});

test('Custom keeps typing and focus when editing while a save waits on another tab', async (t) => {
  const { a, b } = await twoEditors(t);
  await chooseCommand(b, 'Alpha');
  await editCommand(b, 'Draft', 'return 11');
  await holdCommandLock(a, async () => {
    await commandButton(b, 'Save command').click();
    await pendingSaves(b, 1);
    await b.getByLabel('Command JavaScript').fill('return 12');
  });
  await b.getByText(/editor changed while waiting/).waitFor();
  assert.equal(await active(b), 'Command JavaScript');
  assert.equal(await b.getByLabel('Command JavaScript').inputValue(), 'return 12');
  assert.equal((await savedCommands(a))[0].code, 'return 1');
  await saveCommand(b);
  assert.equal((await savedCommands(a, b))[0].code, 'return 12');
});

test('Custom edits merge by ID and deleting in a stale tab cannot resurrect a removed command', async (t) => {
  const { a, b } = await twoEditors(t);
  await chooseCommand(a, 'Alpha');
  await chooseCommand(b, 'Bravo');
  await editCommand(a, 'First', 'return 11');
  await editCommand(b, 'Second', 'return 22');
  await saveCommand(a);
  await saveCommand(b);
  assert.deepEqual(
    (await savedCommands(a, b)).map(({ code }) => code),
    ['return 11', 'return 22'],
  );
  await commandButton(a, 'Delete command').click();
  await commandButton(a, 'Confirm delete').click();
  await a.getByText('First deleted.', { exact: true }).waitFor();
  await commandButton(b, 'Delete command').click();
  await commandButton(b, 'Confirm delete').click();
  await b.getByText('Second deleted.', { exact: true }).waitFor();
  assert.deepEqual(await savedCommands(a, b), []);
});

test('Custom retains a conflicting draft across saving another command and offers a safe copy', async (t) => {
  const { a, b } = await twoEditors(t);
  await chooseCommand(a, 'Alpha');
  await chooseCommand(b, 'Alpha');
  await editCommand(b, 'My draft', 'return 12');
  await editCommand(a, 'From A', 'return 11');
  await saveCommand(a);
  await chooseCommand(b, 'Bravo');
  await editCommand(b, 'Second', 'return 22');
  await saveCommand(b);
  assert.equal((await savedCommands(a, b))[0].code, 'return 11');
  await b.getByLabel('Saved custom commands').selectOption('one');
  assert.equal(await b.getByLabel('Command JavaScript').inputValue(), 'return 12');
  assert.match(await b.locator('.actions-panel').innerText(), /changed in another tab/);
  await commandButton(b, 'Save a copy').click();
  await waitForCommandSave(b);
  const stored = await savedCommands(a, b);
  assert.deepEqual(
    stored.map(({ code }) => code),
    ['return 11', 'return 22', 'return 12'],
  );
  assert.equal(stored[2].description, 'First');
  assert.notEqual(stored[2].id, 'one');
});

test('Custom rejects a stale delete and save after deletion, leaving the draft in place', async (t) => {
  const { a, b } = await twoEditors(t);
  await chooseCommand(a, 'Alpha');
  await chooseCommand(b, 'Alpha');
  await editCommand(b, 'Still editing', 'return 44');
  await commandButton(b, 'Delete command').click();
  await editCommand(a, 'Changed', 'return 33');
  await saveCommand(a);
  await commandButton(b, 'Confirm delete').click();
  await b
    .locator('.actions-command-status')
    .filter({ hasText: /changed|deleted/ })
    .waitFor();
  assert.equal((await savedCommands(a))[0].code, 'return 33');
  assert.equal(await b.getByLabel('Command JavaScript').inputValue(), 'return 44');
  await commandButton(b, 'Load saved version').click();
  assert.equal(await b.getByLabel('Command JavaScript').inputValue(), 'return 33');
  await editCommand(b, 'My draft', 'return 55');
  await commandButton(a, 'Delete command').click();
  await commandButton(a, 'Confirm delete').click();
  await a.getByText('Changed deleted.').waitFor();
  await commandButton(b, 'Save command').click();
  await b
    .locator('.actions-command-status')
    .filter({ hasText: /removed|saved/ })
    .waitFor();
  assert.deepEqual(
    (await savedCommands(a)).map(({ id }) => id),
    ['two'],
  );
  assert.equal(await b.getByLabel('Command JavaScript').inputValue(), 'return 55');
  assert.match(await b.locator('.actions-panel').innerText(), /removed in another tab/);
});

test('Custom rejects an import when the saved set changed while the file was being read', async (t) => {
  const { a, b } = await twoEditors(t);
  await editCommand(b, 'Still editing', 'return 5');
  await b.evaluate(() => {
    const read = File.prototype.text;
    File.prototype.text = async function () {
      await new Promise((resolve) => {
        window.releaseCommandFile = resolve;
      });
      return read.call(this);
    };
  });
  const imported = {
    name: 'replace.json',
    mimeType: 'application/json',
    buffer: Buffer.from(commandFile([{ id: 'new', label: 'Replacement', code: 'throw 42' }])),
  };
  await b.locator('.actions-panel input[type=file]').setInputFiles(imported);
  await b.waitForFunction(() => typeof window.releaseCommandFile === 'function');
  await editCommand(a, 'Latest', 'return 77');
  await saveCommand(a);
  await b.evaluate(() => window.releaseCommandFile());
  await b
    .locator('.actions-command-status')
    .filter({ hasText: /import/i })
    .waitFor();
  assert.equal((await savedCommands(a)).length, 3);
  assert.equal(await b.getByLabel('Command JavaScript').inputValue(), 'return 5');
  assert.match(await b.locator('.actions-command-status').innerText(), /review/i);
});

test('Custom leaves unsupported saved command data intact even if replaced while editing', async (t) => {
  const { a, b } = await twoEditors(t);
  const invalid = '{"version":2,"commands":[]}';
  await editCommand(b, 'Local', 'return 8');
  await a.evaluate(([key, data]) => localStorage.setItem(key, data), [commandKey, invalid]);
  await commandsReached(b, a);
  await commandButton(b, 'Save command').click();
  await b.getByText(/saved command data is invalid/).waitFor();
  assert.equal(await a.evaluate((key) => localStorage.getItem(key), commandKey), invalid);
  assert.equal(await b.getByLabel('Command JavaScript').inputValue(), 'return 8');
  assert.match(await b.locator('.actions-command-status').innerText(), /this panel only/);
});

function blockCommandReads(page) {
  return page.evaluate((key) => {
    const read = Storage.prototype.getItem;
    Storage.prototype.getItem = function (item) {
      if (item === key) throw new Error('Blocked');
      return read.call(this, item);
    };
  }, commandKey);
}

async function conflictBeforeLoad(t) {
  const { a, b } = await twoEditors(t);
  await chooseCommand(b, 'Bravo');
  await editCommand(b, 'Other draft', 'return 22');
  await chooseCommand(b, 'Alpha');
  await editCommand(b, 'My draft', 'return 10');
  await chooseCommand(a, 'Alpha');
  await editCommand(a, 'Saved one', 'return 11');
  await saveCommand(a);
  await commandButton(b, 'Save command').click();
  await commandButton(b, 'Load saved version').waitFor();
  return { a, b };
}

test('Custom reloads the latest saved command at recovery time without replacing other drafts', async (t) => {
  const { a, b } = await conflictBeforeLoad(t);
  await editCommand(a, 'Saved two', 'return 12');
  await saveCommand(a);
  await commandsReached(b, a);
  await commandButton(b, 'Load saved version').click();
  assert.equal(await b.getByLabel('Command JavaScript').inputValue(), 'return 12');
  assert.equal(await b.getByLabel('Command label').inputValue(), 'Saved two');
  assert.equal(await b.locator('.actions-panel select option:checked').innerText(), 'Saved two');
  await chooseCommand(b, 'Bravo');
  assert.equal(await b.getByLabel('Command JavaScript').inputValue(), 'return 22');
});

test('Custom keeps the draft when recovery finds a deletion', async (t) => {
  const { a, b } = await conflictBeforeLoad(t);
  await commandButton(a, 'Delete command').click();
  await commandButton(a, 'Confirm delete').click();
  await a.getByText('Saved one deleted.').waitFor();
  await commandsReached(b, a);
  await commandButton(b, 'Load saved version').click();
  assert.equal(await b.getByLabel('Command JavaScript').inputValue(), 'return 10');
  assert.match(await b.locator('.actions-panel').innerText(), /removed in another tab/);
  assert.equal(await commandButton(b, 'Discard draft').isVisible(), true);
  assert.equal(await commandButton(b, 'Save a copy').isVisible(), true);
});

test('Custom keeps the draft when recovery cannot read storage', async (t) => {
  const { a, b } = await conflictBeforeLoad(t);
  await blockCommandReads(b);
  await commandButton(b, 'Load saved version').click();
  assert.equal(await b.getByLabel('Command JavaScript').inputValue(), 'return 10');
  assert.match(await b.locator('.actions-panel').innerText(), /Browser storage is unavailable/);
  assert.equal(await commandButton(b, 'Save a copy').isVisible(), true);
  assert.equal((await savedCommands(a))[0].code, 'return 11');
});

test('Custom refuses to overwrite unreadable storage and still exports a panel-only command', async (t) => {
  const { a, b } = await twoEditors(t);
  await editCommand(b, 'Local', 'return 8');
  await blockCommandReads(b);
  await commandButton(b, 'Save command').click();
  await b
    .locator('.actions-panel')
    .filter({ hasText: /unavailable|Command saved/ })
    .waitFor();
  assert.equal((await savedCommands(a)).length, 2);
  await chooseCommand(b, 'Alpha');
  assert.match(await b.locator('.actions-panel').innerText(), /Browser storage is unavailable/);
  const download = b.waitForEvent('download');
  await commandButton(b, 'Export JSON').click();
  const exported = JSON.parse(await fs.readFile(await (await download).path(), 'utf8'));
  assert.equal(exported.commands.at(-1).code, 'return 8');
});

test('Actions groups, reasons, label-only favorites, inert results, responsive layout and context cleanup', async (t) => {
  const { page, update, errors } = await fixture(t);
  await page.getByRole('tab', { name: 'Actions', exact: true }).click();
  await page.getByRole('button', { name: 'Favorite Read values', exact: true }).click();
  // The count is the kit's count pill, not a number in parentheses.
  assert.equal(await page.locator('.actions-unavailable > summary .n').textContent(), '1');
  await page.locator('.actions-unavailable > summary').click();
  assert.equal(await page.getByRole('button', { name: 'Run Open table', exact: true }).isDisabled(), true);
  assert.equal(await page.getByText('Native navigation is unavailable.', { exact: true }).last().isVisible(), true);
  // Run on a row that needs inputs first shows them under the row; Run then submits them.
  await page.getByRole('button', { name: 'Run Open by ID', exact: true }).click();
  await page.getByRole('textbox', { name: 'Table logical name', exact: true }).fill('x_item');
  await page.getByRole('textbox', { name: 'Record ID', exact: true }).fill('invalid-guid');
  await page.getByRole('button', { name: 'Run Open by ID', exact: true }).click();
  assert.equal(await page.evaluate(() => window.uiRequests.length), 0, 'invalid IDs never leave the browser form');
  await page.getByRole('textbox', { name: 'Record ID', exact: true }).fill('{aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa}');
  assert.equal(
    await page.getByRole('textbox', { name: 'Record ID', exact: true }).evaluate((node) => node.checkValidity()),
    true,
  );
  await page.getByRole('textbox', { name: 'Table logical name', exact: true }).fill('x item');
  await page.getByRole('button', { name: 'Run Open by ID', exact: true }).click();
  assert.equal(
    await page.evaluate(() => window.uiRequests.length),
    0,
    'invalid table names never leave the browser form',
  );
  await page.getByRole('searchbox', { name: 'Find actions', exact: true }).fill('Read values');
  await page.getByRole('button', { name: 'Run Read values', exact: true }).click();
  await page.getByRole('cell', { name: 'PRIVATE_NATIVE_VALUE', exact: true }).waitFor();
  assert.equal(await page.locator('.actions-result img').count(), 0);
  await page.getByRole('searchbox', { name: 'Filter results', exact: true }).fill('PRIVATE');
  assert.equal(await page.getByRole('cell', { name: '<img src=x onerror=alert(1)>', exact: true }).isVisible(), false);
  await page.getByRole('searchbox', { name: 'Filter results', exact: true }).fill('');
  assert.equal(await page.getByRole('link', { name: 'Unsafe link', exact: true }).count(), 0);
  assert.equal(
    await page.getByRole('link', { name: 'Native record', exact: true }).getAttribute('rel'),
    'noopener noreferrer',
  );
  const stored = await page.evaluate(() => JSON.stringify({ ...localStorage }));
  assert.ok(stored.includes('Read values'));
  assert.equal(stored.includes('PRIVATE_NATIVE_VALUE'), false);
  await capture(page, 'actions-desktop');
  await page.evaluate(modelDrivenActionsUi, update);
  assert.equal(await page.getByRole('searchbox', { name: 'Find actions', exact: true }).inputValue(), 'Read values');
  await page.evaluate(() => document.getElementById('paqvilo-panel').__paqModelActions.contextChanged());
  assert.equal(await page.getByRole('cell', { name: 'PRIVATE_NATIVE_VALUE', exact: true }).count(), 0);
  await page.evaluate(() => {
    window.__paqviloModelAction = async (request) => ({
      accepted: false,
      requestId: request.requestId,
      reason: 'invalid-input',
    });
  });
  await page.getByRole('button', { name: 'Run Read values', exact: true }).click();
  await page.getByText('Check the action inputs and try again.', { exact: true }).waitFor();
  await page.evaluate(() => {
    window.__paqviloModelAction = async (request) => {
      window.stalledRequest = request;
      return { accepted: true, requestId: request.requestId };
    };
  });
  await page.getByRole('button', { name: 'Run Read values', exact: true }).click();
  await page.getByRole('button', { name: 'Stop waiting', exact: true }).click();
  assert.equal(await active(page), 'Run Read values', 'stopping returns focus to the action for retry');
  await page.evaluate(() =>
    document.getElementById('paqvilo-panel').__paqModelActions.receive(window.stalledRequest.requestId, {
      status: 'ok',
      title: 'Late',
      message: 'LATE_PRIVATE_RESULT',
    }),
  );
  assert.equal(await page.getByText('LATE_PRIVATE_RESULT', { exact: true }).count(), 0);
  assert.equal(await page.getByRole('button', { name: 'Run Read values', exact: true }).isEnabled(), true);
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(
    await page.locator('.actions-panel').evaluate((node) => {
      const rect = node.getBoundingClientRect();
      return rect.left >= 0 && rect.right <= innerWidth;
    }),
    true,
  );
  await capture(page, 'actions-mobile');
  // Esc folds the open action, then closes the panel; it never moves to another tab.
  await page.getByRole('button', { name: 'Run Read values', exact: true }).focus();
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('.actions-inline').count(), 0);
  assert.equal(await page.getByRole('tab', { name: 'Actions', exact: true }).getAttribute('aria-selected'), 'true');
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('.panel[role=dialog]').isVisible(), false, 'the second Esc closes the panel');
  await page.keyboard.press('Alt+Shift+P');
  await page.locator('.panel[role=dialog]').waitFor();
  assert.equal(await page.getByRole('tab', { name: 'Actions', exact: true }).getAttribute('aria-selected'), 'true');
  await page.locator('#paqvilo-panel [data-act=xray]').click();
  assert.equal(await page.getByRole('dialog', { name: 'Model-driven actions', exact: true }).isVisible(), false);
  assert.equal(await page.evaluate(() => document.getElementById('paqvilo-xray').__px.enabled), true);
  await page.keyboard.press('Escape');
  assert.deepEqual(errors, []);
});

test('the full action registry keeps keyboard focus through tool tabs, execution results and Escape on mobile', async (t) => {
  const { page, update, errors } = await fixture(t);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.evaluate(modelDrivenActionsUi, {
    ...update,
    actions: MODEL_DRIVEN_ACTIONS,
    availability: MODEL_DRIVEN_ACTIONS.map((action) => ({ id: action.id, available: true })),
  });
  await page.getByRole('tab', { name: 'Actions', exact: true }).click();
  assert.equal(await page.getByRole('searchbox', { name: 'Find actions', exact: true }).isVisible(), true);
  await page.locator('.actions-tabs').getByRole('button', { name: 'Identity', exact: true }).focus();
  await page.keyboard.press('Enter');
  assert.equal(
    await page.locator('#paqvilo-panel').evaluate((node) => node.shadowRoot.activeElement?.textContent),
    'Identity',
  );
  await page.locator('.actions-tabs').getByRole('button', { name: 'Built-in', exact: true }).click();
  await page.getByRole('searchbox', { name: 'Find actions', exact: true }).fill('Record ID');
  await page.getByRole('button', { name: 'Run Record ID', exact: true }).focus();
  await page.keyboard.press('Enter');
  await page.getByRole('cell', { name: 'PRIVATE_NATIVE_VALUE', exact: true }).waitFor();
  assert.equal(
    await page.locator('#paqvilo-panel').evaluate((node) => node.shadowRoot.activeElement?.getAttribute('aria-label')),
    'Action results',
  );
  // Esc folds the result and returns the focus to the action's Run; the Actions tab stays open.
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('.actions-inline').count(), 0);
  assert.equal(
    await page.locator('#paqvilo-panel').evaluate((node) => node.shadowRoot.activeElement?.getAttribute('aria-label')),
    'Run Record ID',
  );
  assert.equal(await page.getByRole('tab', { name: 'Actions', exact: true }).getAttribute('aria-selected'), 'true');
  assert.deepEqual(errors, []);
});

test('late native operation errors replace only the current completed result and never resurrect cleared or older results', async (t) => {
  const { page, errors } = await fixture(t);
  await page.getByRole('tab', { name: 'Actions', exact: true }).click();
  await page.getByRole('button', { name: 'Run Read values', exact: true }).click();
  await page.getByRole('cell', { name: 'PRIVATE_NATIVE_VALUE', exact: true }).waitFor();
  await page.evaluate(() => {
    window.firstResultId = window.uiRequests.at(-1).requestId;
    document.getElementById('paqvilo-panel').__paqModelActions.followup(window.firstResultId, {
      status: 'error',
      title: 'Native form error',
      message: 'The requested native form failed.',
    });
  });
  await page.getByText('The requested native form failed.', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Run Read values', exact: true }).click();
  await page.getByRole('cell', { name: 'PRIVATE_NATIVE_VALUE', exact: true }).waitFor();
  await page.evaluate(() =>
    document
      .getElementById('paqvilo-panel')
      .__paqModelActions.followup(window.firstResultId, { status: 'error', message: 'OLD_RESULT_MUST_NOT_REPLACE' }),
  );
  assert.equal(await page.getByText('OLD_RESULT_MUST_NOT_REPLACE', { exact: true }).count(), 0);
  await page.getByRole('button', { name: 'Close result', exact: true }).click();
  await page.evaluate(() =>
    document.getElementById('paqvilo-panel').__paqModelActions.followup(window.uiRequests.at(-1).requestId, {
      status: 'error',
      message: 'CLEARED_RESULT_MUST_NOT_RETURN',
    }),
  );
  assert.equal(await page.getByText('CLEARED_RESULT_MUST_NOT_RETURN', { exact: true }).count(), 0);
  assert.deepEqual(errors, []);
});

test('Identity requires explicit selection and Start, keeps visible Stop when closed, and survives metadata updates', async (t) => {
  const { page, update, errors } = await fixture(t);
  await page.getByRole('tab', { name: 'Actions', exact: true }).click();
  await page.getByRole('button', { name: 'Identity', exact: true }).click();
  await page.getByRole('textbox', { name: 'Directory search', exact: true }).fill('Invented');
  await page.getByRole('button', { name: 'Run Find directory users', exact: true }).click();
  await page.getByRole('button', { name: 'Invented user', exact: true }).click();
  assert.equal(await page.evaluate(() => window.uiRequests.some((request) => 'objectId' in request)), false);
  await page.evaluate(modelDrivenActionsUi, {
    ...update,
    availability: update.availability.map((item) =>
      item.id === 'identity:status' ? { ...item, available: false, reason: 'Native privilege API unavailable.' } : item,
    ),
  });
  assert.equal(
    await page.getByRole('button', { name: 'Start acting as selected user', exact: true }).isDisabled(),
    true,
  );
  assert.equal(await page.getByText('Native privilege API unavailable.', { exact: true }).isVisible(), true);
  await page.evaluate(modelDrivenActionsUi, update);
  await page.getByRole('button', { name: 'Start acting as selected user', exact: true }).click();
  await page.locator('.actions-bar-identity').waitFor();
  await page.evaluate(modelDrivenActionsUi, update);
  await page.getByRole('tab', { name: /^Overrides/ }).click();
  await page.setViewportSize({ width: 390, height: 844 });
  await capture(page, 'identity-closed-mobile');
  assert.equal(await page.locator('.actions-bar-identity').isVisible(), true);
  await page.locator('.actions-bar-identity').getByRole('button', { name: 'Stop', exact: true }).click();
  await page.locator('.actions-bar-identity').waitFor({ state: 'hidden' });
  assert.deepEqual(
    await page.evaluate(() =>
      window.uiRequests.filter((request) => 'objectId' in request).map((request) => request.objectId),
    ),
    ['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', null],
  );
  assert.equal(
    await page.evaluate(() => JSON.stringify({ ...localStorage }).includes('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa')),
    false,
  );
  assert.deepEqual(errors, []);
});

test('Custom commands retain drafts and caret, import without execution, run async code only explicitly and retire cleanly', async (t) => {
  const { page, update, errors } = await fixture(t);
  await page.getByRole('tab', { name: 'Actions', exact: true }).click();
  await page.getByRole('button', { name: 'Custom', exact: true }).click();
  await page.getByRole('textbox', { name: 'Command label', exact: true }).fill('Read current browser value');
  const editor = page.getByRole('textbox', { name: 'Command JavaScript', exact: true });
  await editor.fill('await Promise.resolve(); return window.secret;');
  await editor.focus();
  await editor.evaluate((node) => node.setSelectionRange(5, 9));
  await page.evaluate(modelDrivenActionsUi, update);
  assert.equal(await editor.inputValue(), 'await Promise.resolve(); return window.secret;');
  assert.deepEqual(
    await editor.evaluate((node) => [
      node.selectionStart,
      node.selectionEnd,
      node.getRootNode().activeElement === node,
    ]),
    [5, 9, true],
  );
  await page.getByRole('button', { name: 'Save command', exact: true }).click();
  await waitForCommandSave(page);
  assert.equal(await page.getByText('PRIVATE_NATIVE_VALUE', { exact: true }).count(), 0);
  await page.getByRole('button', { name: 'Run command', exact: true }).click();
  await page.getByText('PRIVATE_NATIVE_VALUE', { exact: true }).waitFor();
  assert.equal(
    await page.evaluate(() =>
      localStorage.getItem('paqvilo.modelActions.commands.v1').includes('PRIVATE_NATIVE_VALUE'),
    ),
    false,
  );
  const savedId = await page.evaluate(
    () => JSON.parse(localStorage.getItem('paqvilo.modelActions.commands.v1')).commands[0].id,
  );
  await editor.fill('window.staleDraftExecuted=true; return "old";');
  await page.locator('.actions-panel input[type=file]').setInputFiles({
    name: 'invalid.json',
    mimeType: 'application/json',
    buffer: Buffer.from('{"version":2,"commands":[]}'),
  });
  // The import reads the file asynchronously; its refusal is the signal that it has finished.
  await page.getByText('Use version 1 JSON with at most 50 commands.', { exact: true }).waitFor();
  assert.equal(await editor.inputValue(), 'window.staleDraftExecuted=true; return "old";');
  await page.locator('.actions-panel input[type=file]').setInputFiles({
    name: 'replacement.json',
    mimeType: 'application/json',
    buffer: Buffer.from(
      JSON.stringify({
        version: 1,
        commands: [{ id: savedId, label: 'Replacement action', code: 'window.replacementExecuted=true; return 99;' }],
      }),
    ),
  });
  // The saved command keeps its id, so its option exists before the import replaces it: wait for the import itself.
  await page.getByText('Imported 1 commands. Nothing was executed.', { exact: true }).waitFor();
  await page.getByRole('combobox', { name: 'Saved custom commands', exact: true }).selectOption(savedId);
  assert.equal(await editor.inputValue(), 'window.replacementExecuted=true; return 99;');
  assert.equal(await page.evaluate(() => Boolean(window.replacementExecuted)), false);
  await page.getByRole('button', { name: 'Run command', exact: true }).click();
  await page.waitForFunction(() => window.replacementExecuted === true);
  assert.equal(await page.evaluate(() => Boolean(window.staleDraftExecuted)), false);
  await page.locator('.actions-panel input[type=file]').setInputFiles({
    name: 'commands.json',
    mimeType: 'application/json',
    buffer: Buffer.from(
      JSON.stringify({
        version: 1,
        commands: [{ id: 'imported', label: 'Imported action', code: 'window.importExecuted=true; return 42;' }],
      }),
    ),
  });
  await page.getByText('Imported 1 commands. Nothing was executed.', { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => Boolean(window.importExecuted)), false);
  await page.getByRole('combobox', { name: 'Saved custom commands', exact: true }).selectOption('imported');
  await page.getByRole('button', { name: 'Run command', exact: true }).click();
  await page.waitForFunction(() => window.importExecuted === true);
  await page.evaluate(() => document.getElementById('paqvilo-panel').__paqModelInspector.dispose());
  assert.equal(await page.locator('#paqvilo-panel').count(), 0);
  assert.deepEqual(errors, []);
});

test('Run sits on the action row, turns into Reset while its page change is in place, and the result stays under the row', async (t) => {
  const { page, update, errors } = await fixture(t);
  const actions = [
    ...update.actions,
    {
      id: 'form:show-logical-names',
      label: 'Logical names',
      group: 'Inspect',
      description: 'Show names.',
      inputs: [],
      undo: { id: 'form:clear-logical-names' },
    },
    {
      id: 'form:clear-logical-names',
      label: 'Clear logical names',
      group: 'Inspect',
      description: 'Remove labels added by this session.',
      inputs: [],
    },
    { id: 'form:record-id', label: 'Record ID', group: 'Inspect', description: 'Saved record GUID.', inputs: [] },
  ];
  await page.evaluate(modelDrivenActionsUi, {
    ...update,
    actions,
    availability: actions.map((action) => ({
      id: action.id,
      available: !['open', 'form:record-id'].includes(action.id),
      reason: action.id === 'form:record-id' ? 'Save the record first; this form has no saved record yet.' : 'No.',
    })),
  });
  await page.getByRole('tab', { name: 'Actions', exact: true }).click();
  // Unavailable actions are gathered in one collapsed group instead of mixing with what works on this page.
  assert.equal(await page.locator('.actions-unavailable > summary').isVisible(), true);
  assert.equal(await page.locator('.actions-unavailable > summary .n').textContent(), '2');
  assert.equal(await page.getByRole('button', { name: 'Run Record ID', exact: true }).isVisible(), false);
  // The undo of Logical names is its row's Reset, not a row of its own.
  assert.equal(await page.getByText('Clear logical names', { exact: true }).count(), 0);
  // The row is the panel's row: name and description in .main, Run and the icon buttons in .acts, on one line.
  const row = await page.locator('#paqvilo-panel').evaluate((host) => {
    const item = [...host.shadowRoot.querySelectorAll('.actions-item')].find((node) =>
      node.textContent.startsWith('Logical names'),
    );
    const top = (selector) => Math.round(item.querySelector(selector).getBoundingClientRect().top);
    return {
      classes: [...item.classList].includes('row'),
      main: item.querySelector('.main .name').textContent + ' | ' + item.querySelector('.main .sub').textContent,
      acts: [...item.querySelectorAll('.acts > button')].map(
        (node) => `${node.className}:${node.getAttribute('aria-label')}`,
      ),
      oneLine: Math.abs(top('.acts') - top('.main')) < 12,
    };
  });
  assert.deepEqual(row, {
    classes: true,
    main: 'Logical names | Show names.',
    acts: ['btn sec actions-run:Run Logical names', 'ib:Favorite Logical names', 'ib:Hide Logical names'],
    oneLine: true,
  });
  await page.getByRole('button', { name: 'Run Logical names', exact: true }).click();
  await page.getByRole('cell', { name: 'PRIVATE_NATIVE_VALUE', exact: true }).waitFor();
  assert.equal(
    await page
      .locator('.actions-item + .actions-inline .actions-result')
      .getByRole('cell', { name: 'PRIVATE_NATIVE_VALUE', exact: true })
      .count(),
    1,
    'the result appears under the action that produced it',
  );
  // No second name, description, result heading, card background or bare "Completed." line.
  assert.equal(await page.locator('.actions-inline h3').count(), 0);
  assert.equal(await page.getByText('Show names.', { exact: true }).count(), 1);
  assert.equal(await page.locator('.actions-status').textContent(), '');
  assert.equal(await page.locator('.actions-panel h2').count(), 0, 'the Actions tab names the view');
  assert.equal(
    await page.locator('.actions-inline').evaluate((node) => getComputedStyle(node).backgroundColor),
    'rgba(0, 0, 0, 0)',
  );
  const reset = page.getByRole('button', { name: 'Reset Logical names', exact: true });
  assert.equal(await reset.getAttribute('title'), 'Remove labels added by this session.');
  await reset.click();
  await page.waitForFunction(() => window.uiRequests.at(-1)?.action === 'form:clear-logical-names');
  await page.locator('.actions-status').getByText('Undone.', { exact: true }).waitFor();
  assert.equal(await page.locator('.actions-result').isVisible(), false, 'a successful Reset closes the result');
  assert.equal(
    await page.locator('#paqvilo-panel').evaluate((host) => host.shadowRoot.activeElement?.getAttribute('aria-label')),
    'Run Logical names',
    'Reset turns back into Run, which keeps the focus',
  );
  assert.deepEqual(
    await page.evaluate(() => JSON.parse(localStorage.getItem('paqvilo.modelActions.labels.v1')).recent),
    ['Logical names'],
    'a Reset is not a Recent choice',
  );
  // A result without a page change offers Close, which only hides it, and Run stays Run.
  await page.getByRole('button', { name: 'Run Read values', exact: true }).click();
  await page.getByRole('cell', { name: 'PRIVATE_NATIVE_VALUE', exact: true }).waitFor();
  await page.getByRole('button', { name: 'Close result', exact: true }).click();
  assert.equal(await page.locator('.actions-result').isVisible(), false);
  assert.equal(await page.locator('.actions-status').textContent(), '');
  assert.equal(await page.getByRole('button', { name: 'Run Read values', exact: true }).count(), 1);
  await page.locator('.actions-unavailable > summary').click();
  assert.equal(await page.getByRole('button', { name: 'Run Record ID', exact: true }).isDisabled(), true);
  assert.deepEqual(errors, []);
});

test('Reset follows the page changes the runner reports, also ones made before the panel was drawn', async (t) => {
  const { page, update, errors } = await fixture(t);
  const actions = MODEL_DRIVEN_ACTIONS.filter((action) =>
    ['form:show-logical-names', 'form:clear-logical-names'].includes(action.id),
  );
  // The runner's session state, as a run left it: labels still on the form.
  await page.evaluate(() => {
    const host = document.getElementById('paqvilo-panel');
    host.__paqModelActionState = {
      token: 'invented-token',
      labels: ['label'],
      active: () => ({ 'form:show-logical-names': host.__paqModelActionState.labels.length > 0 }),
    };
  });
  await page.evaluate(modelDrivenActionsUi, {
    ...update,
    actions,
    availability: actions.map((action) => ({ id: action.id, available: true })),
  });
  await page.getByRole('tab', { name: 'Actions', exact: true }).click();
  // Clearing the labels empties the runner's list, as the runner does.
  await page.evaluate(() => {
    const run = window.__paqviloModelAction;
    window.__paqviloModelAction = (request) => {
      if (request.action === 'form:clear-logical-names')
        document.getElementById('paqvilo-panel').__paqModelActionState.labels = [];
      return run(request);
    };
  });
  await page.getByRole('button', { name: 'Reset Logical names', exact: true }).click();
  await page.waitForFunction(() => window.uiRequests.at(-1)?.action === 'form:clear-logical-names');
  await page.getByRole('button', { name: 'Run Logical names', exact: true }).waitFor();
  assert.deepEqual(errors, []);
});

test('the autosave guard runs with the guard on and resets with it off, without asking for the switch', async (t) => {
  const { page, update, errors } = await fixture(t);
  const guard = MODEL_DRIVEN_ACTIONS.find((action) => action.id === 'form:toggle-autosave');
  const actions = [...update.actions, guard];
  await page.evaluate(modelDrivenActionsUi, {
    ...update,
    actions,
    availability: actions.map((action) => ({ id: action.id, available: action.id !== 'open' })),
  });
  await page.getByRole('tab', { name: 'Actions', exact: true }).click();
  await page.getByRole('button', { name: 'Run Autosave guard', exact: true }).click();
  await page.getByRole('cell', { name: 'PRIVATE_NATIVE_VALUE', exact: true }).waitFor();
  assert.deepEqual((await page.evaluate(() => window.uiRequests.at(-1))).params, { enabled: true });
  assert.equal(await page.getByRole('checkbox').count(), 0, 'Run and Reset are the switch');
  const reset = page.getByRole('button', { name: 'Reset Autosave guard', exact: true });
  assert.equal(await reset.getAttribute('title'), 'Remove autosave guard');
  await reset.click();
  await page.locator('.actions-status').getByText('Undone.', { exact: true }).waitFor();
  const undo = await page.evaluate(() => window.uiRequests.at(-1));
  assert.equal(undo.action, 'form:toggle-autosave');
  assert.deepEqual(undo.params, { enabled: false });
  assert.equal(await page.locator('.actions-result').isVisible(), false);
  await page.getByRole('button', { name: 'Run Autosave guard', exact: true }).waitFor();
  assert.deepEqual(errors, []);
});

test('the side pane resets through its declared undo, which is not listed on its own', async (t) => {
  const { page, update, errors } = await fixture(t);
  const actions = [
    ...update.actions,
    ...MODEL_DRIVEN_ACTIONS.filter((action) =>
      ['navigation:pin-to-side-panel', 'navigation:close-side-panes'].includes(action.id),
    ),
  ];
  await page.evaluate(modelDrivenActionsUi, {
    ...update,
    actions,
    availability: actions.map((action) => ({ id: action.id, available: action.id !== 'open' })),
  });
  await page.getByRole('tab', { name: 'Actions', exact: true }).click();
  assert.equal(await page.getByText('Close pinned side panes', { exact: true }).count(), 0);
  await page.getByRole('button', { name: 'Run Pin to side pane', exact: true }).click();
  await page.getByRole('cell', { name: 'PRIVATE_NATIVE_VALUE', exact: true }).waitFor();
  await page.getByRole('button', { name: 'Reset Pin to side pane', exact: true }).click();
  await page.locator('.actions-status').getByText('Undone.', { exact: true }).waitFor();
  assert.equal((await page.evaluate(() => window.uiRequests.at(-1))).action, 'navigation:close-side-panes');
  assert.equal(await page.locator('.actions-result').isVisible(), false);
  assert.deepEqual(errors, []);
});

test('hidden actions leave the list and come back from the Hidden filter, remembered like favorites', async (t) => {
  const { page, update, errors } = await fixture(t);
  await page.getByRole('tab', { name: 'Actions', exact: true }).click();
  assert.equal(await page.locator('[data-filter=hidden]').isVisible(), false, 'no Hidden filter while none is hidden');
  const hide = page.getByRole('button', { name: 'Hide Read values', exact: true });
  assert.equal(await hide.getAttribute('title'), 'Hide this action from the list');
  await hide.click();
  assert.equal(await page.getByRole('button', { name: 'Run Read values', exact: true }).count(), 0);
  assert.deepEqual(
    await page.evaluate(() => JSON.parse(localStorage.getItem('paqvilo.modelActions.labels.v1')).hidden),
    ['Read values'],
  );
  // A redrawn panel keeps the choice.
  await page.evaluate(() => document.getElementById('paqvilo-panel').__paqModelActions.dispose());
  await page.evaluate(modelDrivenActionsUi, update);
  await page.getByRole('tab', { name: 'Actions', exact: true }).click();
  assert.equal(await page.getByRole('button', { name: 'Run Read values', exact: true }).count(), 0);
  await page.getByRole('button', { name: 'Hidden 1', exact: true }).click();
  assert.equal(await page.getByRole('button', { name: 'Run Read values', exact: true }).count(), 1);
  await page.getByRole('button', { name: 'Show Read values', exact: true }).click();
  // With nothing hidden any more the list is All again, and the focus stays on the action's eye button.
  assert.equal(await page.locator('[data-filter=all]').getAttribute('aria-pressed'), 'true');
  assert.equal(await page.locator('[data-filter=hidden]').isVisible(), false);
  assert.equal(await page.getByRole('button', { name: 'Run Read values', exact: true }).count(), 1);
  assert.equal(
    await page.locator('#paqvilo-panel').evaluate((host) => host.shadowRoot.activeElement?.getAttribute('aria-label')),
    'Hide Read values',
  );
  assert.deepEqual(errors, []);
});

test('a result stays in the view that ran it and does not follow to Identity or Custom', async (t) => {
  const { page, errors } = await fixture(t);
  await page.getByRole('tab', { name: 'Actions', exact: true }).click();
  await page.getByRole('button', { name: 'Run Read values', exact: true }).click();
  await page.getByRole('cell', { name: 'PRIVATE_NATIVE_VALUE', exact: true }).waitFor();
  const views = page.locator('#paqvilo-panel').getByRole('button', { name: 'Custom', exact: true });
  await views.click();
  assert.equal(
    await page.locator('.actions-result').isVisible(),
    false,
    'the Custom view does not show the Actions result',
  );
  assert.equal(await page.locator('.actions-status').isVisible(), false);
  await page.locator('.actions-tabs').getByRole('button', { name: 'Built-in', exact: true }).click();
  assert.equal(await page.getByRole('cell', { name: 'PRIVATE_NATIVE_VALUE', exact: true }).isVisible(), true);
  assert.deepEqual(errors, []);
});

test('a result scrolls fully into view in the panel and leaves the focus in a field the user is typing in', async (t) => {
  const { page, update, errors } = await fixture(t);
  await page.setViewportSize({ width: 1440, height: 600 });
  const ids = new Set(update.actions.map((action) => action.id)),
    actions = [...update.actions, ...MODEL_DRIVEN_ACTIONS.filter((action) => !ids.has(action.id))];
  await page.evaluate(modelDrivenActionsUi, {
    ...update,
    actions,
    availability: actions.map((action) => ({ id: action.id, available: true })),
  });
  // Results arrive when the test hands them over, as a slow app answers.
  await page.evaluate(() => {
    window.held = [];
    window.__paqviloModelAction = async (request) => {
      window.held.push(request);
      return { accepted: true, requestId: request.requestId };
    };
  });
  const answer = (index, result) =>
    page.evaluate(
      ([index, result]) =>
        document
          .getElementById('paqvilo-panel')
          .__paqModelActions.receive(window.held[index].requestId, { status: 'ok', ...result }),
      [index, result],
    );
  await page.getByRole('tab', { name: 'Actions', exact: true }).click();
  // The last action of the list: its result opens at the bottom of the panel, and its result is taller than the panel.
  await page.getByRole('button', { name: 'Run Reset diagnostics', exact: true }).click();
  await page.waitForFunction(() => window.held.length === 1);
  await answer(0, {
    title: 'Invented result',
    message: Array.from({ length: 60 }, (_, index) => `Invented line ${index + 1}`).join('\n'),
  });
  await page.locator('.actions-result p').filter({ hasText: 'Invented line 60' }).waitFor();
  const placement = await page.evaluate(() => {
    const results = document.getElementById('paqvilo-panel').shadowRoot.querySelector('.actions-result');
    let box = results.parentElement;
    while (box && !(box.scrollHeight > box.clientHeight && /auto|scroll/.test(getComputedStyle(box).overflowY)))
      box = box.parentElement;
    const outer = box.getBoundingClientRect(),
      own = results.getBoundingClientRect();
    return {
      // The result starts at the top of the scrolled panel, so its message reads from the start.
      top: Math.abs(own.top - outer.top) < 1,
      focus: results.getRootNode().activeElement?.tagName,
      page: scrollY,
    };
  });
  assert.deepEqual(placement, { top: true, focus: 'SECTION', page: 0 }, 'the result shows from its start, focused');
  // A result that arrives while the user types in the search keeps the focus and the caret in the search.
  await page.getByRole('button', { name: 'Close result', exact: true }).click();
  await page.getByRole('button', { name: 'Run Reset diagnostics', exact: true }).click();
  await page.waitForFunction(() => window.held.length === 2);
  const search = page.getByRole('searchbox', { name: 'Find actions', exact: true });
  await search.click();
  await page.keyboard.type('Rese');
  await answer(1, { title: 'Late result', message: 'Done.' });
  await page.locator('.actions-result').getByText('Done.', { exact: true }).waitFor();
  await page.keyboard.type('t');
  assert.equal(await search.inputValue(), 'Reset');
  assert.equal(
    await page.locator('#paqvilo-panel').evaluate((node) => node.shadowRoot.activeElement?.getAttribute('aria-label')),
    'Find actions',
  );
  assert.deepEqual(errors, []);
});

const active = (page) =>
  page.locator('#paqvilo-panel').evaluate((host) => {
    const node = host.shadowRoot.activeElement;
    return node ? node.getAttribute('aria-label') || node.textContent : null;
  });

for (const localSimulation of [false, true]) {
  test(`Actions keep ${localSimulation ? 'Mirage' : 'online'} availability reasons readable and searchable at 320px`, async (t) => {
    const { page, update, errors } = await fixture(t, localSimulation);
    await page.setViewportSize({ width: 320, height: 568 });
    const availability = await page.evaluate(modelDrivenActionAvailability, {
      origin: update.origin,
      localSimulation,
      actions: MODEL_DRIVEN_ACTIONS,
    });
    await page.evaluate(modelDrivenActionsUi, { ...update, actions: MODEL_DRIVEN_ACTIONS, availability });
    await page.getByRole('tab', { name: 'Actions', exact: true }).click();
    await page.locator('.actions-unavailable > summary').click();
    await capture(page, localSimulation ? 'actions-local-reasons' : 'actions-online-reasons');
    const clipped = await page
      .locator('.actions-item .name > span,.actions-item .sub')
      .evaluateAll((nodes) =>
        nodes.filter((node) => node.scrollWidth > node.clientWidth + 1).map((node) => node.textContent),
      );
    assert.deepEqual(clipped, []);
    const form = page.getByRole('group', { name: 'Actions that require a record form' });
    assert.equal(await form.getByRole('heading', { name: /Open a record form/ }).count(), 1);
    assert.equal(await form.getByRole('button', { name: 'Run Logical names' }).isDisabled(), true);
    assert.equal(await form.getByRole('button', { name: 'Run Changed fields' }).isDisabled(), true);
    const search = page.getByRole('searchbox', { name: 'Find actions' });
    await search.fill(localSimulation ? ' local simulation ' : ' environment ID ');
    const run = page.getByRole('button', { name: 'Run Environment administration', exact: true });
    assert.equal(await run.isVisible(), true);
    assert.equal(await run.isDisabled(), true);
    await search.fill('no matching entry');
    assert.match(await page.locator('.actions-list [role=status]').textContent(), /clear/i);
    await search.fill('');
    await page.locator('.actions-toolbar [data-filter=favorites]').click();
    assert.match(await page.locator('.actions-list [role=status]').textContent(), /star/i);
    assert.deepEqual(errors, []);
  });
}

test('Availability updates preserve the focused control and describe input formats separately from names', async (t) => {
  const { page, update, errors } = await fixture(t);
  await page.getByRole('tab', { name: 'Actions', exact: true }).click();
  const run = page.getByRole('button', { name: 'Run Open by ID', exact: true });
  await run.focus();
  await page.evaluate(modelDrivenActionsUi, update);
  assert.equal(await active(page), 'Run Open by ID');
  await run.press('Enter');
  const record = page.getByRole('textbox', { name: 'Record ID', exact: true });
  assert.equal(await record.evaluate((node) => node.ariaDescribedByElements[0].checkVisibility()), true);
  await page.getByRole('button', { name: 'Custom', exact: true }).click();
  await page.evaluate(modelDrivenActionsUi, update);
  assert.equal(await active(page), 'Custom');
  await page.setViewportSize({ width: 320, height: 568 });
  await capture(page, 'custom-mobile');
  assert.deepEqual(errors, []);
});

test('Keyboard navigation skips folded and unavailable actions and never runs a command on focus', async (t) => {
  const { page, update, errors } = await fixture(t);
  await page.setViewportSize({ width: 320, height: 568 });
  await page.evaluate(modelDrivenActionsUi, {
    ...update,
    actions: MODEL_DRIVEN_ACTIONS,
    availability: MODEL_DRIVEN_ACTIONS.map(({ id }) => ({ id, available: id !== 'debugging:clear-flags' })),
  });
  await page.getByRole('tab', { name: 'Actions', exact: true }).click();
  await page.locator('.actions-group summary').first().click();
  const search = page.getByRole('searchbox', { name: 'Find actions' });
  await page.keyboard.press('/');
  assert.equal(await active(page), 'Find actions');
  await search.press('ArrowUp');
  assert.equal(await active(page), 'Run Dark theme');
  await page.keyboard.press('ArrowDown');
  assert.equal(await active(page), 'Find actions');
  await page.keyboard.press('ArrowDown');
  assert.equal(await active(page), 'Run Form overrides');
  await page.keyboard.press('ArrowUp');
  assert.equal(await active(page), 'Find actions');
  await search.fill('record id');
  assert.match(await page.locator('.actions-panel .sr[role=status]').textContent(), /1 available, 0 unavailable/);
  await search.press('ArrowDown');
  assert.equal(await active(page), 'Run Record ID');
  assert.equal(await page.evaluate(() => window.uiRequests.length), 0);
  await page.keyboard.press('Enter');
  const filter = page.getByRole('searchbox', { name: 'Filter results' });
  await filter.fill('PRIVATE');
  await filter.press('Escape');
  assert.equal(await active(page), 'Filter results');
  assert.equal(await filter.inputValue(), '');
  assert.equal(await page.locator('.actions-table-wrap tbody tr:visible').count(), 2);
  await search.press('Escape');
  assert.equal(await search.inputValue(), '');
  assert.equal(await page.locator('.actions-result').isVisible(), true);
  assert.equal(await page.evaluate(() => window.uiRequests.length), 1);
  assert.deepEqual(errors, []);
});

test('a matching display name cannot attach a user choice to a different directory ID', async (t) => {
  const { page, errors } = await fixture(t, true);
  await page.evaluate(() => {
    window.__paqviloModelAction = async ({ requestId }) => {
      document.getElementById('paqvilo-panel').__paqModelActions.receive(requestId, {
        status: 'ok',
        users: [{ label: 'Example user', objectId: 'first' }],
        columns: ['Name', 'Domain', 'User ID', 'Directory object ID'],
        rows: [['Example user', 'example', 'row-id', 'second']],
      });
      return { accepted: true };
    };
  });
  await page.getByRole('tab', { name: 'Actions', exact: true }).click();
  await page.getByRole('button', { name: 'Identity', exact: true }).click();
  await page.getByRole('button', { name: 'Run Find directory users' }).click();
  const row = page.locator('.actions-result tbody tr');
  assert.match(await row.innerText(), /second/);
  assert.equal(await row.getByRole('button').count(), 0);
  assert.equal(await page.locator('.actions-users').getByRole('button', { name: 'Example user' }).count(), 1);
  assert.equal(await page.getByRole('button', { name: 'Start acting as selected user' }).count(), 0);
  assert.deepEqual(errors, []);
});

test('Local filtering of 100 returned users requires no new requests or implicit identity change', async (t) => {
  const { page, errors } = await fixture(t, true);
  await page.setViewportSize({ width: 320, height: 568 });
  await page.evaluate(() => {
    window.__paqviloModelAction = async (request) => {
      window.uiRequests.push(request);
      const users = Array.from({ length: request.params.query ? 0 : 100 }, (_, index) => ({
        label: 'Invented person',
        domain: 'example' + (index + 1),
        id: 'user' + index,
        objectId: 'object' + index,
      }));
      document.getElementById('paqvilo-panel').__paqModelActions.receive(request.requestId, {
        status: 'ok',
        users,
        columns: ['Name', 'Domain', 'User ID', 'Directory object ID'],
        rows: users.map((user) => [user.label, user.domain, user.id, user.objectId]),
      });
      return { accepted: true };
    };
  });
  await page.getByRole('tab', { name: 'Actions', exact: true }).click();
  await page.getByRole('button', { name: 'Identity', exact: true }).click();
  await page.getByRole('button', { name: 'Run Find directory users' }).click();
  const filter = page.getByRole('searchbox', { name: 'Filter returned users' });
  assert.equal(await filter.isVisible(), true);
  assert.equal(await page.locator('.actions-result input[type=search]').count(), 1);
  await filter.fill('missing');
  assert.match(await page.locator('.actions-status').textContent(), /0 of 100/);
  await filter.press('Escape');
  assert.equal(await page.locator('.actions-result tbody button:visible').count(), 100);
  await filter.fill(' EXAMPLE100 ');
  assert.equal(await page.locator('.actions-result tbody button:visible').count(), 1);
  assert.match(await page.locator('.actions-status').textContent(), /1 of 100/);
  await filter.press('ArrowDown');
  assert.equal(await active(page), 'Invented person (example100)');
  await page.keyboard.press('Enter');
  assert.equal(await active(page), 'Selected user: Invented person (example100)');
  assert.equal(await page.evaluate(() => window.uiRequests.length), 1);
  await page.getByRole('textbox', { name: 'Directory search' }).fill('missing');
  await page.getByRole('button', { name: 'Run Find directory users' }).click();
  assert.equal(await page.getByText(/No enabled users matched/).isVisible(), true);
  assert.equal(await page.getByRole('button', { name: 'Start acting as selected user' }).count(), 0);
  assert.equal(await page.evaluate(() => window.uiRequests.length), 2);
  assert.deepEqual(errors, []);
});

test('Escape while waiting keeps focus on Stop waiting and the eventual result under its action', async (t) => {
  const { page, errors } = await fixture(t);
  await page.evaluate(() => {
    window.__paqviloModelAction = async (request) => {
      window.uiRequests.push(request);
      return { accepted: true };
    };
  });
  await page.getByRole('tab', { name: 'Actions', exact: true }).click();
  await page.getByRole('button', { name: 'Run Read values' }).click();
  assert.equal(await active(page), 'Stop waiting');
  await page.keyboard.press('Escape');
  assert.equal(await active(page), 'Stop waiting');
  await page.evaluate(() => {
    document.getElementById('paqvilo-panel').__paqModelActions.receive(window.uiRequests[0].requestId, {
      status: 'ok',
      message: 'Finished reading.',
    });
  });
  const card = page.locator('.actions-item:has([data-action=read]) + .actions-inline');
  assert.equal(await card.getByText('Finished reading.').isVisible(), true);
  assert.equal(await active(page), 'Action results');
  assert.equal(await page.evaluate(() => window.uiRequests.length), 1);
  assert.deepEqual(errors, []);
});

test('Filtering a running action keeps Stop waiting reachable and its result on the original row', async (t) => {
  const { page, errors } = await fixture(t);
  await page.evaluate(() => {
    window.__paqviloModelAction = async (request) => {
      window.pendingId = request.requestId;
      return { accepted: true };
    };
  });
  await page.getByRole('tab', { name: 'Actions', exact: true }).click();
  await page.getByRole('button', { name: 'Run Read values', exact: true }).click();
  const search = page.getByRole('searchbox', { name: 'Find actions' });
  await search.fill('Open by ID');
  const stop = page.getByRole('button', { name: 'Stop waiting', exact: true });
  assert.equal(await stop.isVisible(), true);
  assert.equal(await page.locator('.actions-select[data-action=open-id]').isDisabled(), true);
  await page.evaluate(() => {
    document.getElementById('paqvilo-panel').__paqModelActions.receive(window.pendingId, {
      status: 'ok',
      message: 'Read is complete.',
    });
  });
  assert.equal(await stop.isVisible(), false);
  assert.equal(await page.getByText('Read is complete.').isVisible(), false);
  assert.equal(await active(page), 'Find actions');
  await search.fill('');
  assert.equal(
    await page
      .locator('.actions-item:has([data-action=read]) + .actions-inline')
      .getByText('Read is complete.')
      .isVisible(),
    true,
  );
  assert.deepEqual(errors, []);
});

test('Actions keep one reachable identity control and focus the selected user before Start', async (t) => {
  const { page, errors } = await fixture(t);
  await page.setViewportSize({ width: 320, height: 520 });
  await page.getByRole('tab', { name: 'Actions', exact: true }).click();
  await page.getByRole('button', { name: 'Identity', exact: true }).click();
  await page.getByRole('button', { name: 'Run Find directory users' }).click();
  await page.getByRole('button', { name: 'Invented user' }).press('Enter');
  assert.equal(await active(page), 'Selected user: Invented user');
  await page.getByRole('button', { name: 'Start acting as selected user' }).click();
  await page.locator('.actions-bar-identity').waitFor();
  const stop = page.getByRole('button', { name: /^Stop/ });
  assert.equal(await stop.count(), 1);
  await capture(page, 'identity-short');
  const top = await stop.evaluate((node) => node.getBoundingClientRect().top);
  assert.ok(top >= 0, `Stop is outside the viewport at ${top}px`);
  await page.keyboard.press('Alt+Shift+P');
  assert.equal(await stop.isVisible(), true);
  await stop.click();
  await page.locator('.actions-bar-identity').waitFor({ state: 'hidden' });
  assert.deepEqual(errors, []);
});

test('Identity keeps the chosen account visible when names match and a page change clears the picker', async (t) => {
  const { page, errors } = await fixture(t, false, true);
  await page.setViewportSize({ width: 320, height: 568 });
  await page.evaluate(() => {
    window.__paqviloModelAction = async ({ requestId }) => {
      const users = ['first', 'second'].map((domain) => ({
        label: 'Invented user',
        domain,
        objectId: 'object-' + domain,
      }));
      document.getElementById('paqvilo-panel').__paqModelActions.receive(requestId, {
        status: 'ok',
        users,
        columns: ['Name', 'Domain', 'User ID', 'Directory object ID'],
        rows: users.map((user) => [user.label, user.domain, 'user-' + user.domain, user.objectId]),
      });
      return { accepted: true };
    };
  });
  await page.getByRole('tab', { name: 'Actions', exact: true }).tap();
  await page.getByRole('button', { name: 'Identity', exact: true }).tap();
  await page.getByRole('button', { name: 'Run Find directory users' }).tap();
  await page.getByRole('button', { name: 'Invented user (second)' }).tap();
  await page.getByRole('button', { name: 'Start acting as selected user' }).tap();
  const banner = page.locator('.actions-bar-identity');
  await banner.waitFor();
  await page.evaluate(() => document.getElementById('paqvilo-panel').__paqModelActions.contextChanged());
  await capture(page, 'identity-account');
  assert.equal(await page.evaluate(() => window.uiRequests[0].objectId), 'object-second');
  assert.equal(await banner.locator('span').textContent(), 'Acting as Invented user (second)');
  assert.match(await page.locator('.actions-panel').innerText(), /Acting as Invented user \(second\)/);
  assert.equal(await page.evaluate(() => JSON.stringify({ ...localStorage }).includes('second')), false);
  await banner.getByRole('button', { name: 'Stop', exact: true }).tap();
  assert.equal(await banner.isVisible(), false);
  assert.doesNotMatch(await page.locator('.actions-panel').innerText(), /second/);
  assert.deepEqual(errors, []);
});

test('Custom identifies a delayed result after changing commands without stealing the new draft', async (t) => {
  const { page, errors } = await fixture(t, true);
  await page.setViewportSize({ width: 320, height: 568 });
  await page.getByRole('tab', { name: 'Actions', exact: true }).click();
  await page.getByRole('button', { name: 'Custom', exact: true }).click();
  await page.getByLabel('Command label').fill('Read original');
  const code = page.getByLabel('Command JavaScript');
  await code.fill('return new Promise(resolve => { window.finishRead = resolve; });');
  await page.getByRole('button', { name: 'Save command' }).click();
  await waitForCommandSave(page);
  await page.getByRole('button', { name: 'Run command' }).press('Enter');
  await page.waitForFunction(() => typeof window.finishRead === 'function');
  await page.getByLabel('Saved custom commands').selectOption('');
  await page.getByLabel('Command label').fill('Read next');
  await code.fill('return 2');
  const checkEditorVisible = async () => {
    const bounds = await code.evaluate((node) => {
      const editor = node.getBoundingClientRect(),
        body = node.closest('.body').getBoundingClientRect();
      return { top: editor.top, bottom: editor.bottom, min: body.top, max: body.bottom };
    });
    assert.ok(bounds.top >= bounds.min && bounds.bottom <= bounds.max, JSON.stringify(bounds));
  };
  await checkEditorVisible();
  const response = 'First response'.repeat(200);
  await page.evaluate((text) => window.finishRead(text), response);
  const result = page.locator('.actions-result');
  await result.getByText(response, { exact: true }).waitFor();
  await capture(page, 'custom-delayed');
  assert.match(await result.locator('h3').textContent(), /Read original/);
  assert.equal(await active(page), 'Command JavaScript');
  assert.equal(await code.inputValue(), 'return 2');
  await checkEditorVisible();
  await page.keyboard.type('0');
  assert.equal(await code.inputValue(), 'return 20');
  await result.getByRole('button', { name: 'Close result' }).click();
  assert.equal(await result.isVisible(), false);
  assert.deepEqual(errors, []);
});

test('Custom rejects whitespace JavaScript at the editor before Run or Save', async (t) => {
  const { page, update, errors } = await fixture(t);
  await page.getByRole('tab', { name: 'Actions', exact: true }).click();
  await page.getByRole('button', { name: 'Custom', exact: true }).click();
  await page.getByLabel('Command label').fill('Read first');
  const code = page.getByLabel('Command JavaScript');
  await code.fill('  \n  ');
  await page.evaluate(modelDrivenActionsUi, update);
  await page.getByRole('button', { name: 'Run command' }).press('Enter');
  await capture(page, 'custom-whitespace');
  assert.equal(await active(page), 'Command JavaScript');
  assert.match(await code.evaluate((node) => node.validationMessage), /JavaScript/);
  assert.equal(await page.getByText(/Reconnect Lense/).count(), 0);
  await page.getByRole('button', { name: 'Save command' }).click();
  assert.equal(await page.evaluate(() => localStorage.getItem('paqvilo.modelActions.commands.v1')), null);
  await code.fill(' return 1; ');
  await page.getByRole('button', { name: 'Save command' }).click();
  await waitForCommandSave(page);
  assert.equal(await page.getByText('Command saved in this browser.').isVisible(), true);
  assert.deepEqual(errors, []);
});

test('Custom marks edits absent from exports and Escape disarms Delete in place on touch screens', async (t) => {
  const { page, update, errors } = await fixture(t, false, true);
  await page.setViewportSize({ width: 320, height: 568 });
  await page.getByRole('tab', { name: 'Actions', exact: true }).tap();
  await page.getByRole('button', { name: 'Custom', exact: true }).tap();
  await page.getByLabel('Command label').fill('Read current');
  const code = page.getByLabel('Command JavaScript');
  await code.fill('return 1');
  await page.getByRole('button', { name: 'Save command' }).tap();
  await waitForCommandSave(page);
  await code.fill('return 2');
  await page.evaluate(modelDrivenActionsUi, update);
  await capture(page, 'custom-draft');
  const feedback = page.locator('.actions-draft-status');
  assert.match(await feedback.innerText(), /unsaved/i);
  assert.doesNotMatch(await page.locator('.actions-command-status').innerText(), /Command saved/);
  const downloaded = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Export JSON' }).tap();
  const exported = JSON.parse(await fs.readFile(await (await downloaded).path(), 'utf8'));
  assert.equal(exported.commands[0].code, 'return 1');
  const remove = page.getByRole('button', { name: 'Delete command' });
  await remove.tap();
  assert.equal(await active(page), 'Confirm delete');
  await page.keyboard.press('Escape');
  assert.equal(await active(page), 'Delete command');
  assert.doesNotMatch(await page.locator('.actions-command-status').innerText(), /Confirm delete/);
  assert.equal(await code.inputValue(), 'return 2');
  await code.fill('return 1');
  assert.doesNotMatch(await feedback.innerText(), /unsaved/i);
  assert.deepEqual(errors, []);
});

test('Custom command storage failures are visible after a built-in result, with drafts and navigation intact', async (t) => {
  const { page, errors } = await fixture(t);
  await page.getByRole('tab', { name: 'Actions', exact: true }).click();
  await page.getByRole('button', { name: 'Run Read values', exact: true }).click();
  await page.getByRole('button', { name: 'Custom', exact: true }).click();
  const label = page.getByLabel('Command label');
  const save = page.getByRole('button', { name: 'Save command' });
  const chooser = page.getByLabel('Saved custom commands');
  await label.fill('Test command');
  await page.getByLabel('Command JavaScript').fill('return 1');
  await page.evaluate(() => {
    Storage.prototype.setItem = () => {
      throw new Error('storage full');
    };
  });
  await save.press('Enter');
  await page.getByText(/Browser storage is unavailable/).waitFor();
  assert.equal(await page.getByText(/Browser storage is unavailable/).isVisible(), true);
  assert.equal(await active(page), 'Save command');
  await chooser.selectOption('');
  assert.equal(await active(page), 'Saved custom commands');
  assert.equal(await label.inputValue(), '');
  await chooser.selectOption({ label: 'Test command' });
  assert.equal(await label.inputValue(), 'Test command');
  const downloaded = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Export JSON' }).click();
  const exported = JSON.parse(await fs.readFile(await (await downloaded).path(), 'utf8'));
  assert.deepEqual(
    exported.commands.map(({ label, code }) => [label, code]),
    [['Test command', 'return 1']],
  );
  assert.deepEqual(errors, []);
});

// @test-kind contract: Paqvilo's own Actions panel design: redraws keep the focus, Close folds the card and Esc still reaches the panel.
test('opening inputs, starring and closing a result keep the focus in the panel, and Esc still folds the card', async (t) => {
  const { page, errors } = await fixture(t);
  await page.getByRole('tab', { name: 'Actions', exact: true }).click();
  // The row toggle opens the inputs and keeps the focus on the redrawn toggle, so Esc reaches the panel.
  const toggle = page.locator('.actions-select[data-action=open-id]');
  await toggle.click();
  assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
  assert.equal(await toggle.evaluate((node) => node.getRootNode().activeElement === node), true);
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('.actions-inline').count(), 0);
  assert.equal(await active(page), 'Run Open by ID');
  // Starring redraws the list; the focus stays on the star.
  await page.getByRole('button', { name: 'Favorite Read values', exact: true }).click();
  assert.equal(await active(page), 'Favorite Read values');
  // Close is the kit icon button; it removes the result, folds the card (no empty card stays) and focuses Run.
  await page.getByRole('button', { name: 'Run Read values', exact: true }).click();
  await page.getByRole('cell', { name: 'PRIVATE_NATIVE_VALUE', exact: true }).waitFor();
  const close = page.getByRole('button', { name: 'Close result', exact: true });
  assert.equal(await close.getAttribute('class'), 'ib');
  assert.equal(await close.textContent(), '', 'an icon, no text');
  await close.click();
  assert.equal(await page.locator('.actions-inline').count(), 0, 'no empty card remains');
  assert.equal(await active(page), 'Run Read values');
  assert.deepEqual(errors, []);
});

// @test-kind contract: Paqvilo's own Actions panel design: the page-change notice appears only when something was cleared.
test('a page change says that results and inputs were cleared only when there were some', async (t) => {
  const { page, errors } = await fixture(t);
  await page.getByRole('tab', { name: 'Actions', exact: true }).click();
  const changed = () =>
    page.evaluate(() => document.getElementById('paqvilo-panel').__paqModelActions.contextChanged());
  const notice = 'The page changed, so results and action inputs were cleared.';
  // The first app context of the page clears nothing, and often arrives while the user is in the panel: an open card
  // without typed inputs stays open with the focus on its toggle.
  const toggle = page.locator('.actions-select[data-action=open-id]');
  await toggle.click();
  await changed();
  assert.equal(await page.locator('.actions-status').textContent(), '');
  assert.equal(await page.locator('.actions-inline').count(), 1, 'the open card stays');
  assert.equal(await toggle.evaluate((node) => node.getRootNode().activeElement === node), true);
  await page.getByRole('textbox', { name: 'Table logical name', exact: true }).fill('x_item');
  await changed();
  assert.equal(await page.getByText(notice, { exact: true }).count(), 1, 'typed inputs were cleared');
  assert.equal(await page.locator('.actions-inline').count(), 0, 'the card of the old page is closed');
  assert.equal(await active(page), 'Find actions', 'the focus stays in the panel');
  await page.getByRole('button', { name: 'Run Read values', exact: true }).click();
  await page.getByRole('cell', { name: 'PRIVATE_NATIVE_VALUE', exact: true }).waitFor();
  await page.getByRole('button', { name: 'Close result', exact: true }).click();
  await changed();
  assert.equal(await page.locator('.actions-status').textContent(), '', 'a closed result is nothing to clear');
  await page.getByRole('button', { name: 'Run Read values', exact: true }).click();
  await page.getByRole('cell', { name: 'PRIVATE_NATIVE_VALUE', exact: true }).waitFor();
  await changed();
  assert.equal(await page.getByRole('cell', { name: 'PRIVATE_NATIVE_VALUE', exact: true }).count(), 0);
  assert.equal(await page.getByText(notice, { exact: true }).count(), 1, 'a shown result was cleared');
  assert.deepEqual(errors, []);
});

// @test-kind contract: Paqvilo's own Actions panel design: the kit's controls (segmented view switch, filled and outlined buttons, folding group headers), no glyph icons, a confirmed Delete.
test('views switch with the segmented control, groups fold, commands are kit buttons and Delete asks once in place', async (t) => {
  const { page, errors } = await fixture(t);
  await page.getByRole('tab', { name: 'Actions', exact: true }).click();
  const classes = (locator) => locator.evaluateAll((nodes) => nodes.map((node) => node.className));
  assert.equal(await page.locator('.actions-tabs').getAttribute('class'), 'seg actions-tabs');
  assert.deepEqual(await classes(page.locator('.actions-tabs > button')), ['on', '', '']);
  assert.deepEqual(await classes(page.locator('.actions-toolbar > button:not([hidden])')), ['f on', 'f', 'f']);
  // No unicode glyph stands in for an icon.
  assert.equal(
    await page.locator('.actions-panel .ib').evaluateAll((nodes) => nodes.every((node) => node.querySelector('svg'))),
    true,
  );
  // A group header folds its group, like the groups of Inspect, and stays folded across a redraw.
  const group = page.locator('details.actions-group', { has: page.locator('summary.gh', { hasText: /^Open/ }) });
  assert.equal(await group.getAttribute('open'), '');
  await group.locator('summary.gh').click();
  assert.equal(await group.getAttribute('open'), null);
  assert.equal(await page.getByRole('button', { name: 'Run Open by ID', exact: true }).isVisible(), false);
  await page.getByRole('button', { name: 'Favorite Read values', exact: true }).click();
  assert.equal(await group.getAttribute('open'), null, 'a redraw keeps the group folded');
  // A search holds every group open; that is not the user unfolding it, so clearing the search folds it again.
  const find = page.getByPlaceholder('Find actions');
  await find.fill('e');
  assert.equal(await group.getAttribute('open'), '');
  await find.fill('');
  assert.equal(await group.getAttribute('open'), null, 'a search does not forget that the user folded the group');
  // Identity: its Run names the action and is the view's main (filled) button.
  await page.locator('.actions-tabs').getByRole('button', { name: 'Identity', exact: true }).click();
  assert.equal(
    await page.getByRole('button', { name: 'Run Find directory users', exact: true }).getAttribute('class'),
    'btn',
  );
  // Custom: "New command" in the chooser is the only way to start a new command.
  await page.locator('.actions-tabs').getByRole('button', { name: 'Custom', exact: true }).click();
  assert.equal(await page.getByRole('button', { name: 'New', exact: true }).count(), 0);
  assert.equal(await page.getByRole('button', { name: 'Run command', exact: true }).getAttribute('class'), 'btn');
  assert.equal(await page.getByRole('button', { name: 'Save command', exact: true }).getAttribute('class'), 'btn sec');
  await page.getByRole('textbox', { name: 'Command label', exact: true }).fill('Invented command');
  await page.getByRole('textbox', { name: 'Command JavaScript', exact: true }).fill('return 1;');
  await page.getByRole('button', { name: 'Save command', exact: true }).click();
  await waitForCommandSave(page);
  const stored = () =>
    page.evaluate(() => JSON.parse(localStorage.getItem('paqvilo.modelActions.commands.v1')).commands.length);
  assert.equal(await stored(), 1);
  // The first click only asks; moving on keeps the command.
  await page.getByRole('button', { name: 'Delete command', exact: true }).click();
  assert.equal(await stored(), 1);
  await page.getByRole('button', { name: 'Confirm delete', exact: true }).waitFor();
  await page.keyboard.press('Tab');
  await page.getByRole('button', { name: 'Delete command', exact: true }).waitFor();
  assert.equal(await stored(), 1);
  await page.getByRole('button', { name: 'Delete command', exact: true }).click();
  await page.getByRole('button', { name: 'Confirm delete', exact: true }).click();
  await page.getByText('Invented command deleted.', { exact: true }).waitFor();
  assert.equal(await stored(), 0);
  assert.equal(
    await page.getByRole('combobox', { name: 'Saved custom commands', exact: true }).inputValue(),
    '',
    'the chooser is back on New command',
  );
  assert.deepEqual(errors, []);
});

// @test-kind contract: Paqvilo's own Actions panel keeps what the user folded or opened when a redraw comes before the browser's queued toggle event; the order is forced by redrawing in the task of the click.
test('a group folded or opened in the task of a redraw keeps that state', async (t) => {
  const { page, update, errors } = await fixture(t);
  await page.getByRole('tab', { name: 'Actions', exact: true }).click();
  const group = (name) => page.locator('details.actions-group', { has: page.locator('summary.gh', { hasText: name }) });
  // The click changes the group at once and queues its toggle event; the availability update redraws before it.
  const clickThenRedraw = (name) =>
    group(name).evaluate((node, data) => {
      node.querySelector('summary').click();
      node.getRootNode().host.__paqModelActions.update(data);
      return node.isConnected;
    }, update);
  assert.equal(await group(/^Open/).getAttribute('open'), '');
  assert.equal(await clickThenRedraw(/^Open/), false, 'the update drew the group again');
  assert.equal(await group(/^Open/).getAttribute('open'), null, 'the folded group was opened by the redraw');
  assert.equal(await group(/^Not available here/).getAttribute('open'), null);
  await clickThenRedraw(/^Not available here/);
  assert.equal(
    await group(/^Not available here/).getAttribute('open'),
    '',
    'the opened group was folded by the redraw',
  );
  // Opening the folded group again is remembered the same way.
  await clickThenRedraw(/^Open/);
  assert.equal(await group(/^Open/).getAttribute('open'), '');
  assert.deepEqual(errors, []);
});

// @test-kind contract: Paqvilo's own Actions result design: compact first line, an empty table is only its message, empty saved values fold behind Show empty.
test('a result starts with its message and close icon, an empty table is only its message, and empty values fold away', async (t) => {
  const { page, errors } = await fixture(t);
  await page.evaluate(() => {
    window.nextResult = { status: 'ok', columns: ['Column', 'Label', 'Value'], rows: [], message: 'No choices.' };
    window.__paqviloModelAction = async (request) => {
      queueMicrotask(() =>
        document.getElementById('paqvilo-panel').__paqModelActions.receive(request.requestId, window.nextResult),
      );
      return { accepted: true, requestId: request.requestId };
    };
  });
  await page.getByRole('tab', { name: 'Actions', exact: true }).click();
  await page.getByRole('button', { name: 'Run Read values', exact: true }).click();
  const result = page.locator('.actions-result');
  await result.getByText('No choices.', { exact: true }).waitFor();
  // One first line: the message and the close icon side by side, with no extra indent under the row.
  const line = await result.evaluate((node) => {
    const message = node.querySelector('.actions-head > p').getBoundingClientRect(),
      close = node.querySelector('.actions-head > .ib').getBoundingClientRect();
    return {
      sameLine: close.top < message.bottom && message.top < close.bottom,
      indent: getComputedStyle(node.closest('.actions-inline')).paddingLeft,
      lines: [...node.children].map((child) => child.className || child.tagName).join(),
    };
  });
  assert.deepEqual(line, { sameLine: true, indent: '8px', lines: 'actions-head' }, 'the result is one line');
  assert.equal(await result.locator('table').count(), 0);
  assert.equal(await page.getByRole('searchbox', { name: 'Filter results', exact: true }).count(), 0);
  assert.equal(await page.getByRole('button', { name: 'Copy result', exact: true }).count(), 0);
  // Saved record fields: rows without a value wait behind Show empty; names break after underscores.
  await page.getByRole('button', { name: 'Close result', exact: true }).click();
  await page.evaluate(() => {
    window.nextResult = {
      status: 'ok',
      hideEmpty: true,
      columns: ['Column', 'Saved value', 'Formatted value'],
      rows: [
        ['_createdby_value', '[NULL]', ''],
        ['x_name', 'Invented name', ''],
      ],
      message: 'Values saved on the server.',
    };
  });
  await page.getByRole('button', { name: 'Run Read values', exact: true }).click();
  await result.getByRole('cell', { name: 'x_name', exact: true }).waitFor();
  const visibleRows = () => result.locator('tbody tr:not([hidden])').count();
  assert.equal(await visibleRows(), 1);
  const show = page.getByRole('button', { name: 'Show empty 1', exact: true });
  assert.equal(await show.getAttribute('aria-pressed'), 'false');
  const filter = page.getByRole('searchbox', { name: 'Filter results' });
  await filter.fill('value');
  assert.equal(await visibleRows(), 0);
  assert.match(await page.locator('.actions-status').textContent(), /0 result rows/);
  await show.click();
  assert.match(await page.locator('.actions-status').textContent(), /1 result row shown/);
  await filter.fill('');
  assert.equal(await visibleRows(), 2);
  assert.equal(await page.getByRole('region', { name: 'Result table' }).getAttribute('tabindex'), '0');
  assert.equal(await result.locator('tbody tr').first().locator('td').first().locator('wbr').count(), 2);
  assert.equal(
    await result.locator('tbody tr').first().locator('td').first().textContent(),
    '_createdby_value',
    'the break points add no text',
  );
  assert.deepEqual(errors, []);
});

// @test-kind contract: Paqvilo's own Custom view design: kit inputs and one row of commands with Run first.
test('the Custom view keeps its commands on one row with Run first, and its inputs use the kit style', async (t) => {
  const { page, errors } = await fixture(t);
  await page.setViewportSize({ width: 500, height: 800 });
  await page.getByRole('tab', { name: 'Actions', exact: true }).click();
  await page.locator('.actions-tabs').getByRole('button', { name: 'Custom', exact: true }).click();
  const buttons = await page
    .locator('form .actions-buttons > button')
    .evaluateAll((nodes) =>
      nodes.map((node) => [
        node.textContent,
        node.getAttribute('aria-label'),
        Math.round(node.getBoundingClientRect().top),
      ]),
    );
  assert.deepEqual(
    buttons.map(([text, name]) => [text, name]),
    [
      ['Run', 'Run command'],
      ['Save', 'Save command'],
      ['Delete', 'Delete command'],
      ['Import', 'Import JSON'],
      ['Export', 'Export JSON'],
    ],
  );
  assert.equal(new Set(buttons.map(([, , top]) => top)).size, 1, 'one row');
  // The label box and the chooser share the kit's border and radius.
  const look = (role, name) =>
    page.getByRole(role, { name, exact: true }).evaluate((node) => {
      const style = getComputedStyle(node);
      return [style.borderTopColor, style.borderRadius];
    });
  assert.deepEqual(await look('textbox', 'Command label'), await look('combobox', 'Saved custom commands'));
  assert.deepEqual(errors, []);
});

// @test-kind contract: Paqvilo's own Actions result design: a table result without a message puts the close icon in its filter row.
test('a table result without a message has no line holding only the close icon', async (t) => {
  const { page, errors } = await fixture(t);
  await page.evaluate(() => {
    window.__paqviloModelAction = async (request) => {
      queueMicrotask(() =>
        document.getElementById('paqvilo-panel').__paqModelActions.receive(request.requestId, {
          status: 'ok',
          columns: ['Property', 'Value'],
          rows: [['Client URL', location.origin]],
          message: '',
        }),
      );
      return { accepted: true, requestId: request.requestId };
    };
  });
  await page.getByRole('tab', { name: 'Actions', exact: true }).click();
  await page.getByRole('button', { name: 'Run Read values', exact: true }).click();
  await page.getByRole('cell', { name: 'Client URL', exact: true }).waitFor();
  assert.equal(await page.locator('.actions-result .actions-head').count(), 0);
  assert.equal(
    await page.locator('.actions-result-tools').getByRole('button', { name: 'Close result', exact: true }).count(),
    1,
  );
  await page.getByRole('button', { name: 'Close result', exact: true }).click();
  assert.equal(await page.locator('.actions-inline').count(), 0);
  assert.deepEqual(errors, []);
});
