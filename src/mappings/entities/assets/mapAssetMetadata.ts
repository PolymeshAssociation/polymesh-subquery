import { Codec } from '@polkadot/types/types';
import { SubstrateEvent } from '@subql/types';
import { decodeEvent } from '../../../decode';
import {
  AnomalyKind,
  Asset,
  AssetMetadata,
  CustomAssetType,
  MetadataKey,
  MetadataScope,
} from '../../../types';
import {
  dateOfMoment,
  getAllByFields,
  getAssetId,
  getAssetType,
  getNumberValue,
  getTextValue,
} from '../../../utils';
import { recordAnomaly } from '../../../utils/anomaly';
import { isObject, UnexpectedShapeError } from '../../../utils/codec';
import { extractArgs, getAsset } from '../common';
import { KeyRef, parseMetadataKey, resolveMetadataKey } from './metadataKeyResolver';
import { assetKeyId, metadataKeyId, specFields } from './metadataKeys';
import { requiredBytesText, requiredText, storedText } from '../../../utils/text';

interface ValueDetail {
  isLocked: boolean;
  lockedUntil: Date | undefined;
  expiry: Date | undefined;
}

/**
 * `AssetMetadataValueDetail { expire, lock_status }`, where `lock_status` is
 * `Unlocked | Locked | LockedUntil(Moment)` (primitives `asset_metadata.rs`). The `LockedUntil`
 * moment is kept: the chain emits nothing when that lock ends, so it is the only record of when
 * the value becomes editable again.
 */
export const detailFrom = (rawDetail: unknown): ValueDetail => {
  const detail = rawDetail as { expire?: number | string | null; lockStatus?: unknown } | null;
  if (!detail) {
    return { isLocked: false, lockedUntil: undefined, expiry: undefined };
  }
  const lock = detail.lockStatus;
  // an enum with a variant that holds a value encodes them all as objects: `{ unlocked: null }`
  const isLocked =
    typeof lock === 'string' ? lock !== 'Unlocked' : isObject(lock) && !('unlocked' in lock);
  const until =
    lock && typeof lock === 'object'
      ? (lock as { lockedUntil?: number | string }).lockedUntil
      : undefined;
  const lockedUntil = until !== undefined && until !== null ? dateOfMoment(until) : undefined;
  const expiry = detail.expire ? dateOfMoment(detail.expire) : undefined;
  return { isLocked, lockedUntil, expiry };
};

const upsertMetadata = async (
  assetId: string,
  key: KeyRef,
  blockEventId: string,
  apply: (row: AssetMetadata) => void
): Promise<void> => {
  const id = assetKeyId(assetId, key);
  const row =
    (await AssetMetadata.get(id)) ??
    AssetMetadata.create({
      id,
      assetId,
      scope: key.scope,
      keyId: key.keyId,
      isLocked: false,
      createdEventId: blockEventId,
      updatedEventId: blockEventId,
    });

  if (key.scope === MetadataScope.Global && !row.name) {
    row.name = (await MetadataKey.get(metadataKeyId(assetId, key)))?.name;
  }

  apply(row);
  row.updatedEventId = blockEventId;
  await row.save();
};

/**
 * Why an event could not be matched to the call that set it. A scheduler-dispatched call has no
 * extrinsic to walk at all, so it is unreachable by construction rather than a gap in the walk —
 * worth telling apart when reading the anomaly table.
 */
const unresolvedKeyDetail = (event: SubstrateEvent, eventName: string, assetId: string): string =>
  event.extrinsic
    ? `${eventName} for asset ${assetId} could not be matched to the call that set it`
    : `${eventName} for asset ${assetId} was dispatched without an extrinsic (scheduler or block initialisation), so it carries no call to read the key from`;

