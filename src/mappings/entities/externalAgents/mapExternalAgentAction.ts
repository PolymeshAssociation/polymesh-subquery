import { Codec } from '@polkadot/types/types';
import { SubstrateBlock, SubstrateEvent, SubstrateExtrinsic } from '@subql/types';
import { AssetAgentAction, EventIdEnum, ModuleIdEnum } from '../../../types';
import {
  getAssetId,
  getExemptKeyValue,
  getFirstKeyFromJson,
  getNftId,
  getOfferingAssetId,
  getOrDefault,
  getTextValue,
  hasNftControllerTransferEvent,
  is7Dot3Chain,
} from '../../../utils';
import { blockEvents } from '../../../utils/blockEvents';
import { extractArgs } from '../common';
import { getAssetIdForStatisticsEvent } from '../assets/mapStatistics';
import { assetOfCollection } from '../assets/mapNfts';

/**
 * Subscribes to the events related to external agents
 */

export async function mapExternalAgentAction(event: SubstrateEvent): Promise<void> {
  const { moduleId, eventId, eventIdx, blockId, block, params, extrinsic, blockEventId } =
    extractArgs(event);

  const action = await mgr.getActionForEvent(
    moduleId,
    eventId,
    eventIdx,
    blockId,
    block,
    params,
    extrinsic
  );
  if (action?.assetId) {
    await AssetAgentAction.create({
      id: blockEventId,
      assetId: action.assetId,
      palletName: moduleId,
      eventId: action.eventId,
      callerId: getTextValue(params[0]),
      createdEventId: blockEventId,
      updatedEventId: blockEventId,
    }).save();
  }
}

type AgentAction = { assetId: string; eventId: EventIdEnum };

/**
 * The action an event records, for one that also reports what someone other than an agent did.
 * `undefined` when it was not an agent's.
 */
type ActionFromParams = (
  params: Codec[],
  block: SubstrateBlock,
  eventIdx: number
) => EventIdEnum | undefined;

type EntryOptions = {
  maxBlock?: number;
  minBlock?: number;
  /** The event itself when left out */
  action?: ActionFromParams;
};

type StandardEntry = {
  type: 'standard';
  paramIndex: number;
  options: EntryOptions;
};

type AssetIdFromParams = (
  params: Codec[],
  block: SubstrateBlock,
  extrinsic?: SubstrateExtrinsic
) => Promise<string>;

type SpecialEntry = {
  type: 'special';
  assetIdFromParams: AssetIdFromParams;
  options: EntryOptions;
};
type Entry = StandardEntry | SpecialEntry;

const assetIdFromCorporateAction: AssetIdFromParams = async (
  params: Codec[],
  block: SubstrateBlock
) => {
  if (params[1] instanceof Map) {
    const rawAssetId = params[1].get('ticker') ?? params[1].get('assetId');
    if (rawAssetId) {
      return getAssetId(rawAssetId, block);
    }
  }
  if (params[2] instanceof Map) {
    const rawAssetId = params[2].get('ticker') ?? params[2].get('assetId');
    if (rawAssetId) {
      return getAssetId(rawAssetId, block);
    }
  }
  throw new Error("Event didn't have a CaID parameter");
};

/** A controller transfer is recorded from its own event, emitted alongside this one */
const actionOfBalanceUpdate: ActionFromParams = params => {
  switch (getFirstKeyFromJson(params[5])) {
    case 'issued':
      return EventIdEnum.Issued;
    case 'redeemed':
      return EventIdEnum.Redeemed;
    default:
      return undefined;
  }
};

const actionOfNftUpdate: ActionFromParams = (params, block) => {
  switch (getFirstKeyFromJson(params[4])) {
    case 'issued':
      return EventIdEnum.IssuedNFT;
    case 'redeemed':
      return EventIdEnum.RedeemedNFT;
    case 'controllerTransfer':
      return hasNftControllerTransferEvent(block) ? undefined : EventIdEnum.ControllerTransfer;
    default:
      return undefined;
  }
};

/**
 * An agent pushes a benefit to another identity; a holder claims their own. One an agent pushed to
 * itself reads as a claim: the event does not tell them apart.
 */
