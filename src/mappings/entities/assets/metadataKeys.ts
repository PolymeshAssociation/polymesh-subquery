import { Codec } from '@polkadot/types/types';
import { MetadataKey, MetadataScope } from '../../../types';
import { memberOf } from '../../../utils/codec';
import { bytesText } from '../../../utils/text';
import { KeyRef } from './metadataKeyResolver';

/** A `MetadataKey` row's id; `assetId` is the asset a local key belongs to */
export const metadataKeyId = (assetId: string | undefined, { scope, keyId }: KeyRef): string =>
  scope === MetadataScope.Global ? `${scope}/${keyId}` : `${assetId}/${scope}/${keyId}`;

/** The id of what an asset has of a key, whichever its scope */
export const assetKeyId = (assetId: string, { scope, keyId }: KeyRef): string =>
  `${assetId}/${scope}/${keyId}`;

/** The scope and number a `MetadataKey` row's id ends with */
const scopeAndNumber = (metadataKeyRowId: string): [string, string] =>
  metadataKeyRowId.split('/').slice(-2) as [string, string];

/** The id of a token's value for a key, from the token's and the key's row ids */
export const nftKeyId = (nftId: string, metadataKeyRowId: string): string =>
  [nftId, ...scopeAndNumber(metadataKeyRowId)].join('/');

/** A key as the chain's storage takes it, `{ Global: '4' }`, from its `MetadataKey` row's id */
export const chainKeyOf = (metadataKeyRowId: string): Record<string, string> => {
  const [scope, keyId] = scopeAndNumber(metadataKeyRowId);
  return { [scope]: keyId };
};

/** An `AssetMetadataSpec` as a `MetadataKey` holds it; a field the spec lacks is `undefined` */
export const specFields = (spec: Codec): Pick<MetadataKey, 'url' | 'description' | 'typeDef'> => ({
  url: bytesText(memberOf(spec, 'url')),
  description: bytesText(memberOf(spec, 'description')),
  typeDef: bytesText(memberOf(spec, 'typeDef')),
});
