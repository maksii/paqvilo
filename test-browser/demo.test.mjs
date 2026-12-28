// @test-kind contract: Paqvilo's own _sim, Lense and setup user interface behaviour
import { ownedFixture, makeTemporaryDirectory } from '../mirage/testing/owned-fixture.mjs';
// Exercise the newcomer command itself, including browser launch and owned runtime cleanup.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFile } from 'node:child_process';
import { once } from 'node:events';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright-core';
import { fileURLToPath } from 'node:url';
import { childOutput } from './helpers/child-output.mjs';
import { PROFILE_RELEASE_RETRIES } from './helpers/profile-cleanup.mjs';
import { startOnFreePort } from './helpers/debug-port.mjs';
import { DEV_READY } from '../lense/dev-messages.mjs';
import { SCENARIO_HANG_GUARD_MS } from '../test/helpers/bounded-command.mjs';
import { recordedRuntimeOwner, recordedRuntimes } from '../test/helpers/mirage-runtimes.mjs';
import { isAlive } from '../lense/process-identity.mjs';

// The whole walkthrough is one test of about a minute on an idle host. The lane's 300 s hang guard is shorter than
// its duration on a loaded slow host, where it timed out while still progressing; this is its own hang guard.
const WALKTHROUGH_HANG_GUARD_MS = SCENARIO_HANG_GUARD_MS;
test(
  'demo command opens a populated browser, supports the walkthrough and stops its Mirage',
  {
    timeout: WALKTHROUGH_HANG_GUARD_MS,
  },
  async (t) => {
    const work = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-demo-browser-'));
    const directory = path.join(work, 'example');
    const cli = process.env.PAQVILO_DEMO_CLI || fileURLToPath(new URL('../bin/paqvilo.mjs', import.meta.url));
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('PAQVILO_')));
    // The command of the latest start; a start that lost its debugging port has already exited.
    let child, output, exited, browser, releaseDemoRuntime;
    // The step the walkthrough is in; cleanup reports it when the test ends anywhere but its last line.
    let stage = 'fixture',
      reached = () => ({});
    const closeOwnedBrowser = async () => {
      if (!browser?.isConnected()) return;
      const cdp = await browser.newBrowserCDPSession();
      // Browser shutdown may disconnect CDP before the command is acknowledged.
      const disconnected = once(browser, 'disconnected');
      await Promise.race([cdp.send('Browser.close').catch(() => {}), disconnected]);
      await disconnected;
    };
    ownedFixture(t).add(async () => {
      // Read without waiting: the page may be the thing that stopped answering.
      if (stage !== 'done') t.diagnostic(`Walkthrough stopped at: ${stage}; ${JSON.stringify(reached())}`);
      const ownershipFile = path.join(directory, '.paqvilo', 'mirage', 'sessions.json');
      const runtimes = recordedRuntimeOwner(ownershipFile, { report: (line) => t.diagnostic(line) });
      // While the demo still runs: a demo that ends removes its own record.
      await runtimes.note();
      await releaseDemoRuntime?.();
      await closeOwnedBrowser().catch(() => {});
      await browser?.close().catch(() => {});
      if (child?.exitCode === null) child.kill('SIGTERM');
      await exited;
      // A failed launch can leave a runtime below the wrapper that Windows terminated.
      // Stop only this test's project-owned runtime before removing its ownership records.
      await runtimes.note();
      try {
        if (child && child.exitCode !== 0) {
          const cleanup = spawn(
            process.execPath,
            [
              cli,
              'mirage',
              'stop',
              '--config',
              path.join(directory, 'paqvilo.config.yml'),
              '--site',
              'example',
              '--json',
            ],
            { cwd: work, env, stdio: 'ignore', windowsHide: true },
          );
          await once(cleanup, 'exit');
        }
      } finally {
        // Whatever the demo or the stop left running, although they may have removed its record.
        try {
          await runtimes.end();
        } finally {
          await fs.rm(work, { recursive: true, force: true, ...PROFILE_RELEASE_RETRIES });
        }
      }
    });
    stage = 'demo command start';
    const debugPort = await startOnFreePort(async (port) => {
      child = spawn(
        process.execPath,
        [
          cli,
          'mirage',
          'demo',
          '--dir',
          directory,
          '--headless',
          '--debug-port',
          String(port),
          '--browser',
          process.env.PAQVILO_BROWSER || (process.platform === 'win32' ? 'msedge' : 'chromium'),
        ],
        { cwd: work, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
      );
      output = childOutput(child);
      exited = once(child, 'exit');
      // dev prints its debugger port once the owned browser is listening on it.
      await output.waitFor(new RegExp(`debugger\\s+port ${port}\\b`), {
        label: 'Demo opening its browser',
      });
      return port;
    });
    stage = 'CDP connection';
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${debugPort}`);
    const context = browser.contexts()[0];
    // The normal dev lifecycle creates and navigates the first tab itself.
    stage = 'home tab';
    const home = (candidate) => /^http:\/\/127\.0\.0\.1:\d+\/$/.test(candidate.url());
    const page =
      context.pages().find(home) ??
      (await new Promise((resolve) => {
        const watched = new Map();
        const watch = (candidate) => {
          const navigated = (frame) => {
            if (frame !== candidate.mainFrame() || !home(candidate)) return;
            for (const [tab, listener] of watched) tab.off('framenavigated', listener);
            context.off('page', watch);
            resolve(candidate);
          };
          watched.set(candidate, navigated);
          candidate.on('framenavigated', navigated);
        };
        context.pages().forEach(watch);
        context.on('page', watch);
      }));
    assert.ok(page, 'the command must open and navigate a browser without a manual console link');
    // The tab can show the start page before the command's own startup navigation and resource wait finish;
    // interact only once the command reports the session ready.
    stage = 'demo ready line';
    await output.waitFor(new RegExp(DEV_READY.replaceAll('.', String.raw`\.`)), { label: 'Demo reporting ready' });
    const url = new URL(page.url()).origin;
    // Keep the CLI's own interception intact. These authored sources and sign-in use only loopback.
    const errors = [];
    page.on('pageerror', (error) => {
      const location = error.stack?.match(/https?:\/\/[^\s]+/)?.[0];
      const resource = location ? new URL(location) : null;
      errors.push({
        message: error.message,
        page: new URL(page.url()).pathname,
        resource: resource?.pathname,
        form: resource?.searchParams.get('entityformid'),
      });
    });
    // Paths only: a query can carry a sign-in value.
    reached = () => ({ tabs: context.pages().map((tab) => tab.url().split(/[?#]/)[0]), errors });
    // The page reloads itself on every published revision. Before the next navigation, wait until the runtime has no
    // reload pending (from the first source notification it has seen), running or queued, then until the page renders
    // its revision, so a late reload cannot replace the page the next step opens. Each status read waits for the
    // previous answer. A reload that fails publishes no revision: the wait ends on its diagnostic, not at the hang guard.
    const runtimeStatus = () => context.request.get(url + '/_sim/api/status').then((response) => response.json());
    const reloadFailures = (status) => status.diagnostics?.byCode?.RELOAD_FAILED ?? 0;
    const reloadsSettled = async (failuresBefore) => {
      let status;
      do {
        status = await runtimeStatus();
        assert.equal(reloadFailures(status), failuresBefore, 'a source reload failed (RELOAD_FAILED in /_sim/)');
      } while (status.reloading || status.pendingReload);
      await page.waitForFunction((expected) => window.__portalSimulation?.revision >= expected, status.revision);
    };
    const evidence = async (name, current = page, fullPage = true) => {
      if (!process.env.PAQVILO_EVIDENCE_DIR) return;
      await fs.mkdir(process.env.PAQVILO_EVIDENCE_DIR, { recursive: true });
      await current.screenshot({ path: path.join(process.env.PAQVILO_EVIDENCE_DIR, `${name}.png`), fullPage });
    };
    stage = 'anonymous home';
    await page.getByRole('heading', { name: 'Build it three ways. Understand every layer.' }).waitFor();
    const formIds = {};
    for (const mode of ['create', 'edit', 'read']) {
      const folder = path.join(directory, 'portal/basic-forms', `contact-${mode}`);
      const metadata = (await fs.readdir(folder)).find((name) => name.endsWith('.basicform.yml'));
      formIds[mode] = /^adx_entityformid:\s*(\S+)/m.exec(await fs.readFile(path.join(folder, metadata), 'utf8'))[1];
    }
    await evidence('demo-anonymous');
    stage = 'sign-in page and runtime breakpoint';
    await page.getByRole('link', { name: 'Sign in to try CRUD', exact: true }).click();
    const runtimeDebugger = await context.newCDPSession(page);
    await runtimeDebugger.send('Debugger.enable');
    const runtimeBreakpoint = await runtimeDebugger.send('Debugger.setBreakpointByUrl', {
      urlRegex: 'demo-runtime\\.js(?:\\?.*)?$',
      lineNumber: 2,
    });
    releaseDemoRuntime = async () => {
      await runtimeDebugger
        .send('Debugger.removeBreakpoint', { breakpointId: runtimeBreakpoint.breakpointId })
        .catch(() => {});
      await runtimeDebugger.send('Debugger.resume').catch(() => {});
      await runtimeDebugger.detach().catch(() => {});
    };
    let runtimePaused = once(runtimeDebugger, 'Debugger.paused');
    const signingIn = page
      .locator('.paqvilo-mirage-persona')
      .filter({ hasText: 'Alex Example 01' })
      .getByRole('button', { name: 'Sign in as Alex Example 01', exact: true })
      .first()
      .click();
    signingIn.catch(() => {});
    stage = 'sign-in until the home runtime script pauses';
    let authoredTarget;
    while (true) {
      const [pausedRuntime] = await runtimePaused;
      const current = await runtimeDebugger.send('Debugger.evaluateOnCallFrame', {
        callFrameId: pausedRuntime.callFrames[0].callFrameId,
        expression:
          '({path:location.pathname,readyState:document.readyState,target:document.querySelector(".demo-hero .demo-button")?.getAttribute("href")})',
        returnByValue: true,
      });
      if (current.result.value.path === '/') {
        authoredTarget = current.result.value;
        break;
      }
      runtimePaused = once(runtimeDebugger, 'Debugger.paused');
      await runtimeDebugger.send('Debugger.resume');
    }
    t.diagnostic(`Deferred home customization: ${JSON.stringify(authoredTarget)}`);
    assert.equal(
      authoredTarget.target,
      '/approach/out-of-the-box/',
      'Authored markup is visible before the deferred local customization.',
    );
    stage = 'sign-in release';
    await releaseDemoRuntime();
    await signingIn;
    stage = 'home customization';
    await page.waitForFunction(
      () => document.querySelector('.demo-hero .demo-button')?.getAttribute('href') === '/approach/web-api/',
    );
    stage = 'Web API account list';
    await page.getByRole('link', { name: 'Open the demo', exact: true }).click();
    await page
      .locator('[data-account-rows] tr')
      .first()
      .waitFor()
      .catch(async (cause) => {
        // The workspace reports its own load failures in [data-status]; keep them with the failure.
        t.diagnostic(
          `Account list: ${JSON.stringify({
            path: new URL(page.url()).pathname,
            // Diagnostic reads do not wait: a missing element reads as null.
            status: await page
              .locator('[data-status]')
              .evaluateAll((nodes) => nodes[0]?.textContent ?? null)
              .catch(() => null),
            empty: await page
              .locator('[data-account-empty]')
              .isVisible()
              .catch(() => null),
            signInLinks: await page.getByRole('link', { name: 'Sign in to try CRUD', exact: true }).count(),
            errors,
          })}`,
        );
        await evidence('demo-account-list-failure').catch(() => {});
        throw cause;
      });
    assert.equal(await page.locator('[data-account-rows] tr').count(), 8);
    stage = 'Web API account view';
    await page.getByRole('link', { name: 'Arcwell Services', exact: true }).click();
    const ready = () =>
      page
        .waitForFunction(() => document.querySelector('[data-account-form]')?.dataset.ready === 'true')
        .catch(async (cause) => {
          console.log(
            'Workspace diagnostic:',
            await page.locator('[data-status]').evaluateAll((nodes) => nodes[0]?.textContent ?? null),
            await page.locator('[data-mirage-component="codecomponent"]').allTextContents(),
            errors,
          );
          throw cause;
        });
    await ready();
    assert.equal(await page.locator('[data-field]').count(), 21);
    assert.equal(await page.locator('[data-contact-rows] tr').count(), 2);
    assert.equal(await page.locator('[data-note-list] .demo-note').count(), 2);
    stage = 'Web API account edit and save';
    await page.getByRole('link', { name: 'Edit account', exact: true }).click();
    await ready();
    await page.locator('[name=pqvd_decimal]').fill('92.5');
    await page.locator('[name=address1_city]').fill('York');
    await page.getByRole('button', { name: 'Save account', exact: true }).click();
    await page.waitForURL((current) => !current.searchParams.has('mode'));
    await ready();
    assert.equal(await page.locator('[name=pqvd_decimal]').inputValue(), '92.5');
    assert.equal(await page.locator('[name=address1_city]').inputValue(), 'York');
    assert.ok(await page.locator('[name=pqvd_decimal]').isDisabled());
    stage = 'Web API contact create';
    await page.getByRole('button', { name: 'New contact', exact: true }).click();
    const dialog = page.locator('[data-contact-dialog]');
    await dialog.locator('[name=firstname]').fill('Sam');
    await dialog.locator('[name=lastname]').fill('Browser');
    await dialog.locator('[name=jobtitle]').fill('Coordinator');
    await dialog.getByRole('button', { name: 'Save contact', exact: true }).click();
    await dialog.waitFor({ state: 'hidden' });
    const contactRow = page.locator('[data-contact-rows] tr').filter({ hasText: 'Sam Browser' });
    await contactRow.waitFor();
    stage = 'Web API contact view, edit and delete';
    await contactRow.getByRole('button', { name: 'View', exact: true }).click();
    await dialog.waitFor({ state: 'visible' });
    assert.ok(await dialog.locator('[name=lastname]').isDisabled());
    await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
    await contactRow.getByRole('button', { name: 'Edit', exact: true }).click();
    await dialog.waitFor({ state: 'visible' });
    await dialog.locator('[name=jobtitle]').fill('Director');
    await dialog.getByRole('button', { name: 'Save contact', exact: true }).click();
    await contactRow.getByText('Director', { exact: true }).waitFor();
    await contactRow.getByRole('button', { name: 'Delete', exact: true }).click();
    await page.locator('[data-confirm-delete]').click();
    await contactRow.waitFor({ state: 'hidden' });
    assert.equal(await page.locator('[data-contact-rows] tr').count(), 2);
    stage = 'Web API note add, download and delete';
    const noteForm = page.locator('[data-note-form]');
    await noteForm.locator('[name=subject]').fill('Browser note');
    await noteForm.locator('[name=notetext]').fill('Local acceptance note');
    await noteForm
      .locator('[name=attachment]')
      .setInputFiles({ name: 'browser.txt', mimeType: 'text/plain', buffer: Buffer.from('Local attachment') });
    await noteForm.getByRole('button', { name: 'Add note', exact: true }).click();
    const note = page.locator('[data-note-list] .demo-note').filter({ hasText: 'Browser note' });
    await note.waitFor();
    const downloaded = page.waitForEvent('download');
    await note.getByRole('button', { name: 'Download browser.txt', exact: true }).click();
    const download = await downloaded;
    assert.equal(await fs.readFile(await download.path(), 'utf8'), 'Local attachment');
    await note.getByRole('button', { name: 'Delete', exact: true }).click();
    await page.locator('[data-confirm-delete]').click();
    await note.waitFor({ state: 'hidden' });
    stage = 'Web API deactivate and activate';
    await page.getByRole('button', { name: 'Deactivate account', exact: true }).click();
    await page.getByRole('button', { name: 'Activate account', exact: true }).waitFor();
    await page.getByRole('button', { name: 'Activate account', exact: true }).click();
    await page.getByRole('button', { name: 'Deactivate account', exact: true }).waitFor();
    await evidence('demo-account');
    stage = 'native account page and Lense panel';
    await page.goto(url + '/approach/out-of-the-box/account/?id=a4300000-0000-4000-8000-000000001001&mode=edit');
    await page.locator('#Contacts tbody tr[data-id]').first().waitFor();
    const panel = page.locator('#paqvilo-panel');
    await panel.locator('.pill').waitFor({ state: 'attached' });
    await page.keyboard.press('Alt+Shift+P');
    await panel.locator('[data-act="tab"][data-v="runtime"]').click();
    await evidence('demo-inspect-loaded');
    await panel
      .locator('[data-group="runtime-tables"] .row')
      .filter({ hasText: /account/i })
      .first()
      .waitFor();
    await evidence('demo-inspect');
    await page.keyboard.press('Alt+Shift+P');
    stage = 'CSS source reload';
    const css = path.join(directory, 'portal/web-files/demo.css');
    const failuresBeforeSourceEdit = reloadFailures(await runtimeStatus());
    await fs.appendFile(css, '\nbody{--demo-source-proof:verified;}\n');
    await page
      .waitForFunction(
        () =>
          document.body &&
          getComputedStyle(document.body).getPropertyValue('--demo-source-proof').trim() === 'verified',
      )
      .catch(async (cause) => {
        const diagnostic = await page
          .evaluate(async () => {
            const css = await fetch('/demo.css').then((response) => response.text());
            return {
              documentRevision: window.__portalSimulation?.revision,
              streamState: window.__portalSimulation?.reloadStream?.readyState,
              cssContainsEdit: css.includes('--demo-source-proof:verified'),
            };
          })
          .then(async (portal) => {
            // The administration's diagnostics are read outside the page: a page request to its path on the portal is refused.
            const read = (route) => context.request.get(url + route).then((response) => response.json());
            const status = await read('/_sim/api/status');
            const diagnostics = await read('/_sim/api/diagnostics');
            return {
              ...portal,
              runtimeRevision: status.revision,
              reloading: status.reloading,
              pendingReload: status.pendingReload,
              diagnosticCodes: (diagnostics.diagnostics ?? []).map((entry) => entry.code),
            };
          })
          .catch((error) => ({ diagnosticFailure: error.name }));
        t.diagnostic(`Demo source reload: ${JSON.stringify(diagnostic)}`);
        await evidence('demo-source-reload-failure').catch(() => {});
        throw cause;
      });
    stage = 'CSS source reload settling';
    await reloadsSettled(failuresBeforeSourceEdit);
    stage = 'native list';
    await page.goto(url + '/approach/out-of-the-box/');
    await page.locator('.entity-grid tbody tr[data-id]').first().waitFor();
    assert.equal(await page.locator('.entity-grid tbody tr[data-id]').count(), 10);
    stage = 'native account save';
    await page.goto(url + '/approach/out-of-the-box/account/?id=a4300000-0000-4000-8000-000000001001&mode=edit');
    await page.locator('#Contacts tbody tr[data-id]').first().waitFor();
    assert.equal(await page.locator('#Contacts tbody tr[data-id]').count(), 2);
    await page.locator('#address1_city').fill('Bristol');
    await page.locator('#UpdateButton').click();
    await page.waitForURL((current) => !current.searchParams.has('mode'));
    assert.equal(await page.locator('#address1_city').inputValue(), 'Bristol');
    stage = 'native contact create';
    await page.getByRole('link', { name: 'Edit account', exact: true }).click();
    await page.locator('#Contacts tbody tr[data-id]').first().waitFor();
    await page.getByText('New contact', { exact: true }).click();
    const nativeCreate = page.frameLocator(`iframe[src*="entityformid=${formIds.create}"]`);
    await nativeCreate.locator('#firstname').fill('Casey');
    await nativeCreate.locator('#lastname').fill('Browser Native');
    await nativeCreate.locator('#jobtitle').fill('Coordinator');
    // The grid restores focus when Bootstrap announces hidden, after the dialog disappears.
    // Wait for that handoff before scrolling to the next action. A separate grid test covers
    // opening the next menu while the first dialog is still fading.
    const closeGridDialog = async (kind, button) => {
      const dialog = page.locator('.modal-form-' + kind);
      const closed = await dialog.evaluateHandle((element) => ({
        hidden: new Promise((resolve) => window.jQuery(element).one('hidden.bs.modal', () => resolve())),
      }));
      await button.click();
      await dialog.waitFor({ state: 'hidden' });
      await closed.evaluate((record) => record.hidden);
      await closed.dispose();
    };
    await closeGridDialog('insert', nativeCreate.locator('#InsertButton'));
    const nativeRow = page.locator('#Contacts tr[data-id]').filter({ hasText: 'Casey Browser Native' });
    await nativeRow.waitFor();
    assert.equal(
      await page.evaluate(() => typeof window.jQuery),
      'function',
      'the demo must provide its native dependency in the installed package',
    );
    stage = 'native contact edit';
    await nativeRow.evaluate(async (row) => {
      row.scrollIntoView({ block: 'center', behavior: 'instant' });
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    });
    await nativeRow.getByRole('button', { name: 'action menu', exact: true }).click();
    stage = 'native contact edit menu';
    await nativeRow.getByRole('menuitem', { name: 'Edit', exact: true }).click();
    stage = 'native contact edit form';
    const nativeEdit = page.frameLocator(`iframe[src*="entityformid=${formIds.edit}"]`);
    await nativeEdit.locator('#jobtitle').fill('Native Director');
    stage = 'native contact edit save';
    await closeGridDialog('edit', nativeEdit.locator('#UpdateButton'));
    stage = 'native contact edit refresh';
    // The successful postback closes the dialog while the grid is still fetching its updated rows.
    await nativeRow.getByRole('cell', { name: 'Native Director', exact: true }).waitFor();
    stage = 'native contact details';
    await nativeRow.locator('a.details-link').first().click();
    const nativeRead = page.frameLocator(`iframe[src*="entityformid=${formIds.read}"]`);
    await nativeRead.locator('#jobtitle').waitFor();
    assert.equal(await nativeRead.locator('#jobtitle').inputValue(), 'Native Director');
    assert.equal(await nativeRead.locator('#UpdateButton').count(), 0);
    await closeGridDialog(
      'details',
      page.locator('.modal-form-details:visible').getByRole('button', { name: 'Close', exact: true }).first(),
    );
    stage = 'native contact delete';
    await nativeRow.evaluate(async (row) => {
      row.scrollIntoView({ block: 'center', behavior: 'instant' });
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    });
    await nativeRow.getByRole('button', { name: 'action menu', exact: true }).click();
    await nativeRow.getByRole('menuitem', { name: 'Delete', exact: true }).click();
    await page.locator('.modal-delete:visible').getByRole('button', { name: 'Delete', exact: true }).click();
    await nativeRow.waitFor({ state: 'hidden' });
    assert.equal(await page.locator('#Contacts tbody tr[data-id]').count(), 2);
    stage = 'native note add';
    const nativeNotes = page.locator('#notescontrol .entity-notes');
    await nativeNotes.locator('.note').first().waitFor();
    await nativeNotes.getByRole('link', { name: 'Add a note', exact: true }).click();
    const addNote = nativeNotes.locator('.modal-addnote:visible');
    await addNote.locator('#note-text').fill('Native browser note');
    await addNote
      .locator('#note-file')
      .setInputFiles({ name: 'native.txt', mimeType: 'text/plain', buffer: Buffer.from('Native attachment') });
    await addNote.getByRole('button', { name: 'Add Note', exact: true }).click();
    const nativeNote = nativeNotes.locator('.note').filter({ hasText: 'Native browser note' });
    await nativeNote.waitFor();
    stage = 'native note download, edit and delete';
    const nativeDownloadEvent = page.waitForEvent('download');
    await nativeNote.getByRole('link', { name: /native.txt/ }).click();
    const nativeDownload = await nativeDownloadEvent;
    assert.equal(await fs.readFile(await nativeDownload.path(), 'utf8'), 'Native attachment');
    await nativeNote.getByRole('link', { name: 'Edit', exact: true }).click();
    const editNote = nativeNotes.locator('.modal-editnote:visible');
    await editNote.locator('#note-edit-text').fill('Native browser note updated');
    await editNote.getByRole('button', { name: 'Update Note', exact: true }).click();
    await nativeNote.getByText('Native browser note updated', { exact: true }).waitFor();
    await nativeNote.getByRole('link', { name: 'Delete', exact: true }).click();
    await nativeNotes.locator('.modal-deletenote:visible').getByRole('button', { name: 'Delete', exact: true }).click();
    await nativeNote.waitFor({ state: 'hidden' });
    await evidence('demo-native');
    stage = 'PCF account view';
    await page.goto(url + '/approach/pcf/account/?id=a4300000-0000-4000-8000-000000001001');
    await ready();
    // The form is ready once its fields exist and its records loaded; the component marks itself ready on its own.
    await page.locator('[data-pcf-ready=true]').first().waitFor({ state: 'attached' });
    assert.equal(await page.locator('[data-pcf-ready=true]').count(), 1);
    assert.equal(await page.locator('.demo-pcf-field').count(), 14);
    assert.equal(await page.locator('[name=address1_city]').inputValue(), 'Bristol');
    stage = 'PCF account edit and save';
    await page.getByRole('link', { name: 'Edit account', exact: true }).click();
    await ready();
    await page.locator('[name=pqvd_decimal]').fill('73.25');
    await page.getByRole('button', { name: 'Save account', exact: true }).click();
    await page.waitForURL((current) => !current.searchParams.has('mode'));
    await ready();
    assert.equal(await page.locator('[name=pqvd_decimal]').inputValue(), '73.25');
    assert.ok(await page.locator('[name=pqvd_decimal]').isDisabled());
    stage = 'extended operations';
    await page.goto(url + '/extended/');
    await page.getByRole('button', { name: 'Calculate on server', exact: true }).click();
    await page.waitForFunction(() => document.querySelector('[data-estimate-result]')?.textContent.includes('"total"'));
    await page.locator('[data-load-overview]').click();
    await page.waitForFunction(() =>
      document.querySelector('[data-overview-result]')?.textContent.includes('"accountsRead"'),
    );
    assert.equal(JSON.parse(await page.locator('[data-overview-result]').textContent()).accountsRead, 12);
    await page.locator('[data-flow-form] [name=Location]').fill('Amsterdam');
    await page.locator('[data-flow-form] button[type=submit]').click();
    await page.waitForFunction(() => document.querySelector('[data-flow-result]')?.textContent.includes('Amsterdam'));
    assert.equal(JSON.parse(await page.locator('[data-flow-result]').textContent()).Location, 'Amsterdam');
    assert.equal(JSON.parse(await page.locator('[data-liquid-result]').textContent()).total, 388.8);
    await evidence('demo-extended');
    stage = 'Web API query state';
    await page.goto(url + '/approach/web-api/');
    await page.locator('[data-account-rows] tr').first().waitFor();
    await page.getByRole('combobox', { name: 'View', exact: true }).selectOption('inactive');
    await page.getByRole('button', { name: 'Search', exact: true }).click();
    await page.waitForFunction(() => document.querySelectorAll('[data-account-rows] tr').length === 2);
    assert.equal(new URL(page.url()).searchParams.get('view'), 'inactive');
    const inactiveName = await page.locator('[data-account-rows] tr td a').first().innerText();
    await page.locator('[name=search]').fill(inactiveName);
    await page.getByRole('button', { name: 'Search', exact: true }).click();
    await page.waitForFunction(() => document.querySelectorAll('[data-account-rows] tr').length === 1);
    await page.reload();
    await page.locator('[data-account-rows] tr').first().waitFor();
    assert.equal(await page.locator('[name=view]').inputValue(), 'inactive');
    assert.equal(await page.locator('[name=search]').inputValue(), inactiveName);
    assert.equal(await page.locator('[data-account-rows] tr').count(), 1);
    await page.goBack();
    await page.waitForFunction(() => document.querySelectorAll('[data-account-rows] tr').length === 2);
    assert.equal(await page.locator('[name=search]').inputValue(), '');
    stage = 'query-preserving CSS reload';
    const failuresBeforeQueryEdit = reloadFailures(await runtimeStatus());
    await fs.appendFile(path.join(directory, 'portal/web-files/demo.css'), '\nbody{--demo-query-reload:preserved}\n');
    await page.waitForFunction(
      () =>
        document.body && getComputedStyle(document.body).getPropertyValue('--demo-query-reload').trim() === 'preserved',
    );
    stage = 'query-preserving CSS reload settling';
    await reloadsSettled(failuresBeforeQueryEdit);
    await page.locator('[data-account-rows] tr').first().waitFor();
    assert.equal(await page.locator('[name=view]').inputValue(), 'inactive');
    assert.equal(await page.locator('[data-account-rows] tr').count(), 2);
    // PCF uses the same workspace script and must restore shared query state too.
    stage = 'PCF and invalid query state';
    await page.goto(url + '/approach/pcf/?view=inactive&search=' + encodeURIComponent(inactiveName) + '#accounts');
    await page.locator('[data-account-rows] tr').first().waitFor();
    assert.equal(await page.locator('[name=view]').inputValue(), 'inactive');
    assert.equal(await page.locator('[name=search]').inputValue(), inactiveName);
    assert.equal(await page.locator('[data-account-rows] tr').count(), 1);
    assert.equal(new URL(page.url()).hash, '#accounts');
    await page.goto(url + '/approach/web-api/?view=invalid');
    await page.locator('[data-account-rows] tr').first().waitFor();
    assert.equal(await page.locator('[name=view]').inputValue(), 'active');
    assert.equal(new URL(page.url()).searchParams.has('view'), false);
    stage = 'administration page';
    const admin = await context.newPage();
    await admin.goto(url + '/_sim/#plugins');
    // The portal redirects the administration to its own listener; its requests run from there.
    const adminOrigin = new URL(admin.url()).origin;
    await admin.getByRole('heading', { name: 'Simulation presets', exact: true }).waitFor();
    await evidence('demo-admin', admin);
    // The administration announces an applied preset in a notice that hides itself 4.5 s later. The portal page's reload
    // (below) can outlast that on a loaded host, and a wait for the visible notice that starts after it then never ends.
    // Record the first notice shown from before the confirm on; `hidden` answers its text once it has hidden itself.
    const recordNotice = () =>
      admin.evaluateHandle(() => {
        let hidden, text;
        const record = { hidden: new Promise((resolve) => (hidden = resolve)) };
        const observer = new MutationObserver((changes) => {
          const notice = document.querySelector('#notification');
          // Only a change of the notice itself: one already on screen before the confirm is not this preset's.
          if (!notice || !changes.some((change) => notice.contains(change.target))) return;
          if (text === undefined && !notice.hidden && notice.textContent) text = notice.textContent;
          else if (text !== undefined && notice.hidden) {
            observer.disconnect();
            hidden(text);
          }
        });
        observer.observe(document, {
          subtree: true,
          childList: true,
          characterData: true,
          attributes: true,
          attributeFilter: ['hidden'],
        });
        return record;
      });
    // Applying a preset saves state, which publishes `reload` on /__sim/events before the
    // POST answers; the portal page reloads itself. A test reload would race that navigation,
    // so wait until the page renders the runtime revision published with the response.
    const applyPreset = async (id) => {
      await admin.locator(`[data-apply="${id}"]`).click();
      const presetApplied = admin.waitForResponse(
        (response) =>
          response.request().method() === 'POST' &&
          [`/_sim/api/presets/${id}/apply`, `/__sim/api/presets/${id}/apply`].includes(
            new URL(response.url()).pathname,
          ),
      );
      const notice = await recordNotice();
      await admin.locator('#confirm-submit').click();
      const presetResponse = await presetApplied;
      assert.equal(presetResponse.status(), 200, await presetResponse.text());
      const { revision } = await admin.evaluate(() => fetch('/_sim/api/status').then((response) => response.json()));
      stage = `preset ${id}: portal page rendering revision ${revision}`;
      // Revisions only grow: a page that renders a later one (another reload was published meanwhile) also shows the
      // preset, where an exact match would wait for a revision the page has already passed.
      await page.waitForFunction((least) => window.__portalSimulation?.revision >= least, revision);
      return notice;
    };
    stage = 'preset example-empty';
    const emptyNotice = await applyPreset('example-empty');
    // The order of a slow portal reload, every time: the notice is read only after it has hidden itself.
    stage = 'preset example-empty: administration notice';
    assert.equal(await emptyNotice.evaluate((record) => record.hidden), 'Preset applied.');
    await emptyNotice.dispose();
    await page.locator('[data-account-empty]').waitFor({ state: 'visible' });
    stage = 'preset example-demo';
    await (await applyPreset('example-demo')).dispose();
    await admin.locator('#confirm').waitFor({ state: 'hidden' });
    await page.locator('[data-account-rows] tr').first().waitFor();
    assert.equal(await page.locator('[data-account-rows] tr').count(), 8);
    stage = 'mobile layout and Entra launch';
    await admin.close();
    await page.setViewportSize({ width: 390, height: 844 });
    await evidence('demo-mobile');
    assert.ok(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
      'mobile demo must not overflow',
    );
    const parentSession = await context.request
      .get(adminOrigin + '/_sim/api/session')
      .then((response) => response.json());
    const adminState = await context.request
      .get(adminOrigin + '/_sim/api/state?summary=1')
      .then((response) => response.json());
    const launched = await context.request.post(adminOrigin + '/_sim/api/personas/launch', {
      headers: { 'content-type': 'application/json', 'x-sim-csrf': adminState.csrf },
      data: { scenario: 'entra-editor', instanceKey: 'demo-browser' },
    });
    if (!launched.ok()) throw Error('Demo Entra context failed: ' + launched.status());
    const launch = await launched.json().then(({ origin, id }) => ({ origin, id }));
    assert.notEqual(launch.origin, url);
    // Launching a persona establishes its cookie. Sign out before exercising the
    // browser's provider flow, without clearing any other runtime's cookies.
    stage = 'Entra editor sign-in';
    await page.goto(launch.origin + '/Account/Login/LogOff?ReturnUrl=%2FSignIn');
    await page.getByRole('button', { name: 'Demo Microsoft Entra', exact: true }).click();
    await page.getByRole('heading', { name: 'Choose a demo operator', exact: true }).waitFor();
    await page.setViewportSize({ width: 1280, height: 900 });
    await evidence('demo-entra-desktop');
    assert.equal(
      await page
        .locator('[data-persona-chooser]')
        .evaluate((element) => getComputedStyle(element).getPropertyValue('--persona-accent').trim()),
      '#315747',
    );
    await page.setViewportSize({ width: 390, height: 844 });
    await evidence('demo-entra-mobile');
    assert.ok(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      'mobile Entra chooser must fit',
    );
    await page.getByRole('button', { name: 'Continue as Alex Example 01', exact: true }).first().click();
    await page.waitForURL(launch.origin + '/');
    const entraSession = await context.request
      .get(launch.origin + '/_sim/api/session')
      .then((response) => response.json());
    assert.equal(entraSession.contactId, parentSession.contactId);
    assert.ok(entraSession.roles.includes('Workspace Editors'));
    assert.ok(entraSession.provider);
    const parentAfter = await fetch(adminOrigin + '/_sim/api/session', {
      headers: {
        cookie: await context
          .cookies(url)
          .then((cookies) => cookies.map((cookie) => cookie.name + '=' + cookie.value).join('; ')),
      },
    }).then((response) => response.json());
    assert.equal(parentAfter.contactId, parentSession.contactId);
    assert.equal(parentAfter.provider, parentSession.provider);
    stage = 'Entra sign-out';
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.getByRole('link', { name: 'Sign out', exact: true }).click();
    await page.waitForURL(launch.origin + '/');
    assert.equal(
      (await context.request.get(launch.origin + '/_sim/api/session').then((response) => response.json())).signedIn,
      false,
    );
    stage = 'Entra reader sign-in and records';
    await page.goto(launch.origin + '/SignIn');
    await page.getByRole('button', { name: 'Demo Microsoft Entra', exact: true }).click();
    await page.getByRole('button', { name: 'Continue as Alex Demo 01', exact: true }).first().click();
    await page.waitForURL(launch.origin + '/');
    const readerSession = await context.request
      .get(launch.origin + '/_sim/api/session')
      .then((response) => response.json());
    const readerState = await context.request
      .get(launch.origin + '/_sim/api/state?summary=1')
      .then((response) => response.json());
    const readerRecords = await page.evaluate(async (csrf) => {
      const records = await fetch('/_api/accounts?$select=accountid').then((response) => response.json());
      const denied = await fetch('/_api/accounts(' + records.value[0].accountid + ')', {
        method: 'PATCH',
        headers: { 'content-type': 'application/json', __RequestVerificationToken: csrf },
        body: JSON.stringify({ name: 'Denied reader change' }),
      });
      return { rows: records.value.length, writeStatus: denied.status };
    }, readerState.csrf);
    const readerResult = {
      name: readerSession.name,
      roles: readerSession.roles,
      ...readerRecords,
    };
    assert.equal(readerResult.name, 'Alex Demo 01');
    assert.ok(!readerResult.roles.includes('Workspace Editors'));
    assert.equal(readerResult.rows, 12);
    assert.equal(readerResult.writeStatus, 403);
    assert.deepEqual(errors, []);
    if (process.env.PAQVILO_EVIDENCE_DIR)
      await fs.writeFile(
        path.join(process.env.PAQVILO_EVIDENCE_DIR, 'demo-browser-diagnostics.json'),
        JSON.stringify({ errors }, null, 2),
      );

    // Ask the project's own runtime records rather than probing released ports afterwards,
    // which another process on a busy host may already have been given.
    stage = 'runtime status';
    const liveRuntimes = async () => {
      const { stdout } = await promisify(execFile)(
        process.execPath,
        [cli, 'mirage', 'status', '--config', path.join(directory, 'paqvilo.config.yml'), '--json'],
        { cwd: work, env, windowsHide: true },
      );
      const status = JSON.parse(stdout);
      assert.equal(status.action, 'status');
      return status.sessions
        .filter((session) => session.processAlive && session.url)
        .map((session) => new URL(session.url).origin)
        .filter((origin) => [url, launch.origin].includes(origin))
        .sort();
    };
    assert.ok((await liveRuntimes()).includes(url), 'the running demo runtime is recorded for this project');
    stage = 'browser close and demo exit';
    await closeOwnedBrowser();
    const [code] = await exited;
    assert.equal(code, 0, output.text);
    assert.deepEqual(await liveRuntimes(), [], 'the demo stops every Mirage runtime it started');
    stage = 'done';
  },
);

// The demo is three processes above its runtime: the command, the demo and the development command it starts.
test('a killed demo command ends the demo, its browser and its Mirage', async (t) => {
  const work = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-demo-killed-'));
  const directory = path.join(work, 'example');
  const cli = fileURLToPath(new URL('../bin/paqvilo.mjs', import.meta.url));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('PAQVILO_')));
  const ownershipFile = path.join(directory, '.paqvilo', 'mirage', 'sessions.json');
  const runtimes = recordedRuntimeOwner(ownershipFile, { report: (line) => t.diagnostic(line) });
  const channel = process.env.PAQVILO_BROWSER || (process.platform === 'win32' ? 'msedge' : 'chromium');
  const child = spawn(
    process.execPath,
    [cli, 'mirage', 'demo', '--dir', directory, '--headless', '--browser', channel],
    { cwd: work, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
  );
  const output = childOutput(child);
  // The demo and the development command hold the output of the killed command until they have ended.
  const closed = once(child, 'close');
  ownedFixture(t).add(async () => {
    child.kill('SIGKILL');
    // The end of its runtime ends a development command that is still there.
    await runtimes.end();
    await closed;
    await fs.rm(work, { recursive: true, force: true, ...PROFILE_RELEASE_RETRIES });
  });
  await output.waitFor(new RegExp(DEV_READY.replaceAll('.', String.raw`\.`)), { label: 'Demo reporting ready' });
  await runtimes.note();
  const [runtime] = await recordedRuntimes(ownershipFile);
  assert.ok(isAlive(runtime.pid));
  child.kill('SIGKILL');
  await closed;
  while (isAlive(runtime.pid)) await delay(50);
});
