// @test-kind contract: Paqvilo's `platform` settings for joins; what an organization with a raised join limit answers is not recorded
import test from 'node:test';
import assert from 'node:assert/strict';
import { DataStore } from '../lib/data.mjs';
import { initial } from './fixtures/platform-experiments.mjs';

const outerJoins = (count) =>
  `<fetch><entity name="item"><attribute name="itemid"/>${Array.from(
    { length: count },
    (_, index) => `<link-entity name="item" from="itemid" to="itemid" link-type="outer" alias="j${index}"/>`,
  ).join('')}</entity></fetch>`;

async function storeWith(platformOverrides) {
  const store = new DataStore({ state: initial() });
  await store.replaceState({ ...store.snapshot(), simulator: { ...store.state.simulator, platformOverrides } });
  return {
    answers: (count) => assert.equal(store.fetchXml(outerJoins(count)).entities.length, 1, `${count} joins`),
    refuses: (count) =>
      assert.throws(
        () => store.fetchXml(outerJoins(count)),
        (error) => error.details.innerCode === '0x8004430d',
        `${count} joins`,
      ),
  };
}

test('a raised QueryLinkEntityLimit alone stops at 27 joins, because the limit of joins and filter links stays', async () => {
  const { answers, refuses } = await storeWith({ QueryLinkEntityLimit: 75 });
  answers(27);
  refuses(28);
});

test('with both limits raised a query takes as many joins as they allow', async () => {
  const { answers, refuses } = await storeWith({ QueryLinkEntityLimit: 75, FetchLinkAndFilterLimit: 75 });
  answers(28);
  answers(75);
  refuses(76);
});
