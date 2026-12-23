/**
 * An NFT collection's keys, and the value each token is minted with for each of them. No event
 * carries either, so both are read from the chain: the keys once, and a collection's mints in a
 * block together.
 */
import { TypeRegistry } from '@polkadot/types';
import {
  handleNftCollectionCreated,
  handleNftHoldingsUpdates,
} from '../../src/mappings/entities/assets/mapNfts';
import { getAssetId } from '../../src/utils';
import {
  codec,
  meshPortfolioHolderCodec,
  mockBulkWrites,
  MockDb,
  mockStore,
  tupleEvent,
} from './helpers';

const ASSET = '0x1234567890abcdef1234567890abcdef';
const OTHER = '0xfedcba0987654321fedcba0987654321';
const DID_A = '0x0a'.padEnd(66, '0');
const DID_B = '0x0b'.padEnd(66, '0');

const collection = (id: string, collectionId?: number) => ({
  id,
  totalSupply: BigInt(0),
  totalTransfers: BigInt(0),
  holderCount: 0,
  isNftCollection: collectionId !== undefined,
  nftCollectionId: collectionId === undefined ? undefined : BigInt(collectionId),
});

const keyRows = (assetId: string, keys: string[]) =>
  Object.fromEntries(
    keys.map(key => {
      const id = `${assetId}/${key}`;
      return [id, { id, assetId, keyId: key.startsWith('Global') ? key : id }];
    })
  );

const created = (assetId: string, collectionId: number) =>
  tupleEvent({
    section: 'nft',
    method: 'NftCollectionCreated',
    blockNumber: '500',
    data: [codec(DID_A), codec(assetId), codec(collectionId)],
  });

type Event = ReturnType<typeof tupleEvent>;

/** The events as their handlers receive them when they share a block */
const inOneBlock = (events: Event[]): Event[] => {
  const { block } = events[0];
  (block as any).events = events.map(({ event }) => ({ event }));
  return events.map((event, idx) => ({ ...event, idx, block } as Event));
};

/** One event of a block that holds only it, unless `inOneBlock` puts it with others */
const nftEvent = (
  reason: 'issued' | 'redeemed' | 'transferred',
  ids: number[],
  asset = ASSET
): Event =>
  inOneBlock([
    tupleEvent({
      section: 'nft',
      method: 'NFTHoldingsUpdated',
      blockNumber: '500',
      data: [
        codec(DID_A),
        codec({ assetId: asset, ids }),
        reason === 'issued' ? codec(undefined) : meshPortfolioHolderCodec(DID_A, 0),
        reason === 'redeemed'
          ? codec(undefined)
          : meshPortfolioHolderCodec(reason === 'issued' ? DID_A : DID_B, 0),
        codec(
          reason === 'transferred'
            ? { transferred: { instructionId: '7', instructionMemo: null } }
            : { [reason]: null }
        ),
      ],
    }),
  ])[0];

let db: MockDb;
const collectionKeys = jest.fn();
const multi = jest.fn();

/** What the chain holds for a token and key, so a value on the wrong row shows */
const valueOf = (nftId: number, key: string) => `${nftId}:${key.replace('/', '')}`;

type MultiKey = [[bigint, number], Record<string, string>];
const answer = (keys: MultiKey[]) =>
  Promise.resolve(
    keys.map(([[, nftId], key]) => codec(valueOf(nftId, Object.entries(key)[0].join('/'))))
  );

beforeEach(() => {
  db = mockStore({
    Asset: { [ASSET]: collection(ASSET, 54), [OTHER]: collection(OTHER, 55) },
    NftCollectionKey: {
      ...keyRows(ASSET, ['Global/5', 'Local/2']),
      ...keyRows(OTHER, ['Local/1']),
    },
  });
  mockBulkWrites(db, ['Nft', 'NftCollectionKey', 'NftMetadata']);
  multi.mockImplementation(answer);
  (globalThis as any).api.query = { nft: { collectionKeys, metadataValue: { multi } } };
});

