import { Codec } from '@polkadot/types/types';
import { SubstrateBlock } from '@subql/types';
import { getSettlementLeg, LegLookups } from '../../src/utils/settlements';

const DID_A = '0x0a'.padEnd(66, '0');
const DID_B = '0x0b'.padEnd(66, '0');
const ASSET = '0x0c'.padEnd(34, '0');
const block = { specVersion: 8_000_000 } as unknown as SubstrateBlock;

const lookups = {
  holderOf: async (did: string) => ({ identityId: did, number: 0 }),
  assetOf: async (assetId: string) => ({ assetId, ticker: undefined }),
  isAsset: async () => true,
} as unknown as LegLookups;

const legsOf = (legs: unknown[]) =>
  getSettlementLeg(
    { toString: () => JSON.stringify(legs) } as unknown as Codec,
    block,
    '1',
    '1/0',
    lookups
  );

/** a leg can be affirmed in the block that creates it, so what is held in memory is added up */
describe('getSettlementLeg', () => {
  it.each([
    ['a number', 5],
    ['hex text', '0x05'],
  ])('reads an amount given as %s as a bigint', async (_, amount) => {
    const [leg] = await legsOf([
      { fungible: { sender: DID_A, receiver: DID_B, assetId: ASSET, amount } },
    ]);

    expect(leg.amount).toBe(BigInt(5));
  });

  it('reads the ids of tokens as bigints', async () => {
    const [leg] = await legsOf([
      { nonFungible: { sender: DID_A, receiver: DID_B, nfts: { assetId: ASSET, ids: [1, 2] } } },
    ]);

    expect(leg.nftIds).toEqual([BigInt(1), BigInt(2)]);
    expect(leg.amount).toBeUndefined();
  });
});
