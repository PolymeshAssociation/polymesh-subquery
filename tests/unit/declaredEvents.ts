/**
 * Every event a mainnet or testnet runtime has declared, for the tests that hold a list of events
 * against it. Not a test file. `eventCoverage.test.ts` says how to refresh it.
 */
import fs from 'node:fs';
import path from 'node:path';
import history from '../fixtures/event-history.json';

interface Range {
  from: number;
  to: number;
}

export const declared = history.events as Record<string, Range[]>;

/** module -> event -> the spec version that first declared it */
export const byModule: Record<string, Map<string, number>> = {};
Object.entries(declared).forEach(([key, ranges]) => {
  const [module, event] = key.split('.');
  byModule[module] = byModule[module] ?? new Map();
  byModule[module].set(event, Math.min(...ranges.map(r => r.from)));
});

/**
 * A released runtime no surveyed chain has upgraded to yet is known only from its arity fixture,
 * captured from the release's metadata. Its events count as declared until the survey catches up.
 */
const ARITY_DIR = path.join(__dirname, '..', 'fixtures', 'event-arity');
const surveyed = Math.max(
  ...Object.values(history.chains).flatMap(chain => chain.runtimes.map(r => r.specVersion))
);
const captured: {
  specVersion: number;
  modules: Record<string, object>;
  otherEvents?: Record<string, string[]>;
  updateReasons?: string[];
}[] = fs
  .readdirSync(ARITY_DIR)
  .filter(name => name.endsWith('.json'))
  .map(name => JSON.parse(fs.readFileSync(path.join(ARITY_DIR, name), 'utf8')));

/** What a balance or holdings update can be for, in the newest captured runtime */
export const [{ updateReasons }] = [...captured].sort((a, b) => b.specVersion - a.specVersion);

captured
  .filter(({ specVersion }) => specVersion > surveyed)
  .forEach(({ specVersion, modules, otherEvents = {} }) => {
    const names = Object.entries(modules).map(([module, events]) => [module, Object.keys(events)]);
    [...names, ...Object.entries(otherEvents)].forEach(([module, events]: [string, string[]]) => {
      byModule[module] = byModule[module] ?? new Map();
      events.forEach(event => {
        if (!byModule[module].has(event)) byModule[module].set(event, specVersion);
      });
    });
  });