/** `specFields`, or none and an anomaly when the spec isn't the shape its type promised */
const specOf = async (
  event: SubstrateEvent,
  rawSpec: Codec
): Promise<ReturnType<typeof specFields>> => {
  try {
    return specFields(rawSpec);
  } catch (error) {
    if (!(error instanceof UnexpectedShapeError)) {
      throw error;
    }
    await recordAnomaly({
      kind: AnomalyKind.UnreadableValue,
      detail: `${error.message}, so the metadata key's spec was left empty`,
      block: event.block,
      eventIdx: event.idx,
    });
    return { url: undefined, description: undefined, typeDef: undefined };
  }
};

/** Stores a key as it is registered; the chain never registers an id twice */
const registerKey = async (
  event: SubstrateEvent,
  key: KeyRef,
  rawName: Codec,
  rawSpec: Codec,
  assetId?: string
): Promise<void> => {
  const { blockEventId } = extractArgs(event);

  await MetadataKey.create({
    id: metadataKeyId(assetId, key),
    scope: key.scope,
    keyId: BigInt(key.keyId),
    assetId,
    name: requiredBytesText(rawName, 'the metadata name'),
    ...(await specOf(event, rawSpec)),
    createdEventId: blockEventId,
    updatedEventId: blockEventId,
  }).save();
};

export const handleRegisterAssetMetadataLocalType = async (
  event: SubstrateEvent
): Promise<void> => {
  const { block, blockEventId } = extractArgs(event);
  const { assetId: rawAssetId, name, localKey, spec } = decodeEvent(event);

  const assetId = await getAssetId(rawAssetId, block);
  await getAsset(assetId, event);
  const key = { scope: MetadataScope.Local, keyId: getTextValue(localKey) };

  await registerKey(event, key, name, spec, assetId);
  await upsertMetadata(assetId, key, blockEventId, row => {
    row.name = requiredBytesText(name, 'the metadata name');
  });
};

export const handleRegisterAssetMetadataGlobalType = async (
  event: SubstrateEvent
): Promise<void> => {
  const { name, globalKey, spec } = decodeEvent(event);

  await registerKey(
    event,
    { scope: MetadataScope.Global, keyId: getTextValue(globalKey) },
    name,
    spec
  );
};

export const handleGlobalMetadataSpecUpdated = async (event: SubstrateEvent): Promise<void> => {
  const { blockEventId } = extractArgs(event);
  const { name: rawName, spec: rawSpec } = decodeEvent(event);

  // The event carries the name, not the id. The chain registers a global name once and never
  // renames it, so the name finds one key; a local key may share it.
  const name = requiredBytesText(rawName, 'the metadata name');
  const named = await getAllByFields<MetadataKey>('MetadataKey', [['name', '=', name]]);
  const match = named.find(({ scope }) => scope === MetadataScope.Global);
  if (match) {
    Object.assign(match, await specOf(event, rawSpec), { updatedEventId: blockEventId });
    await match.save();
  }
};

export const handleSetAssetMetadataValue = async (event: SubstrateEvent): Promise<void> => {
  const { block, blockEventId } = extractArgs(event);
  const { assetId: rawAssetId, value: rawValue, valueDetail: rawDetail } = decodeEvent(event);

  const assetId = await getAssetId(rawAssetId, block);
  const key = await resolveMetadataKey(event);

  if (!key) {
    await recordAnomaly({
      kind: AnomalyKind.MissingReferencedEntity,
      detail: unresolvedKeyDetail(event, 'SetAssetMetadataValue', assetId),
      block,
      eventIdx: event.idx,
    });
    return;
  }

  // A `None` detail leaves the stored details untouched on chain, so it must not clear an
  // existing lock or expiry here — only a `Some` detail replaces them.
  const detail = rawDetail?.isEmpty ? undefined : detailFrom(rawDetail?.toJSON());

  await upsertMetadata(assetId, key, blockEventId, row => {
    row.value = storedText(rawValue);
    if (detail) {
      row.isLocked = detail.isLocked;
      row.lockedUntil = detail.lockedUntil;
      row.expiry = detail.expiry;
    }
  });
};

