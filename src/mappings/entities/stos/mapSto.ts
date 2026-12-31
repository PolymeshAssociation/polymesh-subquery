import { Codec } from '@polkadot/types/types';
import { SubstrateBlock, SubstrateEvent, SubstrateExtrinsic } from '@subql/types';
import { Investment, RaisingAssetTypeEnum, Sto, StoStatus } from '../../../types';
import {
  blockTime,
  coerceHexToString,
  getAssetId,
  getAssetIdWithTicker,
  getBigIntValue,
  getDateValue,
  getFirstKeyFromJson,
  getFundraiserDetails,
  getNumberValue,
  getTextValue,
  is7Dot3Chain,
} from '../../../utils';
import { AssetLock, LockEvent, lockAssets, releaseAssets } from '../assets/assetLocks';
import { extractArgs } from '../common';
import { capitalizeFirstLetter, getFirstValueFromJson } from './../../../utils/common';
import { requiredText } from '../../../utils/text';

const getOfferingAsset = (
  block: SubstrateBlock,
  params: Codec[],
  extrinsic?: SubstrateExtrinsic
): Promise<string> => {
  if (is7Dot3Chain(block)) {
    return getAssetId(params[1], block);
  }
  if (!extrinsic) {
    throw new Error('The fundraiser event names its asset only in its extrinsic, and has none');
  }
  return getAssetId(extrinsic.extrinsic.args[0], block);
};

/** An offering's lock on its portfolio: `amount` of what it has left to sell, or all of it */
const offeringLock = (
  sto: Pick<Sto, 'offeringAssetId' | 'offeringPortfolioId' | 'tiers'>,
  amount = sto.tiers.reduce((sum, { remaining }) => sum + BigInt(remaining), BigInt(0))
): AssetLock => ({ assetId: sto.offeringAssetId, holderId: sto.offeringPortfolioId, amount });

export const handleFundraiserCreated = async (event: SubstrateEvent): Promise<void> => {
  const args = extractArgs(event);
  const { params, block, blockEventId } = args;
  let rawStoId: Codec;
  let rawStoName: Codec;
  let rawFundraiserDetails: Codec;

  if (is7Dot3Chain(block)) {
    [, , , rawStoId, rawStoName, rawFundraiserDetails] = params;
  } else {
    [, rawStoId, rawStoName, rawFundraiserDetails] = params;
  }

  const fundraiserDetails = await getFundraiserDetails(rawFundraiserDetails, block);

  if (!fundraiserDetails) {
    return;
  }

  const stoId = getNumberValue(rawStoId);
  const name = requiredText(rawStoName, 'the fundraiser name');

  await Sto.create({
    id: `${fundraiserDetails.offeringAssetId}/${stoId}`,
    stoId,
    name,
    ...fundraiserDetails,
    createdEventId: blockEventId,
    updatedEventId: blockEventId,
  }).save();
  await lockAssets([offeringLock(fundraiserDetails)], args);
};

export const handleStoFrozen = async (event: SubstrateEvent): Promise<void> => {
  await handleFundraiserStatus(event, StoStatus.Frozen);
};

export const handleStoUnfrozen = async (event: SubstrateEvent): Promise<void> => {
  await handleFundraiserStatus(event, StoStatus.Live);
};

export const handleStoClosed = async (event: SubstrateEvent): Promise<void> => {
  await handleFundraiserStatus(event, StoStatus.Closed);
};

export const handleFundraiserOffchainFundingEnabled = async (
  event: SubstrateEvent
): Promise<void> => {
  const { params, block, blockEventId } = extractArgs(event);
  const [, rawOfferingAsset, rawStoId, rawOffChainTicker] = params;
  const offeringAssetId = await getAssetId(rawOfferingAsset, block);
  const stoId = getNumberValue(rawStoId);
  const offChainTicker = coerceHexToString(getTextValue(rawOffChainTicker));

  const sto = await Sto.get(`${offeringAssetId}/${stoId}`);

  if (sto) {
    sto.offChainFundingEnabled = true;
    sto.offChainFundingToken = offChainTicker;
    sto.updatedEventId = blockEventId;
    await sto.save();
  }
};

const handleFundraiserStatus = async (event: SubstrateEvent, status: StoStatus): Promise<void> => {
  const args = extractArgs(event);
  const { params, extrinsic, block, blockEventId } = args;
  let rawStoId: Codec;

  if (is7Dot3Chain(block)) {
    [, , rawStoId] = params;
  } else {
    [, rawStoId] = params;
  }

  const offeringAssetId = await getOfferingAsset(block, params, extrinsic);
  const stoId = getNumberValue(rawStoId);

  const sto = await Sto.get(`${offeringAssetId}/${stoId}`);

  if (!sto) {
    throw new Error(`Sto with id ${offeringAssetId}/${stoId} was not found`);
  }

  if (status === StoStatus.Closed) {
    await releaseAssets([offeringLock(sto)], args);
  }
  sto.status = status;
  if (status === StoStatus.Closed) {
    // if sto is closed before the configured end time, status should be set as `ClosedEarly`
    if (sto.end && blockTime(block) < sto.end) {
      sto.status = StoStatus.ClosedEarly;
    }
  }
  sto.updatedEventId = blockEventId;
  await sto.save();
};

