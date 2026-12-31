/** The locks the chain keeps on a holder's assets, added and removed as what makes them does. */
import { lockAssets, releaseAssets } from '../../src/mappings/entities/assets/assetLocks';
import { extractArgs } from '../../src/mappings/entities/common';
import { codec, MockDb, mockBulkWrites, mockStore, tupleEvent } from './helpers';

const ASSET = '0xa3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3';
const PORTFOLIO = `${TEST_DID}/1`;
const HOLDING = `${ASSET}/${PORTFOLIO}`;
const TOKEN = `${ASSET}/0000000007`;

const at = extractArgs(
  tupleEvent({ section: 'settlement', method: 'InstructionAffirmed', data: [codec('')], idx: 3 })
);
const units = (amount: number) => ({ assetId: ASSET, holderId: PORTFOLIO, amount: BigInt(amount) });
const token = { assetId: ASSET, holderId: PORTFOLIO, nftIds: [BigInt(7)], instructionId: 'i1' };

describe('asset locks', () => {
  let db: MockDb;

  beforeEach(() => {
    db = mockStore({
      Holding: { [HOLDING]: { id: HOLDING, locked: BigInt(5), lockedNftCount: 0 } },
      Nft: { [TOKEN]: { id: TOKEN, assetId: ASSET, nftId: BigInt(7), holdingId: HOLDING } },
    });
    mockBulkWrites(db, 'Nft');
  });

  it('adds every lock on one holding', async () => {
    await lockAssets([units(10), units(20)], at);

    expect(db.Holding[HOLDING]).toMatchObject({
      locked: BigInt(35),
      updatedEventId: at.blockEventId,
    });
  });

  it('removes a lock', async () => {
    await releaseAssets([units(3)], at);

    expect(db.Holding[HOLDING].locked).toBe(BigInt(2));
  });

  it('locks a token for its instruction, and unlocks it', async () => {
    await lockAssets([token], at);
    expect(db.Holding[HOLDING].lockedNftCount).toBe(1);
    expect(db.Nft[TOKEN]).toMatchObject({ lockedById: 'i1', updatedEventId: at.blockEventId });

    await releaseAssets([token], at);
    expect(db.Holding[HOLDING].lockedNftCount).toBe(0);
    expect(db.Nft[TOKEN].lockedById).toBeUndefined();
  });

  it('writes nothing for a lock of nothing', async () => {
    await lockAssets([units(0)], at);

    expect(db.Holding[HOLDING].updatedEventId).toBeUndefined();
  });

  it('stops at zero and records an anomaly when more is released than is locked', async () => {
    await releaseAssets([units(6)], at);

    expect(db.Holding[HOLDING].locked).toBe(BigInt(0));
    expect(Object.values(db.IndexerAnomaly)).toHaveLength(1);
  });

  it('records an anomaly for a holding the index lacks', async () => {
    await lockAssets([{ ...units(1), holderId: `${TEST_DID}/9` }], at);

    expect(Object.keys(db.Holding)).toEqual([HOLDING]);
    expect(Object.values(db.IndexerAnomaly)[0]).toMatchObject({ kind: 'MissingReferencedEntity' });
  });
});
