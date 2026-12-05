/**
 * `MultiSigProposal.params`: the calls a proposal dispatches, in the canonical encoding.
 *
 * Read from decoded call codecs, never from `toHuman()`, which formats integers and fractions for
 * display and so cannot be read back exactly.
 */
import { Codec } from '@polkadot/types/types';
import { stringCamelCase } from '@polkadot/util';
import { MultiSigProposalParams, SingleProposal } from '../../../types';
import { camelToSnakeCase } from '../../../utils';
import { BRIDGE_PROPOSALS, UTILITY_BATCHES } from '../../../utils/calls';
import { UnexpectedShapeError } from '../../../utils/codec';
import {
  argumentsJson,
  CallSource,
  CanonicalValue,
  encodeValue,
  tryCallArgs,
} from '../../args/encode';

/** A decoded call: a `Call`, or a `Box` of one, which decodes the same */
export type CallCodec = Codec & CallSource & { section: string; method: string };

/** What a proposal's params are, and why any of its arguments could not be encoded */
export interface ProposalParams {
  params: MultiSigProposalParams;
  failures: string[];
}

export const isCall = (value: unknown): value is CallCodec =>
  typeof (value as Codec | undefined)?.toRawType === 'function' &&
  (value as Codec).toRawType() === 'Call';

/**
 * A call's argument by name, such as `autoClose`; `undefined` when it has none. Metadata spells a
 * name in snake_case or camelCase depending on its version, so both sides are compared camelCased.
 */
export const argOf = (call: CallCodec, name: string): Codec | undefined => {
  const wanted = stringCamelCase(name);
  const at = call.meta.args.findIndex(arg => stringCamelCase(arg.name.toString()) === wanted);
  return at === -1 ? undefined : call.args[at];
};

/** The codecs a value holds: a call's arguments, a list's items, a struct's fields, an option's value */
const childrenOf = (value: unknown): unknown[] => {
  if (isCall(value)) {
    return value.args;
  }
  if (Array.isArray(value)) {
    return value;
  }
  if (value instanceof Map) {
    return [...value.values()];
  }
  const option = value as { isSome?: unknown; unwrap?: () => unknown } | undefined;
  if (typeof option?.isSome === 'boolean' && typeof option.unwrap === 'function') {
    return option.isSome ? [option.unwrap()] : [];
  }
  return [];
};

/**
 * The calls in a call tree that `matches` accepts, in call order. A matching call's own arguments
 * are not searched, so a proposal that itself proposes is one match, not two.
 */
export const findCalls = (value: unknown, matches: (call: CallCodec) => boolean): CallCodec[] =>
  isCall(value) && matches(value)
    ? [value]
    : childrenOf(value).flatMap(child => findCalls(child, matches));

/** One value in the canonical encoding, or the reason it isn't the shape its type promised */
const tryEncode = (
  encode: () => CanonicalValue
): { value: CanonicalValue | null; failure?: string } => {
  try {
    return { value: encode() };
  } catch (error) {
    if (!(error instanceof UnexpectedShapeError)) {
      throw error;
    }
    return { value: null, failure: error.message };
  }
};

const single = (
  module: string,
  call: string,
  args: Record<string, CanonicalValue> | null
): SingleProposal => ({ module, call, args: argumentsJson(args) });

/** One call a proposal dispatches */
const singleProposal = (call: CallCodec, failures: string[]): SingleProposal => {
  const { args, failure } = tryCallArgs(call);
  if (failure !== undefined) {
    failures.push(`${call.section}.${call.method}: ${failure}`);
  }
  return single(call.section.toLowerCase(), camelToSnakeCase(call.method), args);
};

/** No calls, for a proposal whose proposing call can't be told apart, and why */
export const unreadableParams = (failure: string, isBridge = false): ProposalParams => ({
  params: { isBridge, isBatch: false },
  failures: [failure],
});

/**
 * The calls a proposal dispatches: a `utility` batch's calls, or the one call. `expiry` and
 * `autoClose` are the proposing call's, where it has them.
 */
