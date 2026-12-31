import { SubstrateEvent } from '@subql/types';
import { decodeEvent } from '../../../decode';
import { Nft, NftFreeze } from '../../../types';
import {
  getAllByFields,
  getBooleanValue,
  getHoldingId,
  getNftId,
  nftFreezeId,
  nftRowId,
  rawAssetHolderToAssetHolder,
} from '../../../utils';
import { extractArgs } from '../common';
import { getHolding } from './mapAsset';

/**
 * Freezes of single tokens (8.2), as `nft.frozenNFT` keeps them: by token and holder, whether or not
 * the holder has the token. A row is one of those entries. The one in effect, the current holder's,
 * is also on the token and counted on the holding: here when it is set or lifted, and in the NFT
 * holdings handler when the token arrives.
 *
 * A token leaving its holder needs nothing: only a controller transfer takes a frozen one, and its
 * unfreeze event comes first.
 */

/** The freezes set for a holding's holder, by the token each is on */
export const freezesFor = async (holdingId: string): Promise<Map<string, string>> => {
  const freezes = await getAllByFields<NftFreeze>('NftFreeze', [['holdingId', '=', holdingId]]);
  return new Map(freezes.map(({ id, nftId }) => [nftId as string, id]));
};

/**
 * `NFTsFrozenStatusUpdated`: an agent froze or unfroze tokens for a holder, or a controller transfer
 * is about to take frozen ones. It can name tokens already as it leaves them, which are skipped.
 */
export const handleNftsFrozenStatusUpdated = async (event: SubstrateEvent): Promise<void> => {
  const { block, blockId, blockEventId } = extractArgs(event);
  const { holder: rawHolder, nfts: rawNfts, frozen } = decodeEvent(event);

  const { assetId, ids } = await getNftId(rawNfts, block);
  const holder = await rawAssetHolderToAssetHolder(rawHolder, block, blockId, blockEventId);
  const holdingId = getHoldingId(assetId, holder);
  const isFreeze = getBooleanValue(frozen);

  const named = await Promise.all(
    ids.map(async nftId => {
      const freezeId = nftFreezeId(holdingId, nftId);
      const tokenId = nftRowId(assetId, nftId);
      const [freeze, nft] = await Promise.all([NftFreeze.get(freezeId), Nft.get(tokenId)]);
      return { freezeId, tokenId, isFrozen: freeze !== undefined, nft };
    })
  );
  const changed = named.filter(({ isFrozen }) => isFrozen !== isFreeze);

  if (!changed.length) {
    return;
  }

  const inEffect = changed.flatMap(({ freezeId, nft }) => {
    if (nft?.holdingId !== holdingId) {
      return [];
    }
    nft.freezeId = isFreeze ? freezeId : undefined;
    nft.updatedEventId = blockEventId;
    return [nft];
  });
  const promises: Promise<void>[] = isFreeze
    ? [
        store.bulkCreate(
          'NftFreeze',
          changed.map(({ freezeId, tokenId }) =>
            NftFreeze.create({
              id: freezeId,
              assetId,
              nftId: tokenId,
              holdingId,
              createdEventId: blockEventId,
            })
          )
        ),
      ]
    : changed.map(({ freezeId }) => NftFreeze.remove(freezeId));

  const holding = await getHolding(assetId, holder, blockEventId);
  holding.frozenNftCount += isFreeze ? inEffect.length : -inEffect.length;
  holding.updatedEventId = blockEventId;
  promises.push(holding.save());

  if (inEffect.length) {
    promises.push(store.bulkUpdate('Nft', inEffect));
  }

  await Promise.all(promises);
};
