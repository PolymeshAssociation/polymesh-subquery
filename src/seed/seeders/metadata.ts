import { Codec } from '@polkadot/types/types';
import { detailFrom } from '../../mappings/entities/assets/mapAssetMetadata';
import { KeyRef, parseMetadataKey } from '../../mappings/entities/assets/metadataKeyResolver';
import {
  assetKeyId,
  metadataKeyId,
  nftKeyId,
  specFields,
} from '../../mappings/entities/assets/metadataKeys';
import { collectionKeysOf } from '../../mappings/entities/assets/nftMetadata';
import {
  AssetMetadata,
  MetadataKey,
  MetadataScope,
  NftCollectionKey,
  NftMetadata,
} from '../../types';
import { nftRowId } from '../../utils/common';
import { bytesText, requiredBytesText } from '../../utils/text';
import { entryKey } from '../bulk';
import { SeedContext, Seeder } from '../seeder';
import { ChainSnapshot } from '../snapshot';
import { assetIdOf } from './assetKeys';
import { byAsset, created } from './assets';

const keyRow = (
  key: KeyRef,
  name: Codec,
  spec: Codec | undefined,
  ctx: SeedContext,
  assetId?: string
): MetadataKey =>
  MetadataKey.create({
    id: metadataKeyId(assetId, key),
    scope: key.scope,
    keyId: BigInt(key.keyId),
    assetId,
    name: requiredBytesText(name, 'a metadata key name'),
    ...(spec ? specFields(spec) : {}),
    ...created(ctx),
  });

/** Every registered metadata key with its spec: the global ones, and each asset's own */
export const metadataKeySeeder: Seeder<MetadataKey> = {
  entity: 'MetadataKey',
  reads: [
    'asset.assetMetadataGlobalKeyToName',
    'asset.assetMetadataGlobalSpecs',
    'asset.assetMetadataLocalKeyToName',
    'asset.assetMetadataLocalSpecs',
  ],
  async *rows(snap, ctx) {
    const [globalSpecs, localSpecs] = await Promise.all([
      snap.map('asset.assetMetadataGlobalSpecs'),
      snap.map('asset.assetMetadataLocalSpecs'),
    ]);
    for await (const page of snap.pages('asset.assetMetadataGlobalKeyToName')) {
      yield page.flatMap(({ args, value }) => {
        const keyId = args[0].toString();
        return value
          ? [
              keyRow(
                { scope: MetadataScope.Global, keyId },
                value,
                globalSpecs.get(keyId)?.value,
                ctx
              ),
            ]
          : [];
      });
    }
    yield* byAsset(snap, 'asset.assetMetadataLocalKeyToName', ({ args, value }, assetId) => {
      const keyId = args[1].toString();
      const spec = localSpecs.get(entryKey(args))?.value;
      return [keyRow({ scope: MetadataScope.Local, keyId }, value, spec, ctx, assetId)];
    });
  },
};

/** An asset's value for a key, with its lock and expiry; either may be set without the other */
export const assetMetadataSeeder: Seeder<AssetMetadata> = {
  entity: 'AssetMetadata',
  reads: ['asset.assetMetadataValues', 'asset.assetMetadataValueDetails'],
  async *rows(snap, ctx) {
    const [values, details] = await Promise.all([
      snap.map('asset.assetMetadataValues'),
      snap.map('asset.assetMetadataValueDetails'),
    ]);
    const row = (args: Codec[], assetId: string): AssetMetadata[] => {
      const key = parseMetadataKey(args[1].toJSON());
      return key
        ? [
            AssetMetadata.create({
              id: assetKeyId(assetId, key),
              assetId,
              keyId: metadataKeyId(assetId, key),
              value: bytesText(values.get(entryKey(args))?.value),
              ...detailFrom(details.get(entryKey(args))?.value?.toJSON()),
              ...created(ctx),
            }),
          ]
        : [];
    };

    yield* byAsset(snap, 'asset.assetMetadataValues', ({ args }, assetId) => row(args, assetId));
    yield* byAsset(snap, 'asset.assetMetadataValueDetails', ({ args }, assetId) =>
      values.has(entryKey(args)) ? [] : row(args, assetId)
    );
  },
};

/** Each NFT collection's asset id by the collection's own: by asset from 7.0, by ticker before */
const collectionAssets = (snap: ChainSnapshot): Promise<ReadonlyMap<string, string>> =>
  snap.derive('collectionAssets', async () => {
    const collections = await snap.map(
      snap.has('nft.collectionAsset') ? 'nft.collectionAsset' : 'nft.collectionTicker'
    );
    return new Map(
      await Promise.all(
        [...collections.values()].map(
          async ({ args, value }) => [String(value), await assetIdOf(args[0])] as const
        )
      )
    );
  });

/** The keys each NFT collection was created with */
export const nftCollectionKeySeeder: Seeder<NftCollectionKey> = {
  entity: 'NftCollectionKey',
  reads: ['nft.collectionKeys', 'nft.collectionAsset', 'nft.collectionTicker'],
  async *rows(snap, ctx) {
    const assets = await collectionAssets(snap);
    for await (const page of snap.pages('nft.collectionKeys')) {
      yield page.flatMap(({ args, value }) => {
        const assetId = assets.get(args[0].toString());
        return assetId && value
          ? collectionKeysOf(value).map(key =>
              NftCollectionKey.create({
                id: assetKeyId(assetId, key),
                assetId,
                keyId: metadataKeyId(assetId, key),
                ...created(ctx),
              })
            )
          : [];
      });
    }
  },
};

/** Each token's metadata values; burning a token clears them */
export const nftMetadataSeeder: Seeder<NftMetadata> = {
  entity: 'NftMetadata',
  reads: ['nft.metadataValue', 'nft.collectionAsset', 'nft.collectionTicker'],
  parent: { entity: 'Nft', field: 'nftId' },
  async *rows(snap, ctx) {
    const assets = await collectionAssets(snap);
    for await (const page of snap.pages('nft.metadataValue')) {
      yield page.flatMap(({ args, value }) => {
        const [collectionId, token] = args[0] as unknown as [Codec, Codec];
        const assetId = assets.get(collectionId.toString());
        const key = parseMetadataKey(args[1].toJSON());
        if (!assetId || !key || !value) {
          return [];
        }
        const nftId = nftRowId(assetId, token.toString());
        const keyId = metadataKeyId(assetId, key);
        return [
          NftMetadata.create({
            id: nftKeyId(nftId, keyId),
            nftId,
            assetId,
            keyId,
            value: requiredBytesText(value, "a token's metadata value"),
            ...created(ctx),
          }),
        ];
      });
    }
  },
};
