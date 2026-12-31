import { AffirmStatusEnum, LegTypeEnum } from '../../../types/enums';
import { Instruction } from '../../../types/models/Instruction';
import { InstructionAffirmation } from '../../../types/models/InstructionAffirmation';
import { Leg } from '../../../types/models/Leg';
import { HolderRef } from '../../../utils/settlements';
import { AssetLock, LockEvent, lockAssets, releaseAssets } from '../assets/assetLocks';

/**
 * What an instruction locks: the chain locks each on-chain leg when its sender affirms, and unlocks
 * it when the sender withdraws or the instruction executes or is rejected. A failed execution
 * unlocks nothing (the chain reverts it), and `InstructionLocked` is a state of the instruction,
 * not of its assets.
 */

/** The lock an affirmed leg holds on its sender; none for an off-chain leg */
export const legLock = (
  leg: Pick<Leg, 'legType' | 'assetId' | 'fromAccountId' | 'fromPortfolioId' | 'amount' | 'nftIds'>,
  instructionId: string
): AssetLock | undefined => {
  const holderId = leg.fromAccountId ?? leg.fromPortfolioId;
  if (leg.legType === LegTypeEnum.OffChain || !leg.assetId || !holderId) {
    return undefined;
  }
  return {
    assetId: leg.assetId,
    holderId,
    amount: leg.amount ?? undefined,
    nftIds: leg.nftIds ?? undefined,
    instructionId,
  };
};

const legLocks = async ({
  id,
  legCount,
}: Pick<Instruction, 'id' | 'legCount'>): Promise<AssetLock[]> => {
  const legs = await Promise.all(
    Array.from({ length: legCount }, (_, legIndex) => Leg.get(`${id}/${legIndex}`))
  );
  return legs.flatMap(leg => (leg && legLock(leg, id)) ?? []);
};

/** The locks of the legs one holder sends; none before the instruction's creation is indexed */
const holderLocks = async (instructionId: string, holder: HolderRef): Promise<AssetLock[]> => {
  const instruction = await Instruction.get(instructionId);
  const holderId = holder.accountId ?? holder.portfolioId;
  return instruction
    ? (await legLocks(instruction)).filter(lock => lock.holderId === holderId)
    : [];
};

/** Locks or unlocks a holder's legs when its approval goes from `before` to `after` */
export const applyApprovalChange = async (
  instructionId: string,
  holder: HolderRef,
  before: AffirmStatusEnum | undefined,
  after: AffirmStatusEnum,
  at: LockEvent
): Promise<void> => {
  const [was, is] = [before, after].map(status => status === AffirmStatusEnum.Affirmed);
  if (was === is) {
    return;
  }
  const locks = await holderLocks(instructionId, holder);
  await (is ? lockAssets(locks, at) : releaseAssets(locks, at));
};

/**
 * Unlocks what an instruction still holds as it executes or is rejected: the legs of the senders
 * that affirmed. It does either once, and the approvals keep their status after it.
 */
export const releaseInstruction = async (
  instruction: Instruction,
  at: LockEvent
): Promise<void> => {
  const locks = await legLocks(instruction);
  const senders = [...new Set(locks.map(({ holderId }) => holderId))];
  const approvals = await Promise.all(
    senders.map(holderId => InstructionAffirmation.get(`${instruction.id}/${holderId}`))
  );
  const affirmed = new Set(
    senders.filter((_, i) => approvals[i]?.status === AffirmStatusEnum.Affirmed)
  );
  await releaseAssets(
    locks.filter(({ holderId }) => affirmed.has(holderId)),
    at
  );
};
