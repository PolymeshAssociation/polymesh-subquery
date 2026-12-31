import { AnomalyKind, Holding, Nft } from '../../../types';
import { recordAnomaly } from '../../../utils/anomaly';
import { nftRowId } from '../../../utils/common';
import { HandlerArgs } from '../common';

/**
 * What the chain has locked of each holding: `portfolio.portfolioLockedAssets`,
 * `asset.lockedBalance` and the locked tokens. No event reports a lock, so each handler of an event
 * that comes with one applies it here: a settlement's affirmation, an offering, a distribution.
 */
export interface AssetLock {
  assetId: string;
  /** the holder: a portfolio's id (`did/number`) or an account's address */
  holderId: string;
  amount?: bigint;
  nftIds?: bigint[];
  /** the instruction that locks `nftIds`; only a settlement locks tokens */
  instructionId?: string;
}

/** The event a lock is changed by */
export type LockEvent = Pick<HandlerArgs, 'block' | 'eventIdx' | 'blockEventId'>;

interface HoldingChange {
  amount: bigint;
  tokens: number;
}

/** The locks summed by the holding they are on: one event can lock several legs of one asset */
const byHolding = (locks: AssetLock[]): Map<string, HoldingChange> => {
  const changes = new Map<string, HoldingChange>();
  locks.forEach(({ assetId, holderId, amount = BigInt(0), nftIds = [] }) => {
    const id = `${assetId}/${holderId}`;
    const change = changes.get(id) ?? { amount: BigInt(0), tokens: 0 };
    change.amount += amount;
    change.tokens += nftIds.length;
    changes.set(id, change);
  });
  return changes;
};

const changeHolding = async (
  id: string,
  { amount, tokens }: HoldingChange,
  isLock: boolean,
  { block, eventIdx, blockEventId }: LockEvent
): Promise<void> => {
  if (amount === BigInt(0) && tokens === 0) {
    return;
  }

  const holding = await Holding.get(id);
  if (!holding) {
    await recordAnomaly({
      kind: AnomalyKind.MissingReferencedEntity,
      detail: `holding ${id} is not in the index to ${isLock ? 'lock' : 'release'} assets in`,
      block,
      eventIdx,
    });
    return;
  }

  const locked = isLock ? holding.locked + amount : holding.locked - amount;
  const lockedNftCount = holding.lockedNftCount + (isLock ? tokens : -tokens);
  if (locked < BigInt(0) || lockedNftCount < 0) {
    await recordAnomaly({
      kind: AnomalyKind.MissingReferencedEntity,
      detail: `holding ${id} has ${holding.locked} and ${holding.lockedNftCount} tokens locked in the index, less than the ${amount} and ${tokens} tokens released`,
      block,
      eventIdx,
    });
  }
  holding.locked = locked < BigInt(0) ? BigInt(0) : locked;
  holding.lockedNftCount = Math.max(0, lockedNftCount);
  holding.updatedEventId = blockEventId;
  await holding.save();
};

/** Sets what each token is locked by. A token executed has already moved, so it's found by its id */
const changeTokens = async (
  locks: AssetLock[],
  isLock: boolean,
  blockEventId: string
): Promise<void> => {
  const rows = await Promise.all(
    locks.flatMap(({ assetId, nftIds = [], instructionId }) =>
      nftIds.map(async nftId => {
        const nft = await Nft.get(nftRowId(assetId, nftId.toString()));
        if (nft) {
          nft.lockedById = isLock ? instructionId : undefined;
          nft.updatedEventId = blockEventId;
        }
        return nft;
      })
    )
  );
  const found = rows.filter((nft): nft is Nft => nft !== undefined);
  if (found.length) {
    await store.bulkUpdate('Nft', found);
  }
};

const changeLocks = async (locks: AssetLock[], isLock: boolean, at: LockEvent): Promise<void> => {
  await Promise.all([
    ...[...byHolding(locks)].map(([id, change]) => changeHolding(id, change, isLock, at)),
    changeTokens(locks, isLock, at.blockEventId),
  ]);
};

export const lockAssets = (locks: AssetLock[], at: LockEvent): Promise<void> =>
  changeLocks(locks, true, at);

export const releaseAssets = (locks: AssetLock[], at: LockEvent): Promise<void> =>
  changeLocks(locks, false, at);
