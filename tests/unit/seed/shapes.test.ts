/**
 * The shape the seed checks an item against is the one the storage survey recorded for that
 * runtime: the live registry, built with the chain's type bundle, describes it the same way as the
 * survey's metadata-only one.
 */
import eventHistory from '../../fixtures/event-history.json';
import history from '../../fixtures/storage-history.json';
import { shapeKey, shapeOf } from '../../../src/seed/shapes';
import { findStorage } from '../../../src/utils/legacyQuery';
import { fakeChain } from './fakeChain';

type Range = {
  from: number;
  to: number | null;
  keys: string[];
  value: string;
  hashers: string[];
  chains: string[];
  joined?: Record<string, number>;
};
const items = history as unknown as Record<string, { ranges: Range[] }>;

const rangeAt = (item: string, spec: number): Range | undefined =>
  items[item]?.ranges.find(r => r.from <= spec && (r.to === null || spec <= r.to));

/** The chains that ran `spec`: these metadata are one of theirs */
const chainsAt = (spec: number): string[] =>
  Object.entries(eventHistory.chains)
    .filter(([, { runtimes }]) => runtimes.some(({ specVersion }) => specVersion === spec))
    .map(([chain]) => chain);

/** Whether a chain that ran `spec` had no `item` then: it runs only on the other, or gained it later */
const absentOnAChainAt = (item: string, spec: number): boolean => {
  const { chains, joined = {} } = rangeAt(item, spec) as Range;
  return chainsAt(spec).some(chain => !chains.includes(chain) || (joined[chain] ?? 0) > spec);
};

const surveyed = (item: string, spec: number): string | undefined => {
  const range = rangeAt(item, spec);
  return range && shapeKey(range);
};

describe.each([3_001, 5_000_003, 6_002_010, 7_002_000, 8_000_020, 8_001_020])(
  'at spec %i',
  spec => {
    beforeAll(() => {
      fakeChain(spec);
    });

    it.each(Object.keys(items).filter(item => surveyed(item, spec)))(
      '%s has its surveyed shape',
      item => {
        const [section, name] = item.split('.');
        const storage = findStorage(section, name);
        // these metadata are one chain's, which may not have an item the other has at this spec
        if (!storage && absentOnAChainAt(item, spec)) {
          return;
        }

        expect(storage && shapeOf(storage)).toBe(surveyed(item, spec));
      }
    );
  }
);