export const handleFundraiserWindowModified = async (event: SubstrateEvent): Promise<void> => {
  const { params, extrinsic, block, blockEventId } = extractArgs(event);
  const offeringAssetId = await getOfferingAsset(block, params, extrinsic);

  let rawStoId: Codec;
  let rawStart: Codec;
  let rawEnd: Codec;

  if (is7Dot3Chain(block)) {
    [, , rawStoId, , , rawStart, rawEnd] = params;
  } else {
    [, rawStoId, , , rawStart, rawEnd] = params;
  }

  const stoId = getNumberValue(rawStoId);

  const sto = await Sto.get(`${offeringAssetId}/${stoId}`);

  if (sto) {
    sto.start = getDateValue(rawStart);
    sto.end = getDateValue(rawEnd);
    sto.updatedEventId = blockEventId;
    await sto.save();
  }
};

export const handleInvested = async (event: SubstrateEvent): Promise<void> => {
  const args = extractArgs(event);
  const { params, block, blockEventId } = args;

  let rawInvestor: Codec;
  let rawStoId: Codec;
  let rawOfferingAsset: Codec;
  let rawRaisingAsset: Codec;
  let rawOfferingTokenAmount: Codec;
  let rawRaiseTokenAmount: Codec;

  let offeringAssetId: string;
  let offeringToken: string;
  let raisingAssetId: string;
  let raiseToken: string;
  let raisingAssetType: RaisingAssetTypeEnum;

  if (is7Dot3Chain(block)) {
    [
      rawInvestor,
      rawOfferingAsset,
      rawStoId,
      rawRaisingAsset,
      rawOfferingTokenAmount,
      rawRaiseTokenAmount,
    ] = params;

    ({ assetId: offeringAssetId, ticker: offeringToken } = await getAssetIdWithTicker(
      rawOfferingAsset,
      block
    ));

    const assetType = capitalizeFirstLetter(getFirstKeyFromJson(rawRaisingAsset));
    const fundingAssetIdOrTicker = getFirstValueFromJson(rawRaisingAsset);

    if (assetType === RaisingAssetTypeEnum.OnChain) {
      ({ assetId: raisingAssetId, ticker: raiseToken } = await getAssetIdWithTicker(
        fundingAssetIdOrTicker,
        block
      ));
      raisingAssetType = RaisingAssetTypeEnum.OnChain;
    } else {
      const offChainTicker = coerceHexToString(fundingAssetIdOrTicker);
      raisingAssetId = offChainTicker;
      raiseToken = offChainTicker;
      raisingAssetType = RaisingAssetTypeEnum.OffChain;
    }
  } else {
    [
      rawInvestor,
      rawStoId,
      rawOfferingAsset,
      rawRaisingAsset,
      rawOfferingTokenAmount,
      rawRaiseTokenAmount,
    ] = params;

    [
      { assetId: raisingAssetId, ticker: raiseToken },
      { assetId: offeringAssetId, ticker: offeringToken },
    ] = await Promise.all([
      getAssetIdWithTicker(rawRaisingAsset, block),
      getAssetIdWithTicker(rawOfferingAsset, block),
    ]);
    raisingAssetType = RaisingAssetTypeEnum.OnChain;
  }

  const offeringTokenAmount = getBigIntValue(rawOfferingTokenAmount);
  await Promise.all([
    sellFromTiers(`${offeringAssetId}/${getNumberValue(rawStoId)}`, offeringTokenAmount, args),
    Investment.create({
      id: blockEventId,
      investorId: getTextValue(rawInvestor),
      stoId: `${offeringAssetId}/${getNumberValue(rawStoId)}`,
      offeringAssetId,
      offeringToken,
      raisingAssetId:
        raisingAssetType === RaisingAssetTypeEnum.OnChain ? raisingAssetId : undefined,
      raiseToken,
      raisingAssetType,
      offeringTokenAmount,
      raiseTokenAmount: getBigIntValue(rawRaiseTokenAmount),
      createdEventId: blockEventId,
      updatedEventId: blockEventId,
    }).save(),
  ]);
};

/** An offering sells from its tiers in order, which `Invested` doesn't itemise */
const sellFromTiers = async (stoId: string, amount: bigint, at: LockEvent): Promise<void> => {
  const sto = await Sto.get(stoId);
  if (!sto) {
    return;
  }
  let left = amount;
  sto.tiers = sto.tiers.map(tier => {
    const sold = left < BigInt(tier.remaining) ? left : BigInt(tier.remaining);
    left -= sold;
    return { ...tier, remaining: (BigInt(tier.remaining) - sold).toString() };
  });
  sto.updatedEventId = at.blockEventId;
  await Promise.all([sto.save(), releaseAssets([offeringLock(sto, amount)], at)]);
};
