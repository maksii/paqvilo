// @test-kind contract: whoever names an unknown persona gets the closest keys and a bounded list of the others, wherever the name is given (mirage/docs/persona-catalog.md)
import test from 'node:test';
import assert from 'node:assert/strict';
import { personaChoices } from '../lib/close-matches.mjs';
import { validatePersonaCatalog } from '../lib/persona-catalog.mjs';
import { createPersonaSession } from '../testing/personas.mjs';
import { contactId, personaFixture } from './fixtures/persona-catalog.mjs';

const personas = (count) =>
  Array.from({ length: count }, (_, index) => ({ key: `person-${index}`, label: `P${index}` }));
const listed = (message) => /Available personas: (.*?)(?: and (\d+) more)?\.(?:<|$)/.exec(message);

test('hundreds of personas are listed closest first and cut', () => {
  const message = personaChoices('persn-142', personas(300));
  assert.match(message, /^Closest keys: person-142, /);
  const [, names, more] = listed(message);
  assert.equal(names.split(', ').length, 20);
  assert.equal(names.split(', ')[0], 'person-142');
  assert.equal(more, '280');
});

test('few personas are all listed, and none are said to be missing', () => {
  assert.equal(personaChoices('nope', personas(2)), 'Available personas: person-0, person-1.');
  assert.equal(personaChoices('nope', []), 'No personas are configured.');
});

test('a startup profile, the administration, sign-in and the test helper refuse an unknown persona alike', async (t) => {
  const { app, call } = await personaFixture(t);
  const check = (message) => {
    assert.match(message, /Unknown persona (?:"|&quot;)persn-3(?:"|&quot;)\. Closest keys: person-3/);
    assert.equal(listed(message)[1].split(', ').length, 20);
  };
  const launched = await call('/personas/launch', 'POST', { personaKey: 'persn-3' });
  assert.equal(launched.response.status, 404);
  check(launched.value.error.message);
  check(await (await fetch(`${app.url}/_sim/sign-in?persona=persn-3`)).text());
  await assert.rejects(createPersonaSession({ origin: app.url, personaKey: 'persn-3' }), (error) => {
    check(error.message);
    return true;
  });
  const scenario = await call('/personas/launch', 'POST', { scenario: 'nope' });
  assert.equal(scenario.response.status, 404);
  assert.match(
    scenario.value.error.message,
    /Unknown persona scenario "nope"\. (?:Available persona scenarios: |No persona )/,
  );
  await assert.rejects(
    personaFixture(t, {
      startupProfile: { name: 'team', datasets: [], companionServices: [], defaultPersona: 'persn-3' },
    }),
    (error) => {
      assert.match(error.message, /^Startup profile team: defaultPersona: Unknown persona/);
      check(error.message);
      return true;
    },
  );
});

test('a scenario of a catalogue names the personas it can use', () => {
  const catalogue = {
    version: 1,
    groups: [{ id: 'team', label: 'Team' }],
    personas: [{ key: 'buyer', label: 'Buyer', group: 'team', contactId: '11111111-1111-4111-8111-111111111111' }],
    scenarios: [{ id: 'order', label: 'Order', group: 'team', persona: 'byer' }],
  };
  assert.throws(() => validatePersonaCatalog(catalogue), {
    message: /"byer" is not a declared persona\. Close matches: buyer\. Available personas: buyer\./,
  });
});

// @test-kind contract: a declared persona without an active contact row is named with its contact, not called unknown (mirage/docs/persona-catalog.md)
test('a persona whose contact is missing or inactive is refused with its catalogue and contact ID', async (t) => {
  const { app, call, initial } = await personaFixture(t);
  const next = 'Add the contact with a startup preset or a dataset of the profile.';
  const missing = [
    ['state-missing', 'the persona catalogue of the state', contactId(160)],
    ['pack-missing-one', 'the data pack persona-fixture', contactId(161)],
  ];
  for (const [key, source, id] of missing) {
    const refusal = `Persona "${key}" is declared by ${source}, but its contact ${id} is not in the state. ${next}`;
    const launched = await call('/personas/launch', 'POST', { personaKey: key });
    assert.deepEqual([launched.response.status, launched.value.error.message], [404, refusal]);
    const page = await fetch(`${app.url}/_sim/sign-in?persona=${key}`);
    assert.equal(page.status, 404);
    assert.match(await page.text(), new RegExp(`its contact ${id} is not in the state`));
    await assert.rejects(createPersonaSession({ origin: app.url, personaKey: key }), {
      message: new RegExp(`its contact ${id} is not in the state`),
    });
  }
  const startupProfile = { name: 'team', datasets: [], companionServices: [], defaultPersona: 'pack-missing-one' };
  await assert.rejects(personaFixture(t, { startupProfile }), {
    message: /^Startup profile team: defaultPersona: Persona "pack-missing-one" is declared by the data pack /,
  });
  // The row is there, so the next step is to activate it.
  const contact = initial.tables.contact.map((row, index) => (index === 2 ? { ...row, statecode: 1 } : row));
  const inactive = await personaFixture(t, { initial: { ...initial, tables: { ...initial.tables, contact } } });
  const refused = await inactive.call('/personas/launch', 'POST', { personaKey: 'person-3' });
  assert.equal(refused.response.status, 404);
  assert.match(
    refused.value.error.message,
    new RegExp(
      `^Persona "person-3" is declared by the persona catalogue of the state, but its contact ${contactId(3)} is inactive\\. Activate`,
    ),
  );
});
