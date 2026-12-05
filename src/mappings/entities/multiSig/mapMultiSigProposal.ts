import { Result } from '@polkadot/types';
import { Codec } from '@polkadot/types/types';
import { SubstrateEvent } from '@subql/types';
import { decodeEvent } from '../../../decode';
import {
  AnomalyKind,
  ErrorJson,
  MultiSigProposal,
  MultiSigProposalStatusEnum,
  MultiSigProposalVote,
  MultiSigProposalVoteActionEnum,
} from '../../../types';
import {
  getBooleanValue,
  getErrorDetails,
  getFirstKeyFromJson,
  getMultiSigSigner,
  getNumberValue,
  getAllByFields,
  getTextValue,
  is7xChain,
} from '../../../utils';
import { recordAnomaly } from '../../../utils/anomaly';
import { blockEvents, substrateEventAt } from '../../../utils/blockEvents';
import { extractArgs, getOrAnomaly } from '../common';
import {
  argOf,
  bridgeTxParams,
  CallCodec,
  expiresAt,
  findCalls,
  joinIdentityParams,
  ProposalParams,
  proposalParamsOf,
  proposedBridgeTxs,
  unreadableParams,
} from './proposalParams';

/** `1 proposal`, `2 proposals` */
const counted = (count: number, noun: string): string =>
  `${count} ${noun}${count === 1 ? '' : 's'}`;

/** The events of `section.method` this extrinsic raised, decoded, in block order */
const extrinsicEvents = (
  event: SubstrateEvent,
  section: string,
  method: string
): { idx: number; args: Record<string, Codec> }[] =>
  blockEvents(event.block).flatMap((record, idx) =>
    record?.phase?.isApplyExtrinsic &&
    record.phase.asApplyExtrinsic.toNumber() === event.extrinsic?.idx &&
    record.event.section === section &&
    record.event.method === method
      ? [{ idx, args: decodeEvent(substrateEventAt(event.block, idx, event.extrinsic)) }]
      : []
  );

/**
 * The bridge tx a bridge proposal carries. The bridge proposes its txs to its controller multisig
 * in turn: a tx raises `ProposalAdded` then `ProposalApproved` where its proposal is new, only
 * `ProposalApproved` where it was proposed already, and neither where it fails, which `TxsHandled`
 * records. So the tx is the one among those that didn't fail in the position of the approval that
 * follows this event.
 */
const proposedBridgeTx = (
  event: SubstrateEvent,
  multisigId: string,
  txs: Codec[]
): Codec | string => {
  const [handled] = extrinsicEvents(event, 'bridge', 'TxsHandled');
  const statuses = [...((handled?.args.handledTxs as unknown as Codec[][] | undefined) ?? [])];
  const approvals = extrinsicEvents(event, 'multiSig', 'ProposalApproved').filter(
    ({ args }) => getTextValue(args.multisig) === multisigId
  );
  const succeeded = txs.filter(
    (_, i) => (statuses[i]?.[2] as { isSuccess?: boolean } | undefined)?.isSuccess
  );
  const at = approvals.filter(({ idx }) => idx < event.idx).length;

  if (
    statuses.length === txs.length &&
    approvals.length === succeeded.length &&
    at < succeeded.length
  ) {
    return succeeded[at];
  }
  const outcome = handled ? `${succeeded.length} handled` : 'no TxsHandled';
  return `its extrinsic proposes ${counted(
    txs.length,
    'bridge tx'
  )} (${outcome}) and approves ${counted(
    approvals.length,
    'proposal'
  )} of this multisig, so which tx it carries can't be told`;
};

/**
 * The proposal's params, read from the call in its extrinsic that proposed it: a `multiSig` call
 * that carries a proposal for this multisig, or `approve_join_identity` for it, in the extrinsic's
 * own call or inside a wrapper such as `utility.batch`, `relay_tx` or another multisig's proposal.
 *
 * Where several calls propose to it, each is paired with the extrinsic's `ProposalAdded` for the
 * multisig in the same position. The bridge proposes to its controller multisig from inside the
 * pallet, one proposal per bridge tx; `proposedBridgeTx` says which tx this proposal is.
 */