export const handleSetAssetMetadataValueDetails = async (event: SubstrateEvent): Promise<void> => {
  const { block, blockEventId } = extractArgs(event);
  const { assetId: rawAssetId, valueDetail: rawDetail } = decodeEvent(event);

  const assetId = await getAssetId(rawAssetId, block);
  const key = await resolveMetadataKey(event);

  if (!key) {
    await recordAnomaly({
      kind: AnomalyKind.MissingReferencedEntity,
      detail: unresolvedKeyDetail(event, 'SetAssetMetadataValueDetails', assetId),
      block,
      eventIdx: event.idx,
    });
    return;
  }

  const { isLocked, lockedUntil, expiry } = detailFrom(rawDetail?.toJSON());

  await upsertMetadata(assetId, key, blockEventId, row => {
    row.isLocked = isLocked;
    row.lockedUntil = lockedUntil;
    row.expiry = expiry;
  });
};

export const handleLocalMetadataKeyDeleted = async (event: SubstrateEvent): Promise<void> => {
  const { block } = extractArgs(event);
  const { assetId: rawAssetId, localKey: rawKeyId } = decodeEvent(event);

  const assetId = await getAssetId(rawAssetId, block);
  const key = { scope: MetadataScope.Local, keyId: getTextValue(rawKeyId) };
  await Promise.all([
    MetadataKey.remove(metadataKeyId(assetId, key)),
    AssetMetadata.remove(assetKeyId(assetId, key)),
  ]);
};

export const handleMetadataValueDeleted = async (event: SubstrateEvent): Promise<void> => {
  const { block, blockEventId } = extractArgs(event);
  const { assetId: rawAssetId, key: rawKey } = decodeEvent(event);

  const assetId = await getAssetId(rawAssetId, block);
  const key = parseMetadataKey(rawKey.toJSON());

  if (!key) {
    await recordAnomaly({
      kind: AnomalyKind.MissingReferencedEntity,
      detail: `MetadataValueDeleted for asset ${assetId} carried a key of an unrecognised shape`,
      block,
      eventIdx: event.idx,
    });
    return;
  }

  // a global key isn't the asset's, so once its value goes the asset holds nothing of it; a
  // local key stays registered to the asset without a value
  if (key.scope === MetadataScope.Global) {
    await AssetMetadata.remove(assetKeyId(assetId, key));
    return;
  }

  const row = await AssetMetadata.get(assetKeyId(assetId, key));
  if (row) {
    row.value = undefined;
    row.isLocked = false;
    row.lockedUntil = undefined;
    row.expiry = undefined;
    row.updatedEventId = blockEventId;
    await row.save();
  }
};

export const handleAssetTypeChanged = async (event: SubstrateEvent): Promise<void> => {
  const { block, blockEventId, eventIdx } = extractArgs(event);
  const { assetId: rawAssetId, assetType: rawType } = decodeEvent(event);

  const assetId = await getAssetId(rawAssetId, block);
  const asset = await getAsset(assetId, event);

  Object.assign(asset, await getAssetType(rawType, block, eventIdx));
  asset.updatedEventId = blockEventId;
  await asset.save();
};

const upsertCustomAssetType = async (event: SubstrateEvent): Promise<void> => {
  const { blockEventId } = extractArgs(event);
  const { customAssetTypeId: rawTypeId, name: rawName } = decodeEvent(event);

  const id = getNumberValue(rawTypeId).toString();
  const existing = await CustomAssetType.get(id);

  if (existing) {
    return;
  }

  const name = requiredText(rawName, 'the custom asset type name');

  await CustomAssetType.create({
    id,
    name,
    createdEventId: blockEventId,
    updatedEventId: blockEventId,
  }).save();

  // an NFT type can name a custom type before anyone registers it
  const waiting = await getAllByFields<Asset>('Asset', [['customTypeId', '=', id]]);
  await Promise.all(
    waiting.map(asset => {
      asset.type = name;
      asset.updatedEventId = blockEventId;
      return asset.save();
    })
  );
};

export const handleCustomAssetTypeRegistered = upsertCustomAssetType;
export const handleCustomAssetTypeExists = upsertCustomAssetType;