const actionOfBenefit: ActionFromParams = ([caller, holder]) =>
  getTextValue(caller) === getTextValue(holder) ? undefined : EventIdEnum.BenefitClaimed;

/** A checkpoint its schedule created names no caller */
const actionOfCheckpoint: ActionFromParams = ([caller]) =>
  getTextValue(caller) ? EventIdEnum.CheckpointCreated : undefined;

/** Creating an asset sets its identifiers too, and is recorded as `AssetCreated` */
const actionOfIdentifiers: ActionFromParams = (_params, block, eventIdx) => {
  const previous = blockEvents(block)[eventIdx - 1]?.event;

  return previous?.section === 'asset' && previous.method === 'AssetCreated'
    ? undefined
    : EventIdEnum.IdentifiersUpdated;
};

/**
 * Class designed to manage the list of events produced by external agent authorized extrinsics
 * in a single source of truth.
 *
 * External agent authorized extrinsics are defined as those that call "ensure_agent_permissioned"
 * meaning they are extrinsics that can only be called if you are an external agent of the Asset.
 */
/**
 * Where each agent-permissioned event names its asset, by parameter position, across roughly
 * twenty pallets. `agentActionCoverage.test.ts` fails on a runtime event that is neither here nor
 * listed there as no agent's.
 */
class ExternalAgentEventsManager {
  private entries: Map<ModuleIdEnum, Map<EventIdEnum, Entry[]>> = new Map();

  // eslint-disable-next-line no-useless-constructor, @typescript-eslint/no-empty-function
  private constructor() {
    // Explicit private empty constructor
  }

  public async getActionForEvent(
    moduleId: ModuleIdEnum,
    eventId: EventIdEnum,
    eventIdx: number,
    blockId: string,
    block: SubstrateBlock,
    params: Codec[],
    extrinsic?: SubstrateExtrinsic
  ): Promise<AgentAction | undefined> {
    const entries = this.entries.get(moduleId)?.get(eventId);

    if (!entries) {
      return undefined;
    }

    for (const entry of entries) {
      if (entry.options.maxBlock && Number(blockId) > entry.options.maxBlock) {
        continue;
      }
      if (entry.options.minBlock && Number(blockId) < entry.options.minBlock) {
        continue;
      }
      const action = entry.options.action ? entry.options.action(params, block, eventIdx) : eventId;
      if (!action) {
        return undefined;
      }

      const assetId =
        entry.type === 'standard'
          ? await getAssetId(params[entry.paramIndex], block)
          : await entry.assetIdFromParams(params, block, extrinsic);
      return { assetId, eventId: action };
    }
    return undefined;
  }

  /** Every event in the table, as `module.event` */
  public events(): string[] {
    return [...this.entries].flatMap(([moduleId, events]) =>
      [...events.keys()].map(eventId => `${moduleId}.${eventId}`)
    );
  }

