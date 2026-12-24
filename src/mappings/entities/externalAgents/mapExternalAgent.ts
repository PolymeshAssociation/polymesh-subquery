import { SubstrateEvent } from '@subql/types';
import { decodeEvent } from '../../../decode';
import { AgentGroupType, AssetAgent } from '../../../types';
import { capitalizeFirstLetter, getAssetId, getTextValue } from '../../../utils';
import { extractArgs } from '../common';

export type FullAG = { full: null };
export type CustomAG = { custom: number };
export type ExceptMetaAG = { exceptMeta: null };
export type PolymeshV1CAAAG = { polymeshV1CAA: null };
export type PolymeshV1PIAAG = { polymeshV1PIA: null };
/** The chain's `AgentGroup`, as JSON: one key, naming the group */
export type AgentGroup = FullAG | CustomAG | ExceptMetaAG | PolymeshV1CAAAG | PolymeshV1PIAAG;

export const isCustom = (ag: AgentGroup): ag is CustomAG => (ag as CustomAG).custom !== undefined;

/** An agent's group as `AssetAgent` stores it */
export const agentGroupFields = (
  assetId: string,
  group: AgentGroup
): Pick<AssetAgent, 'groupType' | 'customGroupId'> => {
  const groupType = AgentGroupType[capitalizeFirstLetter(Object.keys(group)[0])];
  if (!groupType) {
    throw new Error(`unknown agent group type: ${JSON.stringify(group)} in asset ID ${assetId}`);
  }
  return {
    groupType,
    customGroupId: isCustom(group) ? `${assetId}/${group.custom}` : undefined,
  };
};

export const writeAssetAgent = (
  assetId: string,
  identityId: string,
  group: AgentGroup,
  blockEventId: string
): Promise<void> =>
  AssetAgent.create({
    id: `${assetId}/${identityId}`,
    assetId,
    identityId,
    ...agentGroupFields(assetId, group),
    createdEventId: blockEventId,
    updatedEventId: blockEventId,
  }).save();

export const handleExternalAgentAdded = async (event: SubstrateEvent): Promise<void> => {
  const { block, blockEventId } = extractArgs(event);
  const { agentDid: did, assetId: rawAssetId, group } = decodeEvent(event);

  await writeAssetAgent(
    await getAssetId(rawAssetId, block),
    getTextValue(did),
    group.toJSON() as AgentGroup,
    blockEventId
  );
};

export const handleExternalAgentRemoved = async (event: SubstrateEvent): Promise<void> => {
  const { block } = extractArgs(event);
  const { assetId: rawAssetId, agentDid } = decodeEvent(event);

  const assetId = await getAssetId(rawAssetId, block);

  await AssetAgent.remove(`${assetId}/${agentDid.toString()}`);
};
