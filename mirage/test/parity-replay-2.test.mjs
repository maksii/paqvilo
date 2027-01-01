// @test-kind parity: replays recorded oracle cases from mirage/test/parity/cases; every expected value is read from a case file built from two or more captures
// One of the replay entry files: support/parity-replay-parts.mjs names them and the case files of each.
import { replayParityDirectory } from '../testing/parity-cases.mjs';
import { replayPartOptions } from './support/parity-replay-parts.mjs';

await replayParityDirectory(replayPartOptions(import.meta.url));
