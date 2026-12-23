import { readFileSync } from 'fs';
import { join } from 'path';

const schema = readFileSync(join(__dirname, '../../schema.graphql'), 'utf8');

/**
 * Numbers a transaction's sender picks: a receipt's is a `u64`, and a settlement's or a PIP's block a
 * `u32`, both wider than the signed 32-bit column an `Int` gets.
 */
describe('numbers the sender of a transaction chooses', () => {
  it.each([
    ['OffChainReceipt', 'uid'],
    ['Instruction', 'endBlock'],
    ['Instruction', 'endAfterBlock'],
    ['Proposal', 'executionScheduledAt'],
    ['Proposal', 'expiresAt'],
  ])('%s.%s is a BigInt', (entity, field) => {
    const body = new RegExp(`^type ${entity} @entity \\{([\\s\\S]*?)^\\}`, 'm').exec(schema)?.[1];
    expect(new RegExp(`^  ${field}: (\\w+)`, 'm').exec(body ?? '')?.[1]).toBe('BigInt');
  });
});