describe('a collection', () => {
  beforeEach(() => {
    db['Asset'][ASSET] = collection(ASSET);
    db['NftCollectionKey'] = {};
  });

  it('is stored with its id and a link to each of its keys', async () => {
    collectionKeys.mockResolvedValue(codec([{ global: 5 }, { local: 2 }]));

    await handleNftCollectionCreated(created(ASSET, 54));

    expect(collectionKeys).toHaveBeenCalledWith(BigInt(54));
    expect(db['Asset'][ASSET]).toMatchObject({
      isNftCollection: true,
      nftCollectionId: BigInt(54),
    });
    expect(Object.keys(db['NftCollectionKey'])).toEqual([`${ASSET}/Global/5`, `${ASSET}/Local/2`]);
    expect(db['NftCollectionKey'][`${ASSET}/Global/5`]).toMatchObject({
      assetId: ASSET,
      keyId: 'Global/5',
    });
    expect(db['NftCollectionKey'][`${ASSET}/Local/2`].keyId).toBe(`${ASSET}/Local/2`);
  });

  it('may have no keys', async () => {
    collectionKeys.mockResolvedValue(codec([]));

    await handleNftCollectionCreated(created(ASSET, 54));

    expect(db['Asset'][ASSET].nftCollectionId).toBe(BigInt(54));
    expect(db['NftCollectionKey']).toEqual({});
  });

  it('fails its block when its keys cannot be fetched, so it is retried', async () => {
    collectionKeys.mockRejectedValue(new Error('1006: Abnormal Closure'));

    await expect(handleNftCollectionCreated(created(ASSET, 54))).rejects.toThrow('Abnormal');
  });

  it.each([
    ['do not decode', () => Promise.reject(new Error('Unable to decode storage nft.x'))],
    ['are of an unknown scope', () => Promise.resolve(codec([{ regional: 1 }]))],
  ])('is stored without its keys, with an anomaly, when they %s', async (_, read) => {
    collectionKeys.mockImplementation(read);

    await handleNftCollectionCreated(created(ASSET, 54));

    expect(db['Asset'][ASSET].nftCollectionId).toBe(BigInt(54));
    expect(db['NftCollectionKey']).toEqual({});
    expect(Object.values(db['IndexerAnomaly'])).toHaveLength(1);
  });
});

