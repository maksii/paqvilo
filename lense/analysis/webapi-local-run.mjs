// What the requests of a site still lack in a run with the project's corrections (PP-API-006). A correction resolves a
// finding only when the whole corrected request fits the whole corrected field list: an entry can also take a column away,
// and corrected code can ask for another one.

const nameKey = ({ column, option }) => JSON.stringify([column, option === '$ref']);
const settingKey = ({ list }) => list.setting.toLowerCase();
const useKey = (use) => `${settingKey(use)} ${nameKey(use)}`;

/**
 * The local run of one site. `units` are its sources of page code, `changed` the corrected ones (code-corrections.mjs) and
 * `found` the uses that the findings report. `site` checks the requests of the portal and `local` those of the corrected
 * site, whose `withList(list, value)` gives one field list another value. `lacking(unit, check)` gives what the requests of
 * a unit lack, and `isUnused(unit, place)` tells code that nothing uses.
 */
export class LocalRun {
  constructor({ units, changed, found, site, local, lacking, isUnused }) {
    Object.assign(this, { units, changed, site, local, lacking, isUnused });
    this.found = new Map(
      [...Map.groupBy(found, ({ unit }) => unit)].map(([unit, own]) => [unit, Map.groupBy(own, useKey)]),
    );
    this.asked = new Map();
  }

  /**
   * What the run lacks of a finding, and what its corrections break. With `value` the field list of the finding holds that
   * text instead of its corrected one. What another finding reports is left to that one.
   */
  lacks(group, value) {
    const check = value === undefined ? this.local : this.local.withList(group.list, value);
    const own = {
      ...group,
      uses: new Set(group.uses),
      requests: new Set(group.uses.map(({ request }) => request)),
      units: new Set(group.uses.map(({ unit }) => unit)),
    };
    return this.units.flatMap((unit) =>
      this.lacking(this.changed.get(unit)?.unit ?? unit, check).filter((use) => this.concerns(own, unit, use)),
    );
  }

  concerns(group, unit, use) {
    const isChanged = this.changed.has(unit);
    // The requests of a corrected text cannot be told one by one, so they all stand for those of the source.
    const isPart = isChanged ? group.units.has(unit) : group.requests.has(use.request);
    const isOwnList = settingKey(use) === settingKey(group);
    if (!isPart && !isOwnList) return false;
    const key = useKey(use);
    const sameName = this.found.get(unit)?.get(key) ?? [];
    const reported = sameName.filter(({ request }) => isChanged || request === use.request);
    if (reported.length) return reported.some((own) => group.uses.has(own));
    if (isChanged) return !this.sourceAsks(unit).has(key);
    return isPart || group.isUnused || !this.isUnused(unit, use.place);
  }

  /** What the source of a unit lacks, also in a text that it only sends as data, which a corrected text does not show. */
  sourceAsks(unit) {
    if (!this.asked.has(unit)) this.asked.set(unit, new Set(this.lacking(unit, this.site).map(useKey)));
    return this.asked.get(unit);
  }

  /** The entries that change the code of a use, when the changed code asks for that name no more; else undefined. */
  codeEntries(use, lacking) {
    const changed = this.changed.get(use.unit);
    const isLeft = lacking.some((own) => own.unit === changed?.unit && useKey(own) === useKey(use));
    return isLeft ? undefined : changed?.entries;
  }
}
