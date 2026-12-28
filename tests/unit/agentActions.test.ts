/**
 * Events that record an agent's action only sometimes: the same event also reports what holders,
 * governance or the chain itself did.
 */
import { mapExternalAgentAction } from '../../src/mappings/entities/externalAgents/mapExternalAgentAction';
import { codec, mockStore, namedEvent, tupleEvent } from './helpers';

const ASSET_ID = '0x1234567890abcdef1234567890abcdef';
const AGENT = TEST_DID;
const HOLDER_DID = `0x${'22'.repeat(32)}`;
const HOLDER = codec({ Portfolio: { did: HOLDER_DID, kind: { Default: null } } });
const NONE = codec('', { isEmpty: true });
const NFTS = codec({ assetId: ASSET_ID, ids: [1] });

const ISSUED = codec({ issued: { fundingRoundName: null } });
const REDEEMED = codec({ redeemed: null });
const TRANSFERRED = codec({ transferred: { instructionId: 1, instructionMemo: null } });
const CONTROLLER_TRANSFER = codec({ controllerTransfer: null });

/** A struct codec, which is a `Map` of its fields */
const caId = Object.assign(new Map([['assetId', codec(ASSET_ID)]]), codec({ localId: 0 }));

const actionsOf = async (event: Parameters<typeof mapExternalAgentAction>[0]): Promise<any[]> => {
  const db = mockStore();
  await mapExternalAgentAction(event);
  return Object.values(db.AssetAgentAction ?? {});
};

const action = (palletName: string, eventId: string) => ({
  assetId: ASSET_ID,
  callerId: AGENT,
  palletName,
  eventId,
});

describe('a fungible balance update', () => {
  const update = (reason: unknown) =>
    tupleEvent({
      section: 'asset',
      method: 'AssetBalanceUpdated',
      data: [codec(AGENT), codec(ASSET_ID), codec(5), NONE, HOLDER, reason],
    });

  it.each([
    ['Issued', ISSUED],
    ['Redeemed', REDEEMED],
  ])('is an agent action when tokens were %s', async (eventId, reason) => {
    expect(await actionsOf(update(reason))).toEqual([
      expect.objectContaining(action('asset', eventId)),
    ]);
  });

  it('is none when tokens were transferred', async () => {
    expect(await actionsOf(update(TRANSFERRED))).toEqual([]);
  });

  it('is none for a controller transfer, which has an event of its own', async () => {
    expect(await actionsOf(update(CONTROLLER_TRANSFER))).toEqual([]);
  });
});

describe.each([
  ['NFTPortfolioUpdated', 7_004_001],
  ['NFTHoldingsUpdated', 8_002_010],
])('%s', (method, specVersion) => {
  const update = (reason: unknown, spec = specVersion) =>
    tupleEvent({
      section: 'nft',
      method,
      data: [codec(AGENT), NFTS, NONE, HOLDER, reason],
      specVersion: spec,
    });

  it.each([
    ['IssuedNFT', ISSUED],
    ['RedeemedNFT', REDEEMED],
  ])('is recorded as %s', async (eventId, reason) => {
    expect(await actionsOf(update(reason))).toEqual([
      expect.objectContaining(action('nft', eventId)),
    ]);
  });

  it('is no agent action when the tokens were transferred', async () => {
    expect(await actionsOf(update(TRANSFERRED))).toEqual([]);
  });
});

describe('an NFT controller transfer', () => {
  const update = (specVersion: number) =>
    tupleEvent({
      section: 'nft',
      method: 'NFTHoldingsUpdated',
      data: [codec(AGENT), NFTS, HOLDER, HOLDER, CONTROLLER_TRANSFER],
      specVersion,
    });

  it('is recorded from the holdings update up to 8.1.2', async () => {
    expect(await actionsOf(update(8_001_020))).toEqual([
      expect.objectContaining(action('nft', 'ControllerTransfer')),
    ]);
  });

  it('is left to its own event from 8.1.3', async () => {
    expect(await actionsOf(update(8_001_030))).toEqual([]);
  });
});

describe('a benefit paid from a distribution', () => {
  const paid = (caller: string, holder: string) =>
    tupleEvent({
      section: 'capitalDistribution',
      method: 'BenefitClaimed',
      data: [codec(caller), codec(holder), caId, codec({}), codec(3), codec(0)],
    });

  it('is an agent action when an agent pushed it to the holder', async () => {
    expect(await actionsOf(paid(AGENT, HOLDER_DID))).toEqual([
      expect.objectContaining(action('capitaldistribution', 'BenefitClaimed')),
    ]);
  });

  it('is none when the holder claimed it', async () => {
    expect(await actionsOf(paid(HOLDER_DID, HOLDER_DID))).toEqual([]);
  });
});

describe('creating an asset', () => {
  it("is recorded as its creator's action", async () => {
    const event = tupleEvent({
      section: 'asset',
      method: 'AssetCreated',
      data: [codec(AGENT), codec(ASSET_ID), codec(true), codec('EquityCommon'), codec(AGENT)],
    });

    expect(await actionsOf(event)).toEqual([
      expect.objectContaining(action('asset', 'AssetCreated')),
    ]);
  });
});

describe('an NFT freeze', () => {
  it('is an agent action', async () => {
    const event = namedEvent({
      section: 'nft',
      method: 'NFTsFrozenStatusUpdated',
      fields: {
        callerDid: AGENT,
        holder: {},
        nfts: { assetId: ASSET_ID, ids: [1] },
        frozen: true,
      },
      specVersion: 8_002_010,
    });

    expect(await actionsOf(event)).toEqual([
      expect.objectContaining(action('nft', 'NFTsFrozenStatusUpdated')),
    ]);
  });
});
