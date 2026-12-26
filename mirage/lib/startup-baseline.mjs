/**
 * What the journal holds while a host still composes its state (DataStore#initialize). The stages of a start reset and
 * add again much of what the file already has, so they are compared with the file once, when the last one commits. Only
 * the tables and mappings a stage takes are copied (state-tracking.mjs); nothing is hashed.
 */
import { StateTracker } from './state-tracking.mjs';

export class StartupBaseline {
  #tracker;
  #backup;
  /** `state` is what the file holds now; `options` are those of a StateTracker. */
  constructor(state, { copy, ...options }) {
    this.#tracker = StateTracker.install(state, options);
    this.#backup = this.#tracker?.backup() ?? copy(state);
  }
  view() {
    return this.#tracker ? this.#backup.view() : this.#backup;
  }
  close() {
    this.#tracker?.release();
  }
}