export const proposalParamsOf = (
  proposal: CallCodec,
  { expiry, autoClose }: { expiry?: Codec; autoClose?: Codec } = {}
): ProposalParams => {
  const failures: string[] = [];
  const optional = (name: string, codec: Codec | undefined): CanonicalValue | null => {
    const { value, failure } = tryEncode(() => (codec ? encodeValue(codec) : null));
    if (failure !== undefined) {
      failures.push(`${name}: ${failure}`);
    }
    return value;
  };
  const isBatch = proposal.section === 'utility' && UTILITY_BATCHES.has(proposal.method);
  const batched = isBatch ? (argOf(proposal, 'calls') as unknown as CallCodec[] | undefined) : [];
  if (!batched) {
    failures.push(`${proposal.section}.${proposal.method} has no calls argument`);
  }
  const calls = isBatch ? [...(batched ?? [])] : [proposal];
  const expiryValue = optional('expiry', expiry);
  const autoCloseValue = optional('autoClose', autoClose);

  return {
    params: {
      // a seeded proposal is read from storage, where a bridge proposal is this call
      isBridge: proposal.section === 'bridge' && proposal.method === 'handleBridgeTx',
      isBatch,
      batchCall: isBatch ? camelToSnakeCase(proposal.method) : undefined,
      proposals: calls.map(call => singleProposal(call, failures)),
      expiry: typeof expiryValue === 'string' ? expiryValue : undefined,
      autoClose: typeof autoCloseValue === 'boolean' ? autoCloseValue : undefined,
    },
    failures,
  };
};

/**
 * `multiSig.approve_join_identity(multisig, auth_id)`: the chain proposes `join_identity(auth_id)`
 * for the multisig, which the call itself does not carry.
 */
export const joinIdentityParams = (call: CallCodec): ProposalParams => {
  const failures: string[] = [];
  const authId = argOf(call, 'authId');
  const { value, failure } = tryEncode(() => (authId ? encodeValue(authId) : null));
  if (failure !== undefined) {
    failures.push(`multiSig.joinIdentity: ${failure}`);
  }
  return {
    params: {
      isBridge: false,
      isBatch: false,
      proposals: [
        single('multisig', 'join_identity', failure === undefined ? { authId: value } : null),
      ],
    },
    failures,
  };
};

/**
 * `bridge.propose_bridge_tx` and `batch_propose_bridge_tx` propose `bridge.handle_bridge_tx` to the
 * bridge's controller multisig, one proposal per bridge tx.
 */
export const bridgeTxParams = (bridgeTx: Codec): ProposalParams => {
  const { value, failure } = tryEncode(() => encodeValue(bridgeTx));
  return {
    params: {
      isBridge: true,
      isBatch: false,
      proposals: [
        single('bridge', 'handle_bridge_tx', failure === undefined ? { bridgeTx: value } : null),
      ],
    },
    failures: failure === undefined ? [] : [`bridge.handleBridgeTx: ${failure}`],
  };
};

/**
 * Every bridge tx a call tree proposes, in the order the bridge proposes them. A call missing its
 * argument proposes none, which leaves the txs and the proposals added different in number.
 */
export const proposedBridgeTxs = (root: unknown): Codec[] =>
  findCalls(root, call => call.section === 'bridge' && BRIDGE_PROPOSALS.has(call.method)).flatMap(
    call => {
      if (call.method === 'proposeBridgeTx') {
        const tx = argOf(call, 'bridgeTx');
        return tx ? [tx] : [];
      }
      return [...((argOf(call, 'bridgeTxs') as unknown as Codec[] | undefined) ?? [])];
    }
  );

/** The latest moment a `Date` holds, in Unix milliseconds */
const LATEST_DATE_MS = BigInt(8_640_000_000_000_000);

/**
 * When the proposal expires, from its `expiry` in Unix milliseconds. None for an expiry past the
 * latest moment a `Date` holds: the runtime bounds an expiry only from below.
 */
export const expiresAt = ({ expiry }: { expiry?: string }): Date | undefined =>
  expiry === undefined || BigInt(expiry) > LATEST_DATE_MS ? undefined : new Date(Number(expiry));
