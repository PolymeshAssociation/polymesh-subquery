import { Codec } from '@polkadot/types/types';
import { SubstrateEvent } from '@subql/types';
import {
  AgentGroup as AgentGroupEntity,
  AgentHistoryType,
  AssetAgent,
  AssetAgentHistory,
} from '../../../types';
import { decodeEvent } from '../../../decode';
import { getAllByFields, getAssetId, specVersionOf } from '../../../utils';
import { blockEvents } from '../../../utils/blockEvents';
import { extractArgs, getOrAnomaly } from '../common';
import {
  AgentGroup,
  agentGroupFields,
  ExceptMetaAG,
  FullAG,
  isCustom,
  PolymeshV1CAAAG,
  PolymeshV1PIAAG,
  writeAssetAgent,
} from './mapExternalAgent';
import {
  canonicalExtrinsicPermissions,
  ExtrinsicPermissionsJson,
  Subset,
} from '../../../utils/permissions';

export const handleGroupCreated = async (event: SubstrateEvent): Promise<void> => {
  const { block, blockEventId } = extractArgs(event);
  const { assetId: rawAssetId, agId, permissions: rawPermissions } = decodeEvent(event);

  const group = agId.toJSON();
  const permissions = JSON.stringify(
    canonicalExtrinsicPermissions(rawPermissions.toJSON() as Subset)
  );
  const assetId = await getAssetId(rawAssetId, block);

  await AgentGroupEntity.create({
    id: `${assetId}/${group}`,
    assetId,
    permissions,
    createdEventId: blockEventId,
    updatedEventId: blockEventId,
  }).save();
};

export const handleGroupPermissionsUpdated = async (event: SubstrateEvent): Promise<void> => {
  const { block, blockEventId } = extractArgs(event);
  const { assetId: rawAssetId, agId, permissions: rawPermissions } = decodeEvent(event);

  const group = agId.toJSON();
  const permissions = JSON.stringify(
    canonicalExtrinsicPermissions(rawPermissions.toJSON() as Subset)
  );
  const assetId = await getAssetId(rawAssetId, block);

  const ag = await getOrAnomaly(
    id => AgentGroupEntity.get(id),
    `${assetId}/${group}`,
    'AgentGroup',
    event
  );
  if (!ag) {
    return;
  }
  ag.permissions = permissions;
  ag.updatedEventId = blockEventId;

  const promises = [ag.save()];
  const members = await getAllByFields<AssetAgent>('AssetAgent', [
    ['customGroupId', '=', `${assetId}/${group}`],
  ]);

  for (const member of members) {
    promises.push(
      AssetAgentHistory.create({
        id: `${blockEventId}/${member.identityId}`,
        assetId,
        identityId: member.identityId,
        type: AgentHistoryType.AgentPermissionsChanged,
        permissions,
        createdEventId: blockEventId,
      }).save()
    );
  }
  await Promise.all(promises);
};

export const handleAgentAdded = async (event: SubstrateEvent): Promise<void> => {
  const { block, blockEventId } = extractArgs(event);
  const { agentDid: rawDid, assetId: rawAssetId, group: agentGroup } = decodeEvent(event);

  await addExternalAgentHistory(
    await getAssetId(rawAssetId, block),
    agentGroup.toJSON() as AgentGroup,
    rawDid.toString(),
    AgentHistoryType.AgentAdded,
    blockEventId
  );
};

/** Whether the extrinsic that emitted `event` also emits an `AgentAdded` for the asset `rawAssetId` */
const announcesAgent = (event: SubstrateEvent, rawAssetId: Codec): boolean => {
  const records = blockEvents(event.block);
  const phase = records[event.idx]?.phase.toString();
  const asset = rawAssetId.toString();

  return records.some(
    ({ phase: other, event: { section, method, data } }) =>
      section === 'externalAgents' &&
      method === 'AgentAdded' &&
      other.toString() === phase &&
      data.some(arg => arg.toString() === asset)
  );
};

/**
 * Early 3.x made an asset's creator a Full agent with no `AgentAdded`, so the agent is recorded from
 * the `AssetCreated`, unless its extrinsic announces one. Which 3.x stopped is not one spec version
 * on both chains: testnet's 3.2 emits it, mainnet's 3.3 does not.
 */
export const handleCreatorAgent = async (event: SubstrateEvent): Promise<void> => {
  const { block, blockEventId } = extractArgs(event);
  const { callerDid, assetId: rawAssetId } = decodeEvent(event);
  if (announcesAgent(event, rawAssetId)) {
    return;
  }
  const did = callerDid.toString();
  const assetId = await getAssetId(rawAssetId, block);
  const group: FullAG = { full: null };

  await Promise.all([
    writeAssetAgent(assetId, did, group, blockEventId),
    addExternalAgentHistory(assetId, group, did, AgentHistoryType.AgentAdded, blockEventId),
  ]);
};