describe("a token's metadata", () => {
  const values = () =>
    Object.fromEntries(
      Object.entries(db['NftMetadata'] ?? {}).map(([id, { value }]) => [id, value])
    );
  const handleAll = async (events: Event[]) => {
    for (const event of events) {
      await handleNftHoldingsUpdates(event);
    }
  };

  it('is one row per key of its collection, linked to the token and the key', async () => {
    await handleNftHoldingsUpdates(nftEvent('issued', [1, 2]));

    expect(values()).toEqual({
      [`${ASSET}/0000000001/Global/5`]: '1:Global5',
      [`${ASSET}/0000000001/Local/2`]: '1:Local2',
      [`${ASSET}/0000000002/Global/5`]: '2:Global5',
      [`${ASSET}/0000000002/Local/2`]: '2:Local2',
    });
    expect(db['NftMetadata'][`${ASSET}/0000000002/Local/2`]).toMatchObject({
      nftId: `${ASSET}/0000000002`,
      assetId: ASSET,
      keyId: `${ASSET}/Local/2`,
    });
  });

  it("is read once for all of a collection's mints in a block", async () => {
    await handleAll(
      inOneBlock([nftEvent('issued', [1]), nftEvent('issued', [2]), nftEvent('issued', [3])])
    );

    expect(multi).toHaveBeenCalledTimes(1);
    expect(multi.mock.calls[0][0]).toHaveLength(6);
    expect(multi.mock.calls[0][0][0]).toEqual([[BigInt(54), 1], { Global: '5' }]);
    expect(Object.keys(values())).toHaveLength(6);
  });

  it('is read once per collection when two mint in one block', async () => {
    await handleAll(
      inOneBlock([
        nftEvent('issued', [1]),
        nftEvent('issued', [1], OTHER),
        nftEvent('issued', [2]),
        nftEvent('issued', [2], OTHER),
      ])
    );

    expect(multi).toHaveBeenCalledTimes(2);
    expect(values()).toMatchObject({
      [`${ASSET}/0000000002/Local/2`]: '2:Local2',
      [`${OTHER}/0000000002/Local/1`]: '2:Local1',
    });
  });

  it('is read for a collection created earlier in the same block', async () => {
    db['Asset'][ASSET] = collection(ASSET);
    db['NftCollectionKey'] = {};
    collectionKeys.mockResolvedValue(codec([{ local: 9 }]));
    const [creation, mint] = inOneBlock([created(ASSET, 54), nftEvent('issued', [1])]);

    await handleNftCollectionCreated(creation);
    await handleNftHoldingsUpdates(mint);

    expect(values()).toEqual({ [`${ASSET}/0000000001/Local/9`]: '1:Local9' });
  });

  it('puts every value of a large batch on its own token and key', async () => {
    const keys = ['Global/5', 'Local/1', 'Local/2', 'Local/10'];
    db['NftCollectionKey'] = keyRows(ASSET, keys);
    const ids = Array.from({ length: 100 }, (_, i) => i + 1);

    await handleAll(inOneBlock(ids.map(id => nftEvent('issued', [id]))));

    expect(multi).toHaveBeenCalledTimes(1);
    expect(values()).toEqual(
      Object.fromEntries(
        ids.flatMap(id =>
          keys.map(key => [`${ASSET}/${String(id).padStart(10, '0')}/${key}`, valueOf(id, key)])
        )
      )
    );
  });

  it('covers every key of a collection with more than a store page of them', async () => {
    db['NftCollectionKey'] = keyRows(
      ASSET,
      Array.from({ length: 150 }, (_, i) => `Local/${i + 1}`)
    );

    await handleNftHoldingsUpdates(nftEvent('issued', [1]));

    expect(Object.keys(values())).toHaveLength(150);
  });

  it('needs no read for a collection with no keys', async () => {
    db['NftCollectionKey'] = {};

    await handleNftHoldingsUpdates(nftEvent('issued', [1]));

    expect(multi).not.toHaveBeenCalled();
    expect(values()).toEqual({});
  });

  it('may hold an empty value', async () => {
    multi.mockImplementation((keys: MultiKey[]) => Promise.resolve(keys.map(() => codec(''))));

    await handleNftHoldingsUpdates(nftEvent('issued', [1]));

    expect(values()).toEqual({
      [`${ASSET}/0000000001/Global/5`]: '',
      [`${ASSET}/0000000001/Local/2`]: '',
    });
  });

  it('keeps the trailing NULs of a value, which are data', async () => {
    const bytes = new TypeRegistry().createType('Bytes', '0x05000000');
    multi.mockImplementation((keys: MultiKey[]) => Promise.resolve(keys.map(() => bytes)));

    await handleNftHoldingsUpdates(nftEvent('issued', [1]));

    expect(values()).toEqual({
      [`${ASSET}/0000000001/Global/5`]: '0x05000000',
      [`${ASSET}/0000000001/Local/2`]: '0x05000000',
    });
  });

  it('is absent for a token burned in the block that minted it, and only for that one', async () => {
    await handleAll(
      inOneBlock([nftEvent('issued', [1]), nftEvent('issued', [2]), nftEvent('redeemed', [1])])
    );

    expect(db['Nft'][`${ASSET}/0000000001`].burnedEventId).toBeDefined();
    expect(Object.keys(values())).toEqual([
      `${ASSET}/0000000002/Global/5`,
      `${ASSET}/0000000002/Local/2`,
    ]);
  });

  it('stays when the token moves and when it is burned later', async () => {
    await handleNftHoldingsUpdates(nftEvent('issued', [1]));
    const minted = values();
    await handleNftHoldingsUpdates(nftEvent('transferred', [1]));
    await handleNftHoldingsUpdates(nftEvent('redeemed', [1]));

    expect(values()).toEqual(minted);
    expect(multi).toHaveBeenCalledTimes(1);
  });

  it('is read again when its block is retried after a failed read', async () => {
    const first = nftEvent('issued', [1]);
    multi.mockRejectedValueOnce(new Error('1006: Abnormal Closure'));
    await expect(handleNftHoldingsUpdates(first)).rejects.toThrow('Abnormal Closure');

    await handleNftHoldingsUpdates(first);

    expect(Object.keys(values())).toHaveLength(2);
  });

  it('is left out, with an anomaly, when it does not decode', async () => {
    multi.mockRejectedValue(new Error('Unable to decode storage nft.metadataValue'));

    await handleNftHoldingsUpdates(nftEvent('issued', [1]));

    expect(db['Nft'][`${ASSET}/0000000001`]).toBeDefined();
    expect(values()).toEqual({});
    expect(Object.values(db['IndexerAnomaly'])).toHaveLength(1);
  });

  it('is left out, with an anomaly, when the asset has no collection', async () => {
    db['Asset'][ASSET] = collection(ASSET);

    await handleNftHoldingsUpdates(nftEvent('issued', [1]));

    expect(db['Nft'][`${ASSET}/0000000001`]).toBeDefined();
    expect(multi).not.toHaveBeenCalled();
    expect(Object.values(db['IndexerAnomaly'])).toHaveLength(1);
  });

  it('is found where a 6.x event names the collection by ticker', async () => {
    const ticker = '0x4e4654544553543100000000';
    const assetId = await getAssetId(ticker, { specVersion: 6_002_010 } as never);
    db['Asset'][assetId] = collection(assetId, 56);
    db['NftCollectionKey'] = keyRows(assetId, ['Global/5']);

    const mint = (id: number) =>
      tupleEvent({
        section: 'nft',
        method: 'NFTPortfolioUpdated',
        specVersion: 6_002_010,
        data: [
          codec(DID_A),
          codec({ ticker, ids: [id] }),
          codec(undefined),
          codec({ did: DID_A, kind: { default: null } }),
          codec({ issued: null }),
        ],
      });
    await handleAll(inOneBlock([mint(1), mint(2)]));

    expect(multi).toHaveBeenCalledTimes(1);
    expect(values()).toEqual({
      [`${assetId}/0000000001/Global/5`]: '1:Global5',
      [`${assetId}/0000000002/Global/5`]: '2:Global5',
    });
  });
});
