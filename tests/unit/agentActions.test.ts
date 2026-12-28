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

describe('a checkpoint', () => {
  const created = (caller: unknown) =>
    tupleEvent({
      section: 'checkpoint',
      method: 'CheckpointCreated',
      data: [caller, codec(ASSET_ID), codec(1), codec(100), codec(1_700_000_000_000)],
    });

  it('is an agent action when an agent created it', async () => {
    expect(await actionsOf(created(codec(AGENT)))).toEqual([
      expect.objectContaining(action('checkpoint', 'CheckpointCreated')),
    ]);
  });

  it('is none when its schedule did', async () => {
    expect(await actionsOf(created(NONE))).toEqual([]);
  });
});

describe("an update of an asset's identifiers", () => {
  const record = (method: string) => ({ event: { section: 'asset', method, data: [] } });
  const updated = (previous: string) =>
    tupleEvent({
      section: 'asset',
      method: 'IdentifiersUpdated',
      data: [codec(AGENT), codec(ASSET_ID), codec([])],
      idx: 1,
      events: [record(previous), record('IdentifiersUpdated')],
    });

  it('is an agent action when an agent made it', async () => {
    expect(await actionsOf(updated('AssetRenamed'))).toEqual([
      expect.objectContaining(action('asset', 'IdentifiersUpdated')),
    ]);
  });

  it('is none when it is part of creating the asset', async () => {
    expect(await actionsOf(updated('AssetCreated'))).toEqual([]);
  });
});

describe('calls anyone can make', () => {
  it.each(['PreApprovedAsset', 'RemovePreApprovedAsset'])(
    'asset.%s is no agent action',
    async method => {
      const event = tupleEvent({
        section: 'asset',
        method,
        data: [codec(HOLDER_DID), codec(ASSET_ID)],
      });

      expect(await actionsOf(event)).toEqual([]);
    }
  );

  it("a holder's ballot vote is no agent action", async () => {
    const event = tupleEvent({
      section: 'corporateBallot',
      method: 'VoteCast',
      data: [codec(HOLDER_DID), caId, codec([])],
    });

    expect(await actionsOf(event)).toEqual([]);
  });
});

describe('governance and settlement', () => {
  it.each(['AssetAffirmationExemption', 'RemoveAssetAffirmationExemption'])(
    'asset.%s, which only governance can cause, is no agent action',
    async method => {
      const event = tupleEvent({ section: 'asset', method, data: [codec(ASSET_ID)] });

      expect(await actionsOf(event)).toEqual([]);
    }
  );

  it('a settlement refused for its venue is no agent action', async () => {
    const event = tupleEvent({
      section: 'settlement',
      method: 'VenueUnauthorized',
      data: [codec(HOLDER_DID), codec(ASSET_ID), codec(1)],
    });

    expect(await actionsOf(event)).toEqual([]);
  });
});
