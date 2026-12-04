import { Codec } from '@polkadot/types/types';
import { SubstrateEvent } from '@subql/types';
import {
  AnomalyKind,
  ConfidentialAccountStateUpdate,
  ConfidentialAccountStateUpdateKind,
  ConfidentialCurveTreeEnum,
} from '../../../types';
import { getBigIntValue, getNumberValue, getTextValue, padNumericId } from '../../../utils';
import { recordAnomaly } from '../../../utils/anomaly';
import { blockEvents } from '../../../utils/blockEvents';
import { fieldOf, memberOf, textOf } from '../../../utils/codec';
import { EnumContext, extractArgs, toEnum } from '../common';
import { getLegRef } from './mapConfidentialSettlement';

/** What an `AccountStateUpdateAction` says, as the update row stores it */
export interface AccountStateAction {
  kind: ConfidentialAccountStateUpdateKind;
  nullifier?: string;
  legId?: string;
  accountId?: string;
  assetId?: string;
  amount?: bigint;
  counter?: number;
}

/** The variant's named fields, or none when it carries no struct */
const fieldsOf = (action: Codec): Codec | undefined => {
  const value = memberOf(action, 'value');
  return value instanceof Map ? value : undefined;
};

/**
 * The variant and whichever of its fields the row stores, each read by name wherever the variant
 * has it, so a variant this indexer doesn't know yet still records its nullifier, leg and counter.
 * The kind is read from the codec's variant name, not its JSON, which camelCases it; an unknown one
 * is stored as `Unknown`, with an anomaly when `context` says where it came from. Recovery walks
 * from one nullifier to the next, so skipping the row would strand a client at that nullifier;
 * the kind is only a hint. The amount is read from its text, as the JSON of a large `u64` is hex.
 */
export const accountStateActionOf = (action: Codec, context?: EnumContext): AccountStateAction => {
  const kind = toEnum(
    ConfidentialAccountStateUpdateKind,
    textOf(action, 'type'),
    ConfidentialAccountStateUpdateKind.Unknown,
    context
  );
  const fields = fieldsOf(action);
  const field = (name: string): Codec | undefined => (fields ? fieldOf(fields, name) : undefined);
  const read = <T>(name: string, as: (value: Codec) => T): T | undefined => {
    const value = field(name);
    return value === undefined ? undefined : as(value);
  };

  return {
    kind,
    nullifier: read('nullifier', value => value.toHex()),
    legId: read('legRef', value => {
      const { settlementId, legId } = getLegRef(value);
      return `${settlementId}/${legId}`;
    }),
    accountId: read('account', getTextValue),
    assetId: read('assetId', getTextValue),
    amount: read('amount', getBigIntValue),
    counter: read('counter', getNumberValue),
  };
};

/** A nullifier's first two bytes, read big-endian: the bucket clients query by */
export const nullifierPrefixOf = (nullifier: string): number =>
  Number.parseInt(nullifier.slice(2, 6), 16);

/**
 * Whether an action of `kind` must spend a nullifier: every known one but a registration, which
 * starts the account state. An unknown one may not, as an unfreeze follows a freeze that already
 * burnt the account's last nullifier.
 */
const spendsNullifier = (kind: ConfidentialAccountStateUpdateKind): boolean =>
  kind !== ConfidentialAccountStateUpdateKind.AccountAssetRegistration &&
  kind !== ConfidentialAccountStateUpdateKind.Unknown;

/**
 * `AccountStateUpdated` (from 8.2.1): the action that produced an account tree leaf. The chain
 * emits it right after `AccountStateLeafInserted` for the same leaf, so the leaf row exists; and,
 * in a registration or a mint, before `AccountAssetRegistered` or `AssetMinted`. A settlement's
 * legs are written by `SettlementCreated`, which an instant settlement emits before its
 * affirmations.
 */
export const handleConfidentialAccountStateUpdated = async (
  event: SubstrateEvent
): Promise<void> => {
  const { params, blockEventId, block, eventIdx, moduleId, eventId } = extractArgs(event);

  const [rawLeafIndex, , rawAction] = params;

  const leafIndex = getTextValue(rawLeafIndex);
  const { kind, nullifier, legId, accountId, assetId, amount, counter } = accountStateActionOf(
    rawAction,
    { enumName: 'ConfidentialAccountStateUpdateKind', block, eventIdx }
  );

  // recovery walks from one nullifier to the next, so a known action that lost its nullifier would
  // strand a client at this update
  if (nullifier === undefined && spendsNullifier(kind)) {
    await recordAnomaly({
      kind: AnomalyKind.UnreadableValue,
      detail: `AccountStateUpdated ${kind} of account leaf ${leafIndex} has no nullifier; stored without one`,
      block,
      eventIdx,
      moduleId,
      eventId,
    });
  }

  await ConfidentialAccountStateUpdate.create({
    id: padNumericId(leafIndex),
    kind,
    leafId: `${ConfidentialCurveTreeEnum.Account}/${leafIndex}`,
    nullifier,
    nullifierPrefix: nullifier === undefined ? undefined : nullifierPrefixOf(nullifier),
    legId,
    accountId,
    assetId,
    amount,
    counter,
    createdEventId: blockEventId,
  }).save();
};

/** The first runtime that reports each account state update, a registration's among them */
export const ACCOUNT_STATE_UPDATES_FROM = 8_002_010;

/**
 * The update an `AccountAssetRegistered` made: the `AccountStateUpdated` registration for the same
 * account and asset that its extrinsic emitted before it. Read from the block rather than the store,
 * so it holds however many the batch registers. None before 8.2.1, which reports no update.
 */
export const registrationUpdateOf = (
  event: SubstrateEvent,
  accountId: string,
  assetId: string
): { id: string; counter?: number } | undefined => {
  const records = blockEvents(event.block);
  const extrinsicOf = (idx: number): number | undefined => {
    const { phase } = records[idx];
    return phase.isApplyExtrinsic ? phase.asApplyExtrinsic.toNumber() : undefined;
  };
  if (records.length <= event.idx) {
    return undefined;
  }
  const extrinsic = extrinsicOf(event.idx);

  for (let idx = event.idx - 1; idx >= 0 && extrinsicOf(idx) === extrinsic; idx -= 1) {
    const { section, method, data } = records[idx].event;
    if (section !== 'confidentialAssets' || method !== 'AccountStateUpdated') {
      continue;
    }
    const action = accountStateActionOf(data[2], {
      enumName: 'ConfidentialAccountStateUpdateKind',
      block: event.block,
      eventIdx: idx,
    });
    if (
      action.kind === ConfidentialAccountStateUpdateKind.AccountAssetRegistration &&
      action.accountId === accountId &&
      action.assetId === assetId
    ) {
      return { id: padNumericId(getTextValue(data[0])), counter: action.counter };
    }
  }

  return undefined;
};
