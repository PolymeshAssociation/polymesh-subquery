import { Codec } from '@polkadot/types/types';
import { hexAddPrefix, hexHasPrefix, hexStripPrefix, stringToHex, u8aToHex } from '@polkadot/util';
import { blake2AsU8a } from '@polkadot/util-crypto';
import { SubstrateBlock } from '@subql/types';
import { AnomalyKind, Asset, AssetDocument, CustomAssetType, SecurityIdentifier } from '../types';
import { recordAnomaly } from './anomaly';
import {
  coerceHexToString,
  dateOfMoment,
  extractString,
  extractValue,
  getNumberValue,
  getTextValue,
  is7xChain,
  serializeTicker,
} from './common';
import { requiredText, storedText } from './text';
import { fieldOf } from './codec';

export interface AssetIdWithTicker {
  assetId: string;
  ticker?: string;
}

/**
 * The name of a custom asset type, from the index, which the seed and `CustomAssetTypeRegistered`
 * write.
 *
 * `undefined`, with an anomaly, when the index has no such type: the chain did not check a custom
 * type id when an NFT collection was created. The type is left unknown until the id is registered.
 */
export const getCustomType = async (
  rawCustomId: Codec,
  block: SubstrateBlock,
  eventIdx?: number
): Promise<string | undefined> => {
  const id = getNumberValue(rawCustomId).toString();
  const existing = await CustomAssetType.get(id);

  if (existing) {
    return existing.name;
  }

  // not awaited: an anomaly row is a diagnostic
  void recordAnomaly({
    kind: AnomalyKind.MissingReferencedEntity,
    detail: `the asset type names CustomAssetType ${id}, and the index has no CustomAssetType ${id}`,
    block,
    eventIdx,
  });

  return undefined;
};

/** The custom type an `AssetType` names, its own or its NFT type's; `undefined` for a built-in one */
export const customTypeIdOf = (item: Codec): Codec | undefined => {
  const anyItem: any = item;
  if (anyItem.isNonFungible) {
    const nftType = anyItem.asNonFungible;
    return nftType.type === 'Custom' ? nftType.asCustom : undefined;
  }
  return anyItem.isCustom ? anyItem.asCustom : undefined;
};

/** A built-in `AssetType`'s name, or its NFT type's */
export const builtInAssetType = (item: Codec): string => {
  const anyItem: any = item;
  return anyItem.isNonFungible ? anyItem.asNonFungible.type : getTextValue(item);
};

/**
 * What an `AssetType` sets on its asset: the type's name, and the id of a custom one, which is kept
 * even when no one has registered it, so that registering it can name the type.
 */
export const getAssetType = async (
  item: Codec,
  block: SubstrateBlock,
  eventIdx?: number
): Promise<Pick<Asset, 'type' | 'customTypeId'>> => {
  const custom = customTypeIdOf(item);
  return custom
    ? {
        type: await getCustomType(custom, block, eventIdx),
        customTypeId: getNumberValue(custom).toString(),
      }
    : { type: builtInAssetType(item), customTypeId: undefined };
};

/**
 * Parses a raw Asset Document
 */
export const getDocValue = (
  doc: Codec
): Pick<AssetDocument, 'name' | 'link' | 'contentHash' | 'type' | 'filedAt'> => {
  const document = JSON.parse(doc.toString());

  const documentHash = extractValue(document, 'content_hash');

  const hashType = Object.keys(documentHash)[0];
  const contentHash = {
    type: hashType,
    value: documentHash[hashType],
  };

  let filedAt;
  const filingDate = extractString(document, 'filing_date');
  if (filingDate) {
    filedAt = dateOfMoment(filingDate);
  }

  return {
    name: requiredText(fieldOf(doc, 'name'), 'the document name'),
    link: requiredText(fieldOf(doc, 'uri'), 'the document uri'),
    contentHash,
    type: storedText(fieldOf(doc, 'doc_type')),
    filedAt,
  };
};

export const getSecurityIdentifiers = (item: Codec): SecurityIdentifier[] => {
  const identifiers = JSON.parse(item.toString());
  return identifiers.map(i => {
    const type = Object.keys(i)[0];
    return {
      type,
      value: coerceHexToString(i[type]),
    };
  });
};

export const getAssetIdForLegacyTicker = async (ticker: Codec | string): Promise<string> => {
  const getHexTicker = (value: string) => {
    if (hexHasPrefix(value)) {
      return value;
    }
    return stringToHex(value.padEnd(12, '\0'));
  };

  const hexTicker = typeof ticker === 'string' ? getHexTicker(ticker) : ticker.toString();
  const assetComponents = [stringToHex('legacy_ticker'), hexTicker];

  const data = hexAddPrefix(assetComponents.map(e => hexStripPrefix(e)).join(''));

  const rawBytes = blake2AsU8a(data, 128);

  // Current staging chain already migrated the old ticker into asset IDs without the valid UUID logic
  if (chainId !== '0x3c3183f6d701500766ff7d147b79c4f10014a095eaaa98e960dcef6b3ead50ee') {
    // Version 8.
    rawBytes[6] = (rawBytes[6] & 0x0f) | 0x80;
    // Standard RFC4122 variant (bits 10xx)
    rawBytes[8] = (rawBytes[8] & 0x3f) | 0x80;
  }

  return u8aToHex(rawBytes);
};

/**
 * Whether a raw asset identifier is already a migrated 16-byte asset ID, rather than a legacy
 * ticker.
 *
 * The public chain switched `asset` events from carrying a 12-byte `Ticker` to a 16-byte
 * `PolymeshPrimitivesAssetAssetId` at v7.0.0. The spec-version gate below would be enough if the
 * block always reported its true runtime, which around an upgrade it does not. A byte-length
 * test is immune to that: a `Ticker` is `[u8; 12]`, so any `0x`-prefixed value that decodes to
 * 16 bytes is unambiguously a migrated asset ID whatever spec the block claims.
 */
export const isMigratedAssetId = (value: string | Codec): boolean => {
  const hex = typeof value === 'string' ? value : value.toString();

  return hexHasPrefix(hex) && hexStripPrefix(hex).length === 32;
};

export const getAssetId = async (
  assetId: string | Codec,
  block: SubstrateBlock
): Promise<string> => {
  if (isMigratedAssetId(assetId) || is7xChain(block)) {
    return typeof assetId === 'string' ? assetId : assetId.toString();
  }

  return getAssetIdForLegacyTicker(assetId);
};

export const getNftId = async (
  nft: Codec,
  block: SubstrateBlock
): Promise<{ assetId: string; ids: number[] }> => {
  const { ticker: rawTicker, assetId: rawAssetId, ids } = nft.toJSON() as any;

  return { assetId: await getAssetId(rawTicker ?? rawAssetId, block), ids };
};

export const getAssetIdWithTicker = async (
  assetIdOrTicker: Codec | string,
  block: SubstrateBlock
): Promise<AssetIdWithTicker> => {
  let assetId: string;
  let ticker: string;
  if (isMigratedAssetId(assetIdOrTicker) || is7xChain(block)) {
    assetId = typeof assetIdOrTicker === 'string' ? assetIdOrTicker : assetIdOrTicker.toString();

    const asset = await Asset.get(assetId);
    ticker = asset?.ticker;
  } else {
    ticker =
      typeof assetIdOrTicker === 'string'
        ? coerceHexToString(assetIdOrTicker)
        : serializeTicker(assetIdOrTicker);
    assetId = await getAssetIdForLegacyTicker(assetIdOrTicker);
  }

  return {
    assetId,
    ticker,
  };
};
