import { SubstrateEvent } from '@subql/types';
import { CorporateAction, Distribution, DistributionPayment } from '../../../types';
import { V5 } from '../../../decode';
import {
  getBigIntValue,
  getCaIdValue,
  getDistributionValue,
  getTextValue,
  specVersionOf,
} from '../../../utils';
import { AssetLock, lockAssets, releaseAssets } from './assetLocks';
import { extractArgs, getAssetOrAnomaly, getOrAnomaly } from '../common';

/** A distribution's lock on the portfolio paying it: `amount` of what it has left, or all of it */
const distributionLock = (
  distribution: Pick<Distribution, 'currencyId' | 'portfolioId' | 'remaining'>,
  amount = distribution.remaining
): AssetLock => ({
  assetId: distribution.currencyId,
  holderId: distribution.portfolioId,
  amount,
});

export const handleDistributionCreated = async (event: SubstrateEvent): Promise<void> => {
  const args = extractArgs(event);
  const { params, block, blockEventId } = args;
  const [rawDid, rawCaId, rawDistribution] = params;

  const { localId, assetId } = await getCaIdValue(rawCaId, block);
  const distributionDetails = await getDistributionValue(rawDistribution, block);

  if (!distributionDetails) {
    return;
  }

  const corporateAction = await getOrAnomaly(
    id => CorporateAction.get(id),
    `${assetId}/${localId}`,
    'CorporateAction',
    event
  );
  const caId = corporateAction?.id;

  await Distribution.create({
    id: `${assetId}/${localId}`,
    identityId: getTextValue(rawDid),
    localId,
    assetId,
    // A distribution is a corporate action plus payout terms, and the chain keys both on the same
    // `CAId`, so the relation is the id this row already has — but the action was created by an
    // earlier extrinsic, which can be outside the index. The row is still worth keeping when it is:
    // its payout terms stand on their own, and the payments that reference it are not optional.
    corporateActionId: caId,
    ...distributionDetails,
    taxes: BigInt(0),
    createdEventId: blockEventId,
    updatedEventId: blockEventId,
  }).save();
  await lockAssets([distributionLock(distributionDetails)], args);
};

export const handleDistributionRemoved = async (event: SubstrateEvent): Promise<void> => {
  const args = extractArgs(event);
  const { params, block } = args;
  const [, rawCaId] = params;

  const { localId, assetId } = await getCaIdValue(rawCaId, block);

  const distribution = await Distribution.get(`${assetId}/${localId}`);
  if (distribution) {
    await releaseAssets([distributionLock(distribution)], args);
  }
  await Distribution.remove(`${assetId}/${localId}`);
};

const PERMILL = BigInt(1_000_000);

/**
 * The tax withheld from a benefit, as the runtime computes `tax * benefit` for a `Permill`: to the
 * nearest unit, with a half rounded down.
 */
export const withheldTax = (benefit: bigint, tax: bigint): bigint => {
  const product = benefit * tax;
  const whole = product / PERMILL;
  return (product % PERMILL) * BigInt(2) > PERMILL ? whole + BigInt(1) : whole;
};

const ONE_UNIT = BigInt(1_000_000);

/**
 * What the target receives of a benefit, as the runtime pays it: the benefit less the tax withheld,
 * rounded down to a whole unit where the currency is indivisible.
 */
export const receivedBenefit = (
  benefit: bigint,
  taxAmount: bigint,
  wholeUnits: boolean
): bigint => {
  const gain = benefit - taxAmount;
  return wholeUnits ? (gain / ONE_UNIT) * ONE_UNIT : gain;
};

export const handleBenefitClaimed = async (event: SubstrateEvent): Promise<void> => {
  const args = extractArgs(event);
  const { params, block, blockEventId } = args;
  const [, rawClaimantDid, rawCaId, , rawAmount, rawTax] = params;

  const targetId = getTextValue(rawClaimantDid);
  const { localId, assetId } = await getCaIdValue(rawCaId, block);
  const amount = getBigIntValue(rawAmount);
  const tax = getBigIntValue(rawTax);

  const distribution = await getOrAnomaly(
    id => Distribution.get(id),
    `${assetId}/${localId}`,
    'Distribution',
    event
  );

  // The payment names the distribution by id, and the distribution is what the tax accrues to —
  // without it there is nothing to accrue to, and a payment pointing at nothing, so both are
  // recorded as missing rather than the block failing on the first field.
  if (!distribution) {
    return;
  }

  const taxAmount = withheldTax(amount, tax);
  // from 5.0 the runtime pays an indivisible currency in whole units
  const currency =
    specVersionOf(block) >= V5
      ? await getAssetOrAnomaly(distribution.currencyId, { block, eventIdx: event.idx })
      : undefined;
  distribution.taxes += taxAmount;
  // the chain lowers what remains by the whole benefit; the tax withheld stays with the payer
  distribution.remaining -= amount;
  distribution.updatedEventId = blockEventId;

  const distributionPayment = DistributionPayment.create({
    id: blockEventId,
    distributionId: `${assetId}/${localId}`,
    targetId,
    amount,
    tax,
    amountAfterTax: receivedBenefit(amount, taxAmount, currency?.isDivisible === false),
    reclaimed: false,
    createdEventId: blockEventId,
  });

  await Promise.all([
    distributionPayment.save(),
    distribution.save(),
    releaseAssets([distributionLock(distribution, amount)], args),
  ]);
};

export const handleReclaimed = async (event: SubstrateEvent): Promise<void> => {
  const args = extractArgs(event);
  const { params, block, blockEventId } = args;
  const [rawEventDid, rawCaId, rawAmount] = params;

  const targetId = getTextValue(rawEventDid);
  const { localId, assetId } = await getCaIdValue(rawCaId, block);
  const amount = getBigIntValue(rawAmount);

  const distribution = await getOrAnomaly(
    id => Distribution.get(id),
    `${assetId}/${localId}`,
    'Distribution',
    event
  );
  const promises = [
    DistributionPayment.create({
      id: blockEventId,
      distributionId: `${assetId}/${localId}`,
      targetId,
      amount,
      tax: BigInt(0),
      amountAfterTax: amount,
      reclaimed: true,
      createdEventId: blockEventId,
    }).save(),
  ];
  if (distribution) {
    promises.push(releaseAssets([distributionLock(distribution)], args));
    // a reclaim takes back all that remains
    distribution.remaining = BigInt(0);
    distribution.updatedEventId = blockEventId;
    promises.push(distribution.save());
  }

  await Promise.all(promises);
};