const readProposalParams = (event: SubstrateEvent, multisigId: string): ProposalParams => {
  const root = event.extrinsic?.extrinsic.method;
  const forThisMultisig = (call: CallCodec): boolean =>
    call.section === 'multiSig' && argOf(call, 'multisig')?.toString() === multisigId;

  // `approve_join_identity` proposes `join_identity` for the multisig it names
  const proposing = findCalls(
    root,
    call =>
      forThisMultisig(call) && (!!argOf(call, 'proposal') || call.method === 'approveJoinIdentity')
  );
  const paramsOfCall = (call: CallCodec): ProposalParams => {
    const proposal = argOf(call, 'proposal');
    return proposal
      ? proposalParamsOf(proposal as CallCodec, {
          expiry: argOf(call, 'expiry'),
          autoClose: argOf(call, 'autoClose'),
        })
      : joinIdentityParams(call);
  };
  if (proposing.length === 1) {
    return paramsOfCall(proposing[0]);
  }

  if (proposing.length === 0) {
    const bridgeTxs = proposedBridgeTxs(root);
    if (bridgeTxs.length) {
      const tx = proposedBridgeTx(event, multisigId, bridgeTxs);
      return typeof tx === 'string' ? unreadableParams(tx, true) : bridgeTxParams(tx);
    }
    return unreadableParams(
      "no call in its extrinsic proposes to this multisig, so its params can't be read"
    );
  }

  // Each call adds at most one proposal, none where it approves one already made or fails inside a
  // batch, so where the counts agree the call in each position added the proposal in that position.
  const added = extrinsicEvents(event, 'multiSig', 'ProposalAdded').filter(
    ({ args }) => getTextValue(args.multisig) === multisigId
  );
  const at = added.findIndex(({ idx }) => idx === event.idx);
  if (added.length === proposing.length && at !== -1) {
    return paramsOfCall(proposing[at]);
  }
  return unreadableParams(
    `${counted(
      proposing.length,
      'call'
    )} in its extrinsic propose to this multisig but it adds ${counted(
      added.length,
      'proposal'
    )}, so which call this is can't be told`
  );
};

export const handleMultiSigProposalAdded = async (event: SubstrateEvent): Promise<void> => {
  const { block, eventIdx, extrinsic, blockEventId, extrinsicId } = extractArgs(event);

  const {
    callerDid: rawDid,
    multisig: rawMultiSigAddress,
    proposalId: rawProposalId,
  } = decodeEvent(event);

  const creatorId = getTextValue(rawDid);
  const multisigId = getTextValue(rawMultiSigAddress);
  const proposalId = getNumberValue(rawProposalId);
  const creatorAccount = extrinsic?.extrinsic.signer?.toString();

  const { params, failures } = readProposalParams(event, multisigId);
  const expires = expiresAt(params);
  const expiryFailure =
    params.expiry !== undefined && !expires
      ? [`its expiry ${params.expiry} is past the latest date, so expiresAt is left empty`]
      : [];
  await Promise.all(
    [...failures, ...expiryFailure].map(failure =>
      recordAnomaly({
        kind: AnomalyKind.UnreadableValue,
        detail: `ProposalAdded ${multisigId}/${proposalId}: ${failure}`,
        block,
        eventIdx,
      })
    )
  );

  await MultiSigProposal.create({
    id: `${multisigId}/${proposalId}`,
    multisigId,
    proposalId,
    creatorId,
    creatorAccountId: creatorAccount,
    approvalCount: 0,
    rejectionCount: 0,
    params,
    expiresAt: expires,
    status: MultiSigProposalStatusEnum.Active,
    createdEventId: blockEventId,
    updatedEventId: blockEventId,
    extrinsicId,
  }).save();
};

const handleMultiSigProposalStatus = async (
  event: SubstrateEvent,
  rawMultiSigAddress: Codec,
  rawProposalId: Codec,
  status: MultiSigProposalStatusEnum,
  blockEventId: string,
  failureReason?: ErrorJson
): Promise<void> => {
  const multisigId = getTextValue(rawMultiSigAddress);
  const proposalId = getNumberValue(rawProposalId);

  const proposal = await getOrAnomaly(
    id => MultiSigProposal.get(id),
    `${multisigId}/${proposalId}`,
    'MultiSigProposal',
    event
  );
  if (!proposal) {
    return;
  }

  proposal.status = status;
  proposal.updatedEventId = blockEventId;
  if (failureReason) {
    proposal.failureReason = failureReason;
  }

  await proposal.save();
};

/**
 * From v7 `ProposalApproved` means the proposal reached its threshold, and `ProposalExecuted`
 * follows it in the same call, so the execution sets the status. Before v7 the same name was one
 * signer's approving vote, which v7 calls `ProposalApprovalVote`, so it is counted as a vote.
 */
export const handleMultiSigProposalApproved = async (event: SubstrateEvent): Promise<void> => {
  if (!is7xChain(event.block)) {
    await handleMultiSigVoteApproved(event);
  }
};

export const handleMultiSigProposalRejected = async (event: SubstrateEvent): Promise<void> => {
  const { blockEventId } = extractArgs(event);
  const { multisig: rawMultiSigAddress, proposalId: rawProposalId } = decodeEvent(event);
  await handleMultiSigProposalStatus(
    event,
    rawMultiSigAddress,
    rawProposalId,
    MultiSigProposalStatusEnum.Rejected,
    blockEventId
  );
};