export const handleGroupChanged = async (event: SubstrateEvent): Promise<void> => {
  const { block, blockEventId } = extractArgs(event);
  const { assetId: rawAssetId, agentDid, group: agentGroup } = decodeEvent(event);

  const did = agentDid.toString();
  const group = agentGroup.toJSON() as AgentGroup;
  const assetId = await getAssetId(rawAssetId, block);

  const agent = await getOrAnomaly(
    id => AssetAgent.get(id),
    `${assetId}/${did}`,
    'AssetAgent',
    event
  );
  const promises = [
    addExternalAgentHistory(assetId, group, did, AgentHistoryType.GroupChanged, blockEventId),
  ];
  if (agent) {
    Object.assign(agent, agentGroupFields(assetId, group), { updatedEventId: blockEventId });
    promises.push(agent.save());
  }
  await Promise.all(promises);
};

export async function handleAgentRemoved(event: SubstrateEvent): Promise<void> {
  const { block, blockEventId } = extractArgs(event);
  const { assetId: rawAssetId, agentDid } = decodeEvent(event);

  const did = agentDid.toString();
  const assetId = await getAssetId(rawAssetId, block);

  await AssetAgentHistory.create({
    id: `${blockEventId}/${did}`,
    assetId,
    identityId: did,
    type: AgentHistoryType.AgentRemoved,
    createdEventId: blockEventId,
  }).save();
}

const addExternalAgentHistory = async (
  assetId: string,
  group: AgentGroup,
  did: string,
  type: AgentHistoryType.AgentAdded | AgentHistoryType.GroupChanged,
  blockEventId: string
): Promise<void> => {
  const permissions = await permissionsFromAgentGroup(assetId, group, async n => {
    const ag = await AgentGroupEntity.get(`${assetId}/${n}`);
    return ag.permissions;
  });
  await AssetAgentHistory.create({
    id: `${blockEventId}/${did}`,
    assetId,
    identityId: did,
    type,
    permissions,
    createdEventId: blockEventId,
  }).save();
};

const isFull = (ag: AgentGroup): ag is FullAG => (ag as FullAG).full === null;
const isExceptMeta = (ag: AgentGroup): ag is ExceptMetaAG =>
  (ag as ExceptMetaAG).exceptMeta === null;
const isCAA = (ag: AgentGroup): ag is PolymeshV1CAAAG =>
  (ag as PolymeshV1CAAAG).polymeshV1CAA === null;
const isPIA = (ag: AgentGroup): ag is PolymeshV1PIAAG =>
  (ag as PolymeshV1PIAAG).polymeshV1PIA === null;

const wholePallets = (...pallets: string[]): ExtrinsicPermissionsJson => ({
  these: Object.fromEntries(pallets.map(pallet => [pallet, { extrinsics: { whole: null } }])),
});

/**
 * @returns The permissions that correspond to `ag` in `assetId`
 * @param assetId
 * @param ag
 * @param customPermissions function to get the permissions for a given custom group number
 */
const permissionsFromAgentGroup = async (
  assetId: string,
  ag: AgentGroup,
  customPermissions: GetCustomGroupPermissions
): Promise<string> => {
  // the built-in groups' permissions, written as the index stores any: by pallet, in byte order
  if (isFull(ag)) {
    const p: ExtrinsicPermissionsJson = { whole: null };
    return JSON.stringify(p);
  } else if (isExceptMeta(ag)) {
    const p: ExtrinsicPermissionsJson = {
      except: { ExternalAgents: { extrinsics: { whole: null } } },
    };
    return JSON.stringify(p);
  } else if (isCAA(ag)) {
    return JSON.stringify(
      wholePallets('CapitalDistribution', 'CorporateAction', 'CorporateBallot')
    );
  } else if (isPIA(ag)) {
    const p: ExtrinsicPermissionsJson = {
      these: {
        Asset: { extrinsics: { these: ['controller_transfer', 'issue', 'redeem'] } },
        Sto: { extrinsics: { except: ['invest'] } },
      },
    };
    return JSON.stringify(p);
  } else if (isCustom(ag)) {
    const p = await customPermissions(ag.custom);
    if (p === undefined) {
      throw new Error(
        `No permissions found for custom agent group ${ag.custom} in asset ID ${assetId}`
      );
    }
    return p;
  }
  throw new Error(`unknown agent group type: ${JSON.stringify(ag)} in asset ID ${assetId}`);
};

type GetCustomGroupPermissions = (gn: number) => Promise<string>;

/** The first runtime whose ownership transfer takes the previous owner out of the agents */
const OWNER_LEAVES_AGENTS_FROM = 7_004_000;

/**
 * From 7.4, accepting an asset's ownership removes the previous owner from its agents, which the
 * chain does with no event (the new owner's `AgentAdded` comes with it).
 */
export async function handleOwnerReplacedAsAgent(event: SubstrateEvent): Promise<void> {
  const { block, blockEventId } = extractArgs(event);
  if (specVersionOf(block) < OWNER_LEAVES_AGENTS_FROM) {
    return;
  }
  const { assetId: rawAssetId, oldOwnerDid } = decodeEvent(event);
  const did = oldOwnerDid.toString();
  const assetId = await getAssetId(rawAssetId, block);
  const agentId = `${assetId}/${did}`;
  if (!(await AssetAgent.get(agentId))) {
    return;
  }

  await Promise.all([
    AssetAgent.remove(agentId),
    AssetAgentHistory.create({
      id: `${blockEventId}/${did}`,
      assetId,
      identityId: did,
      type: AgentHistoryType.AgentRemoved,
      createdEventId: blockEventId,
    }).save(),
  ]);
}
