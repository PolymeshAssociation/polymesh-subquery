/**
 * Every event of a pallet agents act through is recorded as an agent action, or stated here not to
 * be one. An event a new runtime adds to such a pallet, and any event of a new pallet, fails until
 * it is decided: a call that checks `ExternalAgents::ensure_*` is an agent's. The table also holds
 * the few events, named on `AssetAgentAction` in the schema, that change who controls the asset or its
 * offering without that check.
 */
import { agentActionEvents } from '../../src/mappings/entities/externalAgents/mapExternalAgentAction';
import { byModule, updateReasons } from './declaredEvents';

const ANYONE = 'Any identity or account can make the call.';
const HOLDER = "A holder's or spender's own call.";
const ROOT = 'Governance only.';
const TICKER = "Tickers belong to an identity, not to an asset's agents.";
const PARTY = "A party to the settlement's call, or its execution.";
const VENUE = "Venues belong to an identity, not to an asset's agents.";
const UNUSED = 'Declared, never emitted on mainnet or testnet.';

const NOT_AGENT_ACTIONS: Record<string, Record<string, string>> = {
  asset: {
    AllowanceSpent: HOLDER,
    Approval: HOLDER,
    AssetAffirmationExemption: ROOT,
    ClassicTickerClaimed: TICKER,
    CreatedAssetTransfer: HOLDER,
    CustomAssetTypeExists: ANYONE,
    CustomAssetTypeRegistered: ANYONE,
    ExtensionRemoved: UNUSED,
    GlobalMetadataSpecUpdated: ROOT,
    IsIssuable: UNUSED,
    PreApprovedAsset: ANYONE,
    RegisterAssetMetadataGlobalType: ROOT,
    RemoveAssetAffirmationExemption: ROOT,
    RemovePreApprovedAsset: ANYONE,
    TickerRegistered: TICKER,
    TickerTransferred: TICKER,
    Transfer: "Emitted by every transfer; an agent's has an event of its own, which is recorded.",
    TransferWithData: UNUSED,
  },
  checkpoint: { MaximumSchedulesComplexityChanged: ROOT },
  corporateAction: {
    CAATransferred: UNUSED,
    MaxDetailsLengthChanged: ROOT,
  },
  corporateBallot: { VoteCast: HOLDER },
  nft: { NFTApproval: HOLDER, NFTApprovalForAll: HOLDER, NFTApprovalSpent: HOLDER },
  settlement: {
    AffirmationWithdrawn: PARTY,
    FailedToExecuteInstruction: PARTY,
    FundsTransferred: HOLDER,
    InstructionAffirmed: PARTY,
    InstructionAutomaticallyAffirmed: PARTY,
    InstructionCreated: PARTY,
    InstructionExecuted: PARTY,
    InstructionFailed: PARTY,
    InstructionLocked: PARTY,
    InstructionMediators: PARTY,
    InstructionRejected: PARTY,
    InstructionRescheduled: PARTY,
    InstructionUnlocked: PARTY,
    InstructionV2Created: PARTY,
    LegFailedExecution: PARTY,
    MandatoryReceiverAffirmationSet: ANYONE,
    MediatorAffirmationReceived: PARTY,
    MediatorAffirmationWithdrawn: PARTY,
    ReceiptClaimed: PARTY,
    ReceiptUnclaimed: PARTY,
    ReceiptValidityChanged: PARTY,
    SchedulingFailed: PARTY,
    SettlementManuallyExecuted: PARTY,
    VenueCreated: VENUE,
    VenueDetailsUpdated: VENUE,
    VenueSignersUpdated: VENUE,
    VenueTypeUpdated: VENUE,
    VenueUnauthorized: 'Raised by the settlement engine when it refuses a venue.',
  },
  sto: { Invested: "An investor's call." },
};

/** Pallets with no call that needs an asset's agent */
const MODULES_WITHOUT_AGENTS = [
  'balances',
  'base',
  'bridge',
  'cddServiceProviders',
  'committeeMembership',
  'confidentialAssets',
  'contracts',
  'didRegistrars',
  'electionProviderMultiPhase',
  'grandpa',
  'historical',
  'identity',
  'imOnline',
  'indices',
  'multiBlockMigrations',
  'multiSig',
  'offences',
  'pips',
  'polymeshCommittee',
  'polymeshContracts',
  'portfolio',
  'preimage',
  'protocolFee',
  'relayer',
  'revive',
  'rewards',
  'scheduler',
  'session',
  'staking',
  'stateTrieMigration',
  'sudo',
  'system',
  'technicalCommittee',
  'technicalCommitteeMembership',
  'testUtils',
  'transactionPayment',
  'treasury',
  'upgradeCommittee',
  'upgradeCommitteeMembership',
  'utility',
  'validators',
  'workerModules',
];

const recorded = new Set(agentActionEvents());
const isRecorded = (module: string, event: string): boolean =>
  recorded.has(`${module.toLowerCase()}.${event}`);
const agentModules = Object.keys(byModule).filter(module =>
  [...byModule[module].keys()].some(event => isRecorded(module, event))
);

describe('agent action coverage', () => {
  it('records, or states a reason not to, every event of a pallet agents act through', () => {
    const undecided = agentModules.flatMap(module =>
      [...byModule[module]]
        .filter(
          ([event]) =>
            !isRecorded(module, event) && NOT_AGENT_ACTIONS[module]?.[event] === undefined
        )
        .map(([event, from]) => `${module}.${event} (declared from spec ${from})`)
    );
    const message =
      'Add to the table in mapExternalAgentAction.ts if the call needs an agent, or to ' +
      'NOT_AGENT_ACTIONS with why.';

    expect({ message, undecided }).toEqual({ message, undecided: [] });
  });

  it('decides every reason a balance or holdings update can have', () => {
    const message =
      'A reason was added or removed: decide in actionOfBalanceUpdate and actionOfNftUpdate whether ' +
      'it is an agent action, then list it here.';

    expect({ message, reasons: updateReasons }).toEqual({
      message,
      reasons: ['ControllerTransfer', 'Issued', 'Redeemed', 'Transferred'],
    });
  });

  it('pins the pallets agents have no call in', () => {
    const without = Object.keys(byModule).filter(module => !agentModules.includes(module));

    expect(without.sort()).toEqual(MODULES_WITHOUT_AGENTS);
  });

  it('records no event a runtime never declared', () => {
    const known = new Set(
      Object.keys(byModule).flatMap(module =>
        [...byModule[module].keys()].map(event => `${module.toLowerCase()}.${event}`)
      )
    );

    expect([...recorded].filter(event => !known.has(event))).toEqual([]);
  });

  it('keeps the exclusions minimal', () => {
    const stale = Object.entries(NOT_AGENT_ACTIONS).flatMap(([module, events]) =>
      Object.keys(events)
        .filter(event => !byModule[module]?.has(event) || isRecorded(module, event))
        .map(event => `${module}.${event}`)
    );

    expect(stale).toEqual([]);
  });
});
