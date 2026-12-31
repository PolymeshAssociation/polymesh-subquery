/**
 * `nft.NFTsFrozenStatusUpdated` (8.2): a freeze is of one token for one holder, whether or not that
 * holder has it, so it is a row of its own, and only its current holder's shows on the token.
 */
import { handleNftsFrozenStatusUpdated } from '../../src/mappings/entities/assets/nftFreezes';
import { meshPortfolioHolderCodec, mockBulkWrites, MockDb, mockStore, namedEvent } from './helpers';

const ASSET = '0xabc123def456';
const ACCOUNT = '5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY';
const PORTFOLIO_HOLDING = `${ASSET}/${TEST_DID}/0`;
const OTHER_HOLDING = `${ASSET}/${TEST_DID}/2`;
const ACCOUNT_HOLDING = `${ASSET}/${ACCOUNT}`;

const token = (id: number) => `${ASSET}/${String(id).padStart(10, '0')}`;
const freezeOf = (holdingId: string, id: number) => `${holdingId}/${String(id).padStart(10, '0')}`;
const inPortfolio = (number = 0) => meshPortfolioHolderCodec(TEST_DID, number).toJSON();

const event = (frozen: boolean, ids: number[], holder: unknown = inPortfolio(), idx = 0) =>
  namedEvent({
    section: 'nft',
    method: 'NFTsFrozenStatusUpdated',
    fields: { caller_did: TEST_DID, holder, nfts: { assetId: ASSET, ids }, frozen },
    specVersion: 8_002_010,
    idx,
  });

describe('handleNftsFrozenStatusUpdated', () => {
  let db: MockDb;

  beforeEach(() => {
    const holding = (id: string, nftCount: number) => ({
      id,
      assetId: ASSET,
      nftCount,
      frozenNftCount: 0,
    });
    const nft = (id: number, holdingId?: string) => ({ id: token(id), assetId: ASSET, holdingId });
    db = mockStore({
      Account: { [ACCOUNT]: { id: ACCOUNT, identityId: TEST_DID } },
      Holding: {
        [PORTFOLIO_HOLDING]: holding(PORTFOLIO_HOLDING, 2),
        [ACCOUNT_HOLDING]: holding(ACCOUNT_HOLDING, 1),
      },
      Nft: {
        [token(1)]: nft(1, PORTFOLIO_HOLDING),
        [token(2)]: nft(2, PORTFOLIO_HOLDING),
        [token(3)]: nft(3, ACCOUNT_HOLDING),
      },
    });
    mockBulkWrites(db, ['Nft', 'NftFreeze']);
  });

  it.each([
    ['a portfolio', inPortfolio(), PORTFOLIO_HOLDING, 1],
    ['an account', { account: ACCOUNT }, ACCOUNT_HOLDING, 3],
  ])('freezes a token held in %s, then unfreezes it', async (_, holder, holdingId, id) => {
    await handleNftsFrozenStatusUpdated(event(true, [id], holder));

    const freezeId = freezeOf(holdingId, id);
    expect(db.NftFreeze).toEqual({
      [freezeId]: expect.objectContaining({
        assetId: ASSET,
        nftId: token(id),
        holdingId,
        createdEventId: '0000001000/0000000000',
      }),
    });
    expect(db.Nft[token(id)].freezeId).toBe(freezeId);
    expect(db.Holding[holdingId].frozenNftCount).toBe(1);

    await handleNftsFrozenStatusUpdated(event(false, [id], holder, 1));

    expect(db.NftFreeze).toEqual({});
    expect(db.Nft[token(id)].freezeId).toBeUndefined();
    expect(db.Holding[holdingId].frozenNftCount).toBe(0);
  });

  it('counts each of several tokens, and only what changed', async () => {
    await handleNftsFrozenStatusUpdated(event(true, [1]));
    // 1 is frozen already, and 3 is held by another
    await handleNftsFrozenStatusUpdated(event(true, [1, 2, 3], inPortfolio(), 1));

    expect(db.Holding[PORTFOLIO_HOLDING].frozenNftCount).toBe(2);
    expect(db.NftFreeze[freezeOf(PORTFOLIO_HOLDING, 1)].createdEventId).toBe(
      '0000001000/0000000000'
    );
    expect(Object.keys(db.NftFreeze)).toHaveLength(3);
    expect(db.Nft[token(3)].freezeId).toBeUndefined();

    await handleNftsFrozenStatusUpdated(event(false, [2, 3], inPortfolio(), 2));

    expect(db.Holding[PORTFOLIO_HOLDING].frozenNftCount).toBe(1);
    expect(Object.keys(db.NftFreeze)).toEqual([freezeOf(PORTFOLIO_HOLDING, 1)]);
  });

  it('opens an empty holding for a holder frozen before it has anything', async () => {
    await handleNftsFrozenStatusUpdated(event(true, [1], inPortfolio(2)));

    expect(db.Holding[OTHER_HOLDING]).toMatchObject({ nftCount: 0, frozenNftCount: 0 });
    expect(db.NftFreeze[freezeOf(OTHER_HOLDING, 1)]).toMatchObject({ holdingId: OTHER_HOLDING });
    expect(db.Nft[token(1)].freezeId).toBeUndefined();
    expect(db.Holding[PORTFOLIO_HOLDING].frozenNftCount).toBe(0);
  });

  it("lifts another holder's freeze without touching the one in effect", async () => {
    await handleNftsFrozenStatusUpdated(event(true, [1]));
    await handleNftsFrozenStatusUpdated(event(true, [1], inPortfolio(2), 1));
    await handleNftsFrozenStatusUpdated(event(false, [1], inPortfolio(2), 2));

    expect(db.Nft[token(1)].freezeId).toBe(freezeOf(PORTFOLIO_HOLDING, 1));
    expect(db.Holding[PORTFOLIO_HOLDING].frozenNftCount).toBe(1);
  });

  it('changes nothing when a token unfrozen was not frozen', async () => {
    await handleNftsFrozenStatusUpdated(event(false, [1], inPortfolio(2)));

    expect(db.Holding[OTHER_HOLDING]).toBeUndefined();
    expect(db.Holding[PORTFOLIO_HOLDING].frozenNftCount).toBe(0);
  });

  it('lifts a freeze that outlived its token', async () => {
    await handleNftsFrozenStatusUpdated(event(true, [1], inPortfolio(2)));
    // redeemed by its holder
    db.Nft[token(1)] = { id: token(1), assetId: ASSET, burnedEventId: '0000001000/0000000001' };

    await handleNftsFrozenStatusUpdated(event(false, [1], inPortfolio(2), 2));

    expect(db.NftFreeze).toEqual({});
    expect(db.Holding[OTHER_HOLDING].frozenNftCount).toBe(0);
  });
});