  public static production() {
    const eventsManager = new ExternalAgentEventsManager();

    /**
     *  _____ _  _ ___   _____   _____ _  _ _____   _    ___ ___ _____
     * |_   _| || | __| | __\ \ / / __| \| |_   _| | |  |_ _/ __|_   _|
     *   | | | __ | _|  | _| \ V /| _|| .` | | |   | |__ | |\__ \ | |
     *   |_| |_||_|___| |___| \_/ |___|_|\_| |_|   |____|___|___/ |_|
     *
     * (Here is the source of truth for events that come from external agent authorized extrinsics)
     */
    eventsManager
      .add(
        ModuleIdEnum.statistics,
        [
          EventIdEnum.TransferManagerAdded,
          EventIdEnum.TransferManagerRemoved,
          EventIdEnum.ExemptionsAdded,
          EventIdEnum.ExemptionsRemoved,
        ],
        1
      )
      .add(
        ModuleIdEnum.statistics,
        [
          EventIdEnum.AssetStatsUpdated,
          EventIdEnum.StatTypesAdded,
          EventIdEnum.StatTypesRemoved,
          EventIdEnum.SetAssetTransferCompliance,
        ],
        async (params, block) => await getAssetIdForStatisticsEvent(params[1], block)
      )
      .add(
        ModuleIdEnum.statistics,
        [
          EventIdEnum.TransferConditionExemptionsAdded,
          EventIdEnum.TransferConditionExemptionsRemoved,
        ],
        async (params, block) => (await getExemptKeyValue(params[1], block)).assetId
      )
      .add(
        ModuleIdEnum.corporateaction,
        [
          EventIdEnum.DefaultTargetIdentitiesChanged,
          EventIdEnum.DefaultWithholdingTaxChanged,
          EventIdEnum.DidWithholdingTaxChanged,
        ],
        1
      )
      .add(
        ModuleIdEnum.corporateaction,
        [
          EventIdEnum.CAInitiated,
          EventIdEnum.CALinkedToDoc,
          EventIdEnum.CARemoved,
          EventIdEnum.RecordDateChanged,
        ],
        assetIdFromCorporateAction
      )
      .add(
        ModuleIdEnum.corporateballot,
        [
          EventIdEnum.Created,
          EventIdEnum.RangeChanged,
          EventIdEnum.MetaChanged,
          EventIdEnum.RCVChanged,
          EventIdEnum.Removed,
        ],
        assetIdFromCorporateAction
      )
      .add(
        ModuleIdEnum.compliancemanager,
        [
          EventIdEnum.ComplianceRequirementCreated,
          EventIdEnum.ComplianceRequirementRemoved,
          EventIdEnum.AssetComplianceReplaced,
          EventIdEnum.AssetComplianceReset,
          EventIdEnum.TrustedDefaultClaimIssuerAdded,
          EventIdEnum.TrustedDefaultClaimIssuerRemoved,
          EventIdEnum.ComplianceRequirementChanged,
          EventIdEnum.AssetCompliancePaused,
          EventIdEnum.AssetComplianceResumed,
        ],
        1
      )
      .add(
        ModuleIdEnum.capitaldistribution,
        [EventIdEnum.Created, EventIdEnum.Removed, EventIdEnum.Reclaimed],
        assetIdFromCorporateAction
      )
      .add(
        ModuleIdEnum.capitaldistribution,
        [EventIdEnum.BenefitClaimed],
        assetIdFromCorporateAction,
        { action: actionOfBenefit }
      )
      .add(ModuleIdEnum.checkpoint, [EventIdEnum.ScheduleCreated, EventIdEnum.ScheduleRemoved], 1)
      .add(ModuleIdEnum.checkpoint, [EventIdEnum.CheckpointCreated], 1, {
        action: actionOfCheckpoint,
      })
      .add(
        ModuleIdEnum.asset,
        [
          EventIdEnum.AssetCreated,
          EventIdEnum.AssetOwnershipTransferred,
          /*
          EventIdEnum.Transfer,

          The `Transfer` event is only emitted together with the `Redeemed` event https://github.com/PolymathNetwork/Polymesh/blob/583f5c57d28de922899217bb56b0bab160d4b63a/pallets/asset/src/lib.rs#L2047
          and the `Issued` event https://github.com/PolymathNetwork/Polymesh/blob/583f5c57d28de922899217bb56b0bab160d4b63a/pallets/asset/src/lib.rs#L1579

          And including it in the list would also include all other Transfers that are not related to external agents,
          therefore we have decided to exclude it.
          */
          EventIdEnum.Issued,
          EventIdEnum.Redeemed,
          EventIdEnum.ControllerTransfer,
          EventIdEnum.ControllerTransferTo,
          EventIdEnum.AssetFrozen,
          EventIdEnum.AssetUnfrozen,
          EventIdEnum.AssetRenamed,
          EventIdEnum.DivisibilityChanged,
          EventIdEnum.DocumentAdded,
          EventIdEnum.DocumentRemoved,
          EventIdEnum.FundingRoundSet,
          EventIdEnum.AssetMediatorsAdded,
          EventIdEnum.AssetMediatorsRemoved,
          EventIdEnum.AssetTypeChanged,
          EventIdEnum.LocalMetadataKeyDeleted,
          EventIdEnum.MetadataValueDeleted,
          EventIdEnum.RegisterAssetMetadataLocalType,
          EventIdEnum.SetAssetMetadataValue,
          EventIdEnum.SetAssetMetadataValueDetails,
        ],
        1
      )
      .add(ModuleIdEnum.asset, [EventIdEnum.IdentifiersUpdated], 1, {
        action: actionOfIdentifiers,
      })
      // from 6.0, in place of `Issued` and `Redeemed`
      .add(ModuleIdEnum.asset, [EventIdEnum.AssetBalanceUpdated], 1, {
        action: actionOfBalanceUpdate,
      })
      .add(
        ModuleIdEnum.asset,
        [
          EventIdEnum.TickerLinkedToAsset,
          EventIdEnum.TickerUnlinkedFromAsset,
          EventIdEnum.FrozenBalanceSet,
          EventIdEnum.SetAccountFreeze,
        ],
        2
      )
      /**
       * `IssuedNFT` and `RedeemedNFT` are the pre-6.0 events, replaced by the holdings updates.
       * `IssuedNFT` names the collection rather than the asset, so it resolves through
       * `Asset.nftCollectionId`.
       */
      .add(ModuleIdEnum.nft, [EventIdEnum.NftCollectionCreated, EventIdEnum.RedeemedNFT], 1)
      .add(
        ModuleIdEnum.nft,
        [EventIdEnum.NFTPortfolioUpdated, EventIdEnum.NFTHoldingsUpdated],
        async (params, block) => (await getNftId(params[1], block)).assetId,
        { action: actionOfNftUpdate }
      )
      .add(
        ModuleIdEnum.nft,
        [EventIdEnum.ControllerTransfer, EventIdEnum.ControllerTransferTo],
        async (params, block) => (await getNftId(params[1], block)).assetId
      )
      .add(
        ModuleIdEnum.nft,
        [EventIdEnum.NFTsFrozenStatusUpdated],
        async (params, block) => (await getNftId(params[2], block)).assetId
      )
      .add(
        ModuleIdEnum.nft,
        [EventIdEnum.IssuedNFT],
        async params => (await assetOfCollection(params[1])) as string
      )
      .add(
        ModuleIdEnum.externalagents,
        [
          EventIdEnum.AgentAdded,
          EventIdEnum.GroupCreated,
          EventIdEnum.GroupPermissionsUpdated,
          EventIdEnum.GroupChanged,
          EventIdEnum.AgentRemoved,
        ],
        1
      )
      .add(
        ModuleIdEnum.settlement,
        [EventIdEnum.VenueFiltering, EventIdEnum.VenuesAllowed, EventIdEnum.VenuesBlocked],
        1
      )
      // Special case for the Sto pallet because most events don't contain the Asset,
      // they contain a reference to a previously created fundraiser instead.
      .add(ModuleIdEnum.sto, [EventIdEnum.FundraiserCreated], async (params, block) =>
        is7Dot3Chain(block) ? getAssetId(params[1], block) : getOfferingAssetId(params[3], block)
      )
      .add(
        ModuleIdEnum.sto,
        [
          EventIdEnum.FundraiserClosed,
          EventIdEnum.FundraiserWindowModified,
          EventIdEnum.FundraiserFrozen,
          EventIdEnum.FundraiserUnfrozen,
        ],
        async (params, block, extrinsic) => {
          if (is7Dot3Chain(block)) {
            return getAssetId(params[1], block);
          }
          if (!extrinsic) {
            throw new Error(
              'The fundraiser event names its asset only in its extrinsic, and has none'
            );
          }
          return getAssetId(extrinsic.extrinsic.args[0], block);
        }
      )
      .add(ModuleIdEnum.sto, [EventIdEnum.FundraiserOffchainFundingEnabled], 1);

    return eventsManager;
  }

  private add(
    moduleId: ModuleIdEnum,
    eventIds: EventIdEnum[],
    param: number | AssetIdFromParams,
    options: EntryOptions = {}
  ) {
    // entries
    const map = getOrDefault(this.entries, moduleId, () => new Map<EventIdEnum, Entry[]>());
    for (const event of eventIds) {
      const entry: Entry =
        typeof param === 'number'
          ? { type: 'standard', paramIndex: param, options }
          : { type: 'special', assetIdFromParams: param, options };
      getOrDefault(map, event, () => []).push(entry);
    }

    return this;
  }
}
const mgr = ExternalAgentEventsManager.production();

/** Every event that can record an agent's action, as `module.event` */
export const agentActionEvents = (): string[] => mgr.events();
