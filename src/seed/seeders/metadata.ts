import { Codec } from '@polkadot/types/types';
import { detailFrom } from '../../mappings/entities/assets/mapAssetMetadata';
import { KeyRef, parseMetadataKey } from '../../mappings/entities/assets/metadataKeyResolver';
import { assetKeyId, metadataKeyId, specFields } from '../../mappings/entities/assets/metadataKeys';
import { AssetMetadata, MetadataKey, MetadataScope } from '../../types';
import { requiredBytesText, storedText } from '../../utils/text';
import { entryKey } from '../bulk';
import { pageRows, SeedContext, Seeder } from '../seeder';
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

/**
 * An asset's metadata entry: a value with its lock and expiry, named by its local key or the
 * global key map. A local key registered with no value has a row, as registering it gives it one;
 * a global key has one only where the asset holds a value for it.
 */
export const assetMetadataSeeder: Seeder<AssetMetadata> = {
  entity: 'AssetMetadata',
  reads: [
    'asset.assetMetadataLocalKeyToName',
    'asset.assetMetadataGlobalKeyToName',
    'asset.assetMetadataValues',
    'asset.assetMetadataValueDetails',
  ],
  async *rows(snap, ctx) {
    const [localNames, globalNames, details] = await Promise.all([
      snap.map('asset.assetMetadataLocalKeyToName'),
      snap.map('asset.assetMetadataGlobalKeyToName'),
      snap.map('asset.assetMetadataValueDetails'),
    ]);
    const row = (assetId: string, key: KeyRef, name?: Codec, value?: Codec, detail?: Codec) => {
      const { isLocked, lockedUntil, expiry } = detailFrom(detail?.toJSON());
      return AssetMetadata.create({
        id: assetKeyId(assetId, key),
        assetId,
        scope: key.scope,
        keyId: key.keyId,
        name: storedText(name),
        value: storedText(value),
        isLocked,
        lockedUntil,
        expiry,
        ...created(ctx),
      });
    };
    const valued = new Set<string>();

    yield* byAsset(snap, 'asset.assetMetadataValues', ({ args, value }, assetId) => {
      const key = parseMetadataKey(args[1].toJSON());
      if (!key) {
        return [];
      }
      const assetKey = args[0].toString();
      valued.add(`${assetKey}/${key.scope}/${key.keyId}`);
      const name =
        key.scope === MetadataScope.Local
          ? localNames.get(`${assetKey}/${key.keyId}`)?.value
          : globalNames.get(key.keyId)?.value;
      return [
        row(assetId, key, name, value, details.get(`${assetKey}/${args[1].toString()}`)?.value),
      ];
    });

    yield await pageRows([...localNames.values()], async ({ args, value }) => {
      const keyId = args[1].toString();
      return value && !valued.has(`${args[0].toString()}/${MetadataScope.Local}/${keyId}`)
        ? [row(await assetIdOf(args[0]), { scope: MetadataScope.Local, keyId }, value)]
        : [];
    });
  },
};