export const handleMultiSigProposalExecuted = async (event: SubstrateEvent): Promise<void> => {
  const { block, blockEventId } = extractArgs(event);

  const {
    multisig: rawMultiSigAddress,
    proposalId: rawProposalId,
    result: rawSuccess,
  } = decodeEvent(event);

  // from v7 the result is the dispatch's own, its error included; before it, only whether it worked
  let success: boolean;
  let failureReason: ErrorJson | undefined;
  if (is7xChain(block)) {
    success = getFirstKeyFromJson(rawSuccess) === 'ok';
    if (!success) {
      failureReason = getErrorDetails((rawSuccess as Result<Codec, Codec>).asErr);
    }
  } else {
    success = getBooleanValue(rawSuccess);
  }

  await handleMultiSigProposalStatus(
    event,
    rawMultiSigAddress,
    rawProposalId,
    success ? MultiSigProposalStatusEnum.Success : MultiSigProposalStatusEnum.Failed,
    blockEventId,
    failureReason
  );
};

const handleMultiSigProposalVoteAction = async (
  event: SubstrateEvent,
  action: MultiSigProposalVoteActionEnum
) => {
  const { block, blockEventId } = extractArgs(event);
  const {
    multisig: rawMultiSigAddress,
    signer: rawSigner,
    proposalId: rawProposalId,
  } = decodeEvent(event);

  const multisigId = getTextValue(rawMultiSigAddress);
  const proposalIndex = getNumberValue(rawProposalId);
  const { signerType, signerValue } = getMultiSigSigner(rawSigner, block);

  const signerId = `${multisigId}/${signerType}/${signerValue}`;
  const proposalId = `${multisigId}/${proposalIndex}`;
  const voteId = `${proposalId}/${signerValue}`;

  const [proposal, previousVote] = await Promise.all([
    getOrAnomaly(id => MultiSigProposal.get(id), proposalId, 'MultiSigProposal', event),
    MultiSigProposalVote.get(voteId),
  ]);

  // A vote counts toward a proposal, so without the proposal there is nothing to count it on —
  // reported rather than left to fail the block on the first count.
  if (!proposal) {
    return;
  }

  let vote = previousVote;
  if (vote) {
    if (vote.action === MultiSigProposalVoteActionEnum.Approved) {
      proposal.approvalCount--;
    } else if (vote.action === MultiSigProposalVoteActionEnum.Rejected) {
      proposal.rejectionCount--;
    }

    vote.action = action;
    vote.updatedEventId = blockEventId;
  } else {
    vote = MultiSigProposalVote.create({
      id: voteId,
      proposalId,
      signerId,
      action,
      createdEventId: blockEventId,
      updatedEventId: blockEventId,
    });
  }

  if (action === MultiSigProposalVoteActionEnum.Approved) {
    proposal.approvalCount++;
  } else {
    proposal.rejectionCount++;
  }

  proposal.updatedEventId = blockEventId;

  await Promise.all([vote.save(), proposal.save()]);
};

export const handleMultiSigVoteApproved = async (event: SubstrateEvent): Promise<void> => {
  await handleMultiSigProposalVoteAction(event, MultiSigProposalVoteActionEnum.Approved);
};

export const handleMultiSigVoteRejected = async (event: SubstrateEvent): Promise<void> => {
  await handleMultiSigProposalVoteAction(event, MultiSigProposalVoteActionEnum.Rejected);
};

/**
 * From v7 adding a signer, removing signers or changing the signatures required invalidates every
 * proposal the multisig has made so far: the chain refuses votes on them, with no event per
 * proposal. Handlers run in event order, so a proposal added later in the same batch is created
 * after this runs and stays active.
 */
export const handleMultiSigProposalsInvalidated = async (event: SubstrateEvent): Promise<void> => {
  const { block, blockEventId } = extractArgs(event);
  if (!is7xChain(block)) {
    return;
  }
  const multisigId = getTextValue(decodeEvent(event).multisig);

  const active = await getAllByFields<MultiSigProposal>('MultiSigProposal', [
    ['multisigId', '=', multisigId],
    ['status', '=', MultiSigProposalStatusEnum.Active],
  ]);

  if (active.length) {
    active.forEach(proposal => {
      proposal.status = MultiSigProposalStatusEnum.Invalidated;
      proposal.updatedEventId = blockEventId;
    });
    await store.bulkUpdate('MultiSigProposal', active);
  }
};

/**
 * Marks deleted every pending proposal, invalidated ones included. Multisig's `on_runtime_upgrade`
 * clears every proposal, its votes and its state, with no event, when the upgrade raises the
 * transaction version above the one it stored (v3.0.0 to v8.1.2); the caller decides that.
 */
export const deletePendingProposals = async (blockEventId: string): Promise<void> => {
  const pending = await getAllByFields<MultiSigProposal>('MultiSigProposal', [
    ['status', 'in', [MultiSigProposalStatusEnum.Active, MultiSigProposalStatusEnum.Invalidated]],
  ]);

  if (pending.length) {
    pending.forEach(proposal => {
      proposal.status = MultiSigProposalStatusEnum.Deleted;
      proposal.updatedEventId = blockEventId;
    });
    await store.bulkUpdate('MultiSigProposal', pending);
  }
};
