import { Codec } from '@polkadot/types/types';
import { SubstrateBlock, SubstrateEvent } from '@subql/types';
import { decodeEvent } from '../../../decode';
import { AnomalyKind, Asset, NftCollectionKey, NftMetadata } from '../../../types';
import {
  getAllByFields,
  getAssetId,
  getFirstKeyFromJson,
  getNftId,
  getNumberValue,
} from '../../../utils';
import { readOrAnomaly, recordAnomaly } from '../../../utils/anomaly';
import { blockEvents, substrateEventAt } from '../../../utils/blockEvents';
import { nftRowId } from '../../../utils/common';
import { readStorage, UndecodableStateError } from '../../../utils/storageAtParent';
import { requiredBytesText } from '../../../utils/text';
import { extractArgs } from '../common';
import { KeyRef, parseMetadataKey } from './metadataKeyResolver';
import { assetKeyId, chainKeyOf, metadataKeyId, nftKeyId } from './metadataKeys';

/** A stored set of collection keys */
export const collectionKeysOf = (stored: Codec): KeyRef[] =>
  (stored.toJSON() as unknown[]).map(json => {
    const key = parseMetadataKey(json);
    if (!key) {
      throw new UndecodableStateError('an NFT collection key has an unknown shape', json);
    }
    return key;
  });

/**
 * The keys a collection was created with, read from the chain as its creation event doesn't name
 * them. The chain never changes them.
 */
export const collectionKeyRows = async (
  event: SubstrateEvent,
  assetId: string,
  collectionId: bigint
): Promise<NftCollectionKey[]> => {
  const { block, eventIdx, moduleId, eventId, blockEventId } = extractArgs(event);

  const keys = await readOrAnomaly(
    { block, eventIdx, moduleId, eventId },
    `the metadata keys of NFT collection ${assetId} were left out`,
    () =>
      readStorage(`the keys of NFT collection ${collectionId}`, async () =>
        collectionKeysOf(await api.query.nft.collectionKeys(collectionId))
      ),
    []
  );

  return keys.map(key =>
    NftCollectionKey.create({
      id: assetKeyId(assetId, key),
      assetId,
      keyId: metadataKeyId(assetId, key),
      createdEventId: blockEventId,
      updatedEventId: blockEventId,
    })
  );
};

/** What one event did to tokens of `asset`, or `undefined` when it neither minted nor burned any */
const supplyChange = async (
  event: SubstrateEvent,
  asset: Asset
): Promise<{ minted: boolean; ids: number[] } | undefined> => {
  const { section, method } = event.event;
  if (section !== 'nft') {
    return undefined;
  }

  if (method === 'NFTPortfolioUpdated' || method === 'NFTHoldingsUpdated') {
    const { nfts, updateReason } = decodeEvent(event);
    const reason = getFirstKeyFromJson(updateReason);
    if (reason !== 'issued' && reason !== 'redeemed') {
      return undefined;
    }
    const { assetId, ids } = await getNftId(nfts, event.block);
    return assetId === asset.id ? { minted: reason === 'issued', ids } : undefined;
  }

  // before 6.0
  if (method === 'IssuedNFT') {
    const { collectionId, nftId } = decodeEvent(event);
    return BigInt(getNumberValue(collectionId)) === asset.nftCollectionId
      ? { minted: true, ids: [getNumberValue(nftId)] }
      : undefined;
  }
  if (method === 'RedeemedNFT') {
    const { ticker, nftId } = decodeEvent(event);
    return (await getAssetId(ticker, event.block)) === asset.id
      ? { minted: false, ids: [getNumberValue(nftId)] }
      : undefined;
  }
  return undefined;
};

/** The tokens of `asset` the block minted and did not also burn: burning one clears its values */
const keptMints = async (block: SubstrateBlock, asset: Asset): Promise<number[]> => {
  const changes = await Promise.all(
    blockEvents(block).map((_, idx) => supplyChange(substrateEventAt(block, idx), asset))
  );
  const idsOf = (wanted: boolean) =>
    changes.flatMap(change => (change?.minted === wanted ? change.ids : []));
  const burned = new Set(idsOf(false));

  return idsOf(true).filter(id => !burned.has(id));
};

interface MintedValue {
  /** the `MetadataKey` row's id */
  keyId: string;
  value: string;
}

type MintedValues = ReadonlyMap<number, MintedValue[]>;

/** The values of every token of `asset` the block minted, in one read */
const readMints = async (block: SubstrateBlock, asset: Asset): Promise<MintedValues> => {
  const keys = await getAllByFields<NftCollectionKey>('NftCollectionKey', [
    ['assetId', '=', asset.id],
  ]);
  const ids = keys.length ? await keptMints(block, asset) : [];
  if (!ids.length) {
    return new Map();
  }

  const values = await readStorage(`the metadata of ${asset.id}'s minted tokens`, () =>
    api.query.nft.metadataValue.multi(
      ids.flatMap(id =>
        keys.map(({ keyId }) => [[asset.nftCollectionId, id], chainKeyOf(keyId)])
      ) as never
    )
  );

  // the values come back in the order they were asked for: each token's keys together
  return new Map(
    ids.map((id, token) => [
      id,
      keys.map(({ keyId }, key) => ({
        keyId,
        value: requiredBytesText(values[token * keys.length + key], "a token's metadata value"),
      })),
    ])
  );
};

/** The reads of each block being indexed, by asset, so all its mints of a collection share one */
const blockReads = new WeakMap<SubstrateBlock, Map<string, Promise<MintedValues>>>();

const mintsOf = (block: SubstrateBlock, asset: Asset): Promise<MintedValues> => {
  const reads = blockReads.get(block) ?? new Map<string, Promise<MintedValues>>();
  blockReads.set(block, reads);

  let read = reads.get(asset.id);
  if (!read) {
    read = readMints(block, asset);
    reads.set(asset.id, read);
    // a retried block reads again
    read.catch(() => reads.delete(asset.id));
  }
  return read;
};

/**
 * The values each of `nftIds` was minted with. No event carries them, so they are read from the
 * chain in the block that mints, which is the only one that sets them.
 */
export const mintedMetadata = async (
  event: SubstrateEvent,
  asset: Asset,
  nftIds: number[]
): Promise<NftMetadata[]> => {
  const { block, eventIdx, moduleId, eventId, blockEventId } = extractArgs(event);
  const tokens = `the metadata of token ${nftIds.join(', ')} of ${asset.id} was left out`;

  if (asset.nftCollectionId === undefined || asset.nftCollectionId === null) {
    await recordAnomaly({
      kind: AnomalyKind.MissingReferencedEntity,
      detail: `the asset has no NFT collection, so ${tokens}`,
      block,
      eventIdx,
      moduleId,
      eventId,
    });
    return [];
  }

  const minted = await readOrAnomaly<MintedValues>(
    { block, eventIdx, moduleId, eventId },
    tokens,
    () => mintsOf(block, asset),
    new Map()
  );

  return nftIds.flatMap(nftId =>
    (minted.get(nftId) ?? []).map(({ keyId, value }) =>
      NftMetadata.create({
        id: nftKeyId(nftRowId(asset.id, nftId), keyId),
        nftId: nftRowId(asset.id, nftId),
        assetId: asset.id,
        keyId,
        value,
        createdEventId: blockEventId,
        updatedEventId: blockEventId,
      })
    )
  );
};
