import { SubstrateEvent } from '@subql/types';
import { Compliance, TrustedClaimIssuer } from '../../../types';
import {
  getAssetId,
  getComplianceValue,
  getComplianceValues,
  getNumberValue,
  getAllByFields,
  getTextValue,
} from '../../../utils';
import { memberOf } from '../../../utils/codec';
import { trustedForOf } from '../../../utils/compliance';
import { extractArgs, getAsset } from '../common';

export const handleAssetCompliancePaused = async (event: SubstrateEvent): Promise<void> => {
  const { params, block, blockEventId } = extractArgs(event);
  const [, rawAssetId] = params;

  const assetId = await getAssetId(rawAssetId, block);

  const asset = await getAsset(assetId, event);
  asset.isCompliancePaused = true;
  asset.updatedEventId = blockEventId;

  await asset.save();
};

export const handleAssetComplianceResumed = async (event: SubstrateEvent): Promise<void> => {
  const { params, block, blockEventId } = extractArgs(event);
  const [, rawAssetId] = params;

  const assetId = await getAssetId(rawAssetId, block);

  const asset = await getAsset(assetId, event);
  asset.isCompliancePaused = false;
  asset.updatedEventId = blockEventId;

  await asset.save();
};

/** A reset removes the asset's compliance entry, the paused flag with it */
export const handleComplianceReset = async (event: SubstrateEvent): Promise<void> => {
  const { params, block, blockEventId } = extractArgs(event);
  const [, rawAssetId] = params;

  const assetId = await getAssetId(rawAssetId, block);

  const asset = await getAsset(assetId, event);
  if (asset.isCompliancePaused) {
    asset.isCompliancePaused = false;
    asset.updatedEventId = blockEventId;
    await asset.save();
  }

  const compliances = await getAllByFields<Compliance>('Compliance', [['assetId', '=', assetId]]);

  await store.bulkRemove(
    'Compliance',
    compliances.map(({ id }) => id)
  );
};

const createCompliance = (assetId: string, complianceId: number, data: any, blockEventId: string) =>
  Compliance.create({
    id: `${assetId}/${complianceId}`,
    complianceId,
    data,
    assetId,
    createdEventId: blockEventId,
    updatedEventId: blockEventId,
  }).save();

export const handleComplianceCreated = async (event: SubstrateEvent): Promise<void> => {
  const { params, block, blockEventId } = extractArgs(event);
  const [, rawAssetId, rawCompliance] = params;

  const assetId = await getAssetId(rawAssetId, block);
  const { complianceId, data } = getComplianceValue(rawCompliance);

  await createCompliance(assetId, complianceId, data, blockEventId);
};

/** `change_compliance_requirement` replaces one requirement in place, under its id */
export const handleComplianceChanged = async (event: SubstrateEvent): Promise<void> => {
  const { params, block, blockEventId } = extractArgs(event);
  const [, rawAssetId, rawCompliance] = params;

  const assetId = await getAssetId(rawAssetId, block);
  const { complianceId, data } = getComplianceValue(rawCompliance);
  const compliance = await Compliance.get(`${assetId}/${complianceId}`);

  if (!compliance) {
    await createCompliance(assetId, complianceId, data, blockEventId);
    return;
  }

  compliance.data = data;
  compliance.updatedEventId = blockEventId;
  await compliance.save();
};

export const handleComplianceReplaced = async (event: SubstrateEvent): Promise<void> => {
  const { params, block, blockEventId } = extractArgs(event);
  const [, rawAssetId, rawCompliances] = params;

  const assetId = await getAssetId(rawAssetId, block);

  const compliances = getComplianceValues(rawCompliances);

  const compliancesToRemove = await getAllByFields<Compliance>('Compliance', [
    ['assetId', '=', assetId],
  ]);
  await Promise.all([
    store.bulkRemove(
      'Compliance',
      compliancesToRemove.map(({ id }) => id)
    ),
    store.bulkCreate(
      'Compliance',
      compliances.map(({ complianceId, data }) => ({
        id: `${assetId}/${complianceId}`,
        complianceId,
        data,
        assetId,
        createdEventId: blockEventId,
        updatedEventId: blockEventId,
      }))
    ),
  ]);
};

export const handleComplianceRemoved = async (event: SubstrateEvent): Promise<void> => {
  const { params, block } = extractArgs(event);
  const [, rawAssetId, rawId] = params;

  const assetId = await getAssetId(rawAssetId, block);
  const complianceId = getNumberValue(rawId);

  await Compliance.remove(`${assetId}/${complianceId}`);
};

export const handleTrustedDefaultClaimIssuerAdded = async (
  event: SubstrateEvent
): Promise<void> => {
  const { params, block, blockEventId } = extractArgs(event);

  const [, rawAssetId, rawIssuer] = params;
  const assetId = await getAssetId(rawAssetId, block);
  const issuer = memberOf(rawIssuer, 'issuer').toString();

  await TrustedClaimIssuer.create({
    id: `${assetId}/${issuer}`,
    assetId,
    issuerId: issuer,
    trustedFor: trustedForOf(rawIssuer),
    createdEventId: blockEventId,
    updatedEventId: blockEventId,
  }).save();
};

export const handleTrustedDefaultClaimIssuerRemoved = async (
  event: SubstrateEvent
): Promise<void> => {
  const { params, block } = extractArgs(event);

  const [, rawAssetId, rawIdentity] = params;
  const assetId = await getAssetId(rawAssetId, block);
  const issuer = getTextValue(rawIdentity);
  await TrustedClaimIssuer.remove(`${assetId}/${issuer}`);
};
