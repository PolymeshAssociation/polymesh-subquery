/**
 * Groups of runtime calls more than one handler has to recognise, by method name as a decoded
 * call gives it (camelCase), within their pallet.
 */

/** `utility` calls that dispatch a list of calls, in every runtime's spelling */
export const UTILITY_BATCHES: ReadonlySet<string> = new Set([
  'batch',
  'batchAll',
  'batchAtomic',
  'batchOptimistic',
  'forceBatch',
  'batchOld',
]);

/** `bridge` calls that propose bridge txs to the bridge's controller multisig */
export const BRIDGE_PROPOSALS: ReadonlySet<string> = new Set([
  'proposeBridgeTx',
  'batchProposeBridgeTx',
]);
