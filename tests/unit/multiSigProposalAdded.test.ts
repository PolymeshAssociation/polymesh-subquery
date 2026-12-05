/**
 * `ProposalAdded` reads the proposal from the decoded calls of its extrinsic, built here from a
 * runtime's recorded metadata, and stores it in the canonical encoding.
 */
import * as encode from '../../src/mappings/args/encode';
import { handleMultiSigProposalAdded } from '../../src/mappings/entities/multiSig/mapMultiSigProposal';
import { CallCodec, proposalParamsOf } from '../../src/mappings/entities/multiSig/proposalParams';
import { UnexpectedShapeError } from '../../src/utils/codec';
import { codec, mockStore, tupleEvent, unnamedMeta } from './helpers';
import { FakeChain, fakeChain } from './seed/fakeChain';

const MULTISIG = '5EYCAe5ijiYfyeZ2JJCGq56LmPyNRAKzpG4QkoQkkQNB5e6Z';
const OTHER = '5FHneW46xGXgs5mUiveU4sbTyGBzmstUspZC92UhjJM694ty';
const ID = `${MULTISIG}/0`;
const EXTRINSIC_IDX = 1;

// a fake chain installs its own `store` and `api`; only its registry is wanted here
const globals = globalThis as { store?: unknown; api?: unknown };
const { store: mockedStore, api: mockedApi } = globals;
const v8 = fakeChain(8_002_010);
const v6 = fakeChain(6_002_010, 'polymesh_mainnet');
Object.assign(globals, { store: mockedStore, api: mockedApi });

/** A decoded call of `chain`'s runtime, as the extrinsic carries it */
const call = (chain: FakeChain, section: string, method: string, ...args: unknown[]) =>
  chain.registry.createType('Call', chain.call(section, method, ...args));

const remark = (chain = v8) => call(chain, 'system', 'remark', '0x68656c6c6f');
const propose = (multisig: string, proposal: unknown = remark(), expiry: unknown = null) =>
  call(v8, 'multiSig', 'createProposal', multisig, proposal, expiry);

/** A `multiSig` record for `multisig` and its `proposalId` raised by the extrinsic */
const multiSigRecord = (method: string, multisig: string, proposalId = 0) => {
  const data =
    method === 'ProposalAdded'
      ? [codec(TEST_DID), codec(multisig), codec(proposalId)]
      : [codec(TEST_DID), codec(multisig), codec(OTHER), codec(proposalId)];
  return {
    phase: { isApplyExtrinsic: true, asApplyExtrinsic: { toNumber: () => EXTRINSIC_IDX } },
    event: { section: 'multiSig', method, data, meta: unnamedMeta(data.length) },
  };
};

/** A `ProposalAdded` record for `multisig` raised by the extrinsic */
const addedRecord = (multisig: string, proposalId = 0) =>
  multiSigRecord('ProposalAdded', multisig, proposalId);

const added = (method?: unknown, { idx = 0, events = [] as unknown[], proposalId = 0 } = {}) =>
  tupleEvent({
    section: 'multiSig',
    method: 'ProposalAdded',
    specVersion: 6_000_000,
    idx,
    events,
    data: [codec(TEST_DID), codec(MULTISIG), codec(proposalId)],
    extrinsic: method && {
      idx: EXTRINSIC_IDX,
      extrinsic: { signer: { toString: () => OTHER }, method },
    },
  });

const anomalies = (db: Record<string, Record<string, unknown>>) =>
  Object.values(db.IndexerAnomaly ?? {}) as { detail: string }[];

const paramsOf = (db: Record<string, Record<string, unknown>>, id = ID) =>
  (db.MultiSigProposal[id] as { params: Record<string, unknown> }).params;

const hello = { module: 'system', call: 'remark', args: { remark: 'hello' } };

describe('handleMultiSigProposalAdded', () => {
  afterEach(() => jest.restoreAllMocks());

  it('stores a proposal with its arguments in the canonical encoding', async () => {
    const db = mockStore();
    await handleMultiSigProposalAdded(added(propose(MULTISIG, remark(), 1_900_000_000_000)));

    expect(paramsOf(db)).toEqual({
      isBridge: false,
      isBatch: false,
      batchCall: undefined,
      proposals: [hello],
      expiry: '1900000000000',
      autoClose: undefined,
    });
    expect(anomalies(db)).toHaveLength(0);
  });

  it('stores when the proposal expires as a moment readers can compare, and none without an expiry', async () => {
    const db = mockStore();
    await handleMultiSigProposalAdded(added(propose(MULTISIG, remark(), 1_900_000_000_123)));
    await handleMultiSigProposalAdded(added(propose(MULTISIG), { proposalId: 1 }));

    expect((db.MultiSigProposal[ID] as { expiresAt: Date }).expiresAt.getTime()).toBe(
      1_900_000_000_123
    );
    expect(db.MultiSigProposal[`${MULTISIG}/1`]).toHaveProperty('expiresAt', undefined);
  });

  it('keeps an expiry past the latest date in params only, and records why', async () => {
    const db = mockStore();
    await handleMultiSigProposalAdded(added(propose(MULTISIG, remark(), '18446744073709551615')));
    await handleMultiSigProposalAdded(
      added(propose(MULTISIG, remark(), 8_640_000_000_000_000), { proposalId: 1 })
    );

    expect(paramsOf(db).expiry).toBe('18446744073709551615');
    expect(db.MultiSigProposal[ID]).toHaveProperty('expiresAt', undefined);
    expect(anomalies(db).map(({ detail }) => detail)).toEqual([
      `ProposalAdded ${ID}: its expiry 18446744073709551615 is past the latest date, so expiresAt is left empty`,
    ]);
    expect(
      (db.MultiSigProposal[`${MULTISIG}/1`] as { expiresAt: Date }).expiresAt.toISOString()
    ).toBe('+275760-09-13T00:00:00.000Z');
  });

  it('keeps every digit of a balance', async () => {
    const db = mockStore();
    const transfer = call(v8, 'balances', 'transferWithMemo', OTHER, '123456789012345678901', null);
    await handleMultiSigProposalAdded(added(propose(MULTISIG, transfer)));

    expect(paramsOf(db).proposals).toEqual([
      {
        module: 'balances',
        call: 'transfer_with_memo',
        args: { dest: { Id: OTHER }, value: '123456789012345678901', memo: null },
      },
    ]);
  });

  it('keeps a per-billion value as its exact parts', async () => {
    const db = mockStore();
    const validate = call(v8, 'staking', 'validate', { commission: 123_456_789, blocked: false });
    await handleMultiSigProposalAdded(added(propose(MULTISIG, validate)));

    expect(paramsOf(db).proposals).toEqual([
      {
        module: 'staking',
        call: 'validate',
        args: { prefs: { commission: '123456789', blocked: false } },
      },
    ]);
  });

  it('stores a batch as its calls and the batch it was', async () => {
    const db = mockStore();
    const batch = call(v8, 'utility', 'batchAll', [remark(), remark()]);
    await handleMultiSigProposalAdded(added(propose(MULTISIG, batch)));

    expect(paramsOf(db)).toMatchObject({
      isBatch: true,
      batchCall: 'batch_all',
      proposals: [hello, hello],
    });
  });

  it('stores a force_batch as a batch', async () => {
    const db = mockStore();
    const batch = call(v8, 'utility', 'forceBatch', [remark()]);
    await handleMultiSigProposalAdded(added(propose(MULTISIG, batch)));

    expect(paramsOf(db)).toMatchObject({
      isBatch: true,
      batchCall: 'force_batch',
      proposals: [hello],
    });
  });

  it('keeps a nested batch whole inside the call that carries it', async () => {
    const db = mockStore();
    const inner = call(v8, 'utility', 'batch', [remark()]);
    await handleMultiSigProposalAdded(
      added(propose(MULTISIG, call(v8, 'utility', 'batch', [inner])))
    );

    expect(paramsOf(db).proposals).toEqual([
      {
        module: 'utility',
        call: 'batch',
        args: {
          calls: [{ section: 'system', method: 'remark', args: { remark: 'hello' } }],
        },
      },
    ]);
  });

  it.each([
    ['utility.batch', () => call(v8, 'utility', 'batch', [remark(), propose(MULTISIG)])],
    [
      'relayer.relay_tx',
      () =>
        call(
          v8,
          'relayer',
          'relayTx',
          OTHER,
          { Sr25519: '0x' + '00'.repeat(64) },
          propose(MULTISIG),
          1
        ),
    ],
  ])('finds the proposing call inside %s', async (_name, wrapper) => {
    const db = mockStore();
    await handleMultiSigProposalAdded(added(wrapper()));

    expect(paramsOf(db).proposals).toEqual([hello]);
    expect(anomalies(db)).toHaveLength(0);
  });

  it("takes the proposal to this multisig, not the outer multisig's proposal carrying it", async () => {
    const db = mockStore();
    await handleMultiSigProposalAdded(added(propose(OTHER, propose(MULTISIG))));

    expect(paramsOf(db).proposals).toEqual([hello]);
  });

  it('reads expiry and auto close from a call before 7.0', async () => {
    const db = mockStore();
    const proposing = call(
      v6,
      'multiSig',
      'createProposalAsKey',
      MULTISIG,
      remark(v6),
      1_900_000_000_000,
      true
    );
    await handleMultiSigProposalAdded(added(proposing));

    expect(paramsOf(db)).toEqual({
      isBridge: false,
      isBatch: false,
      batchCall: undefined,
      proposals: [hello],
      expiry: '1900000000000',
      autoClose: true,
    });
  });

  it('stores the join_identity that approve_join_identity proposes', async () => {
    const db = mockStore();
    await handleMultiSigProposalAdded(
      added(call(v8, 'multiSig', 'approveJoinIdentity', MULTISIG, '18446744073709551615'))
    );

    expect(paramsOf(db)).toEqual({
      isBridge: false,
      isBatch: false,
      proposals: [
        { module: 'multisig', call: 'join_identity', args: { authId: '18446744073709551615' } },
      ],
    });
  });

  describe('a bridge proposal', () => {
    const hash = (nonce: number) => '0x' + `${nonce}`.padStart(2, '0').repeat(32);
    const tx = (nonce: number) => ({
      nonce,
      recipient: OTHER,
      amount: '123456789012345678',
      txHash: hash(nonce),
    });
    const handled = (nonce: number) => ({
      module: 'bridge',
      call: 'handle_bridge_tx',
      args: {
        bridgeTx: {
          nonce: `${nonce}`,
          recipient: OTHER,
          amount: '123456789012345678',
          txHash: hash(nonce),
        },
      },
    });

    const approvedRecord = (proposalId: number) =>
      multiSigRecord('ProposalApproved', MULTISIG, proposalId);
    /** `TxsHandled` for txs whose nonces are given, a negative nonce for one that failed */
    const handledRecord = (...nonces: number[]) => {
      const handledTxs = v6.registry.createType(
        'Vec<(AccountId32,u32,PalletBridgeHandledTxStatus)>',
        nonces.map(nonce => [OTHER, Math.abs(nonce), nonce < 0 ? { Error: '0x01' } : 'Success'])
      );
      return {
        phase: { isApplyExtrinsic: true, asApplyExtrinsic: { toNumber: () => EXTRINSIC_IDX } },
        event: {
          section: 'bridge',
          method: 'TxsHandled',
          data: [handledTxs],
          meta: unnamedMeta(1),
        },
      };
    };

    // a batch of one is how mainnet and testnet proposed almost every bridge tx
    it('is the handle_bridge_tx of the one tx proposed', async () => {
      const db = mockStore();
      await handleMultiSigProposalAdded(
        added(call(v6, 'bridge', 'batchProposeBridgeTx', [tx(7)]), {
          events: [addedRecord(MULTISIG), approvedRecord(0), handledRecord(7)],
        })
      );

      expect(paramsOf(db)).toEqual({
        isBridge: true,
        isBatch: false,
        proposals: [handled(7)],
      });
      expect(anomalies(db)).toHaveLength(0);
    });

    it('of a batch is the tx whose approval follows it', async () => {
      const db = mockStore();
      const batch = call(v6, 'bridge', 'batchProposeBridgeTx', [tx(1), tx(2)]);
      const events = [
        addedRecord(MULTISIG),
        approvedRecord(0),
        addedRecord(MULTISIG, 1),
        approvedRecord(1),
        handledRecord(1, 2),
      ];
      await handleMultiSigProposalAdded(added(batch, { idx: 0, events }));
      await handleMultiSigProposalAdded(added(batch, { idx: 2, events, proposalId: 1 }));

      expect(paramsOf(db).proposals).toEqual([handled(1)]);
      expect(paramsOf(db, `${MULTISIG}/1`).proposals).toEqual([handled(2)]);
      expect(anomalies(db)).toHaveLength(0);
    });

    it('skips a tx that approved a proposal already made', async () => {
      const db = mockStore();
      const batch = call(v6, 'bridge', 'batchProposeBridgeTx', [tx(1), tx(2)]);
      const events = [
        approvedRecord(5),
        addedRecord(MULTISIG, 6),
        approvedRecord(6),
        handledRecord(1, 2),
      ];
      await handleMultiSigProposalAdded(added(batch, { idx: 1, events, proposalId: 6 }));

      expect(paramsOf(db, `${MULTISIG}/6`).proposals).toEqual([handled(2)]);
      expect(anomalies(db)).toHaveLength(0);
    });

    it('skips a tx that failed', async () => {
      const db = mockStore();
      const batch = call(v6, 'bridge', 'batchProposeBridgeTx', [tx(1), tx(2)]);
      const events = [addedRecord(MULTISIG), approvedRecord(0), handledRecord(-1, 2)];
      await handleMultiSigProposalAdded(added(batch, { idx: 0, events }));

      expect(paramsOf(db).proposals).toEqual([handled(2)]);
      expect(anomalies(db)).toHaveLength(0);
    });

    it('reads the same from the call storage holds, as a seed does', () => {
      const stored = call(v6, 'bridge', 'handleBridgeTx', tx(3)) as unknown as CallCodec;

      expect(proposalParamsOf(stored)).toEqual({
        params: {
          isBridge: true,
          isBatch: false,
          batchCall: undefined,
          proposals: [handled(3)],
          expiry: undefined,
          autoClose: undefined,
        },
        failures: [],
      });
    });

    it('records an anomaly when the approvals and the txs handled differ in number', async () => {
      const db = mockStore();
      const batch = call(v6, 'bridge', 'batchProposeBridgeTx', [tx(1), tx(2)]);
      await handleMultiSigProposalAdded(
        added(batch, { events: [addedRecord(MULTISIG), approvedRecord(0), handledRecord(1, 2)] })
      );

      expect(paramsOf(db)).toEqual({ isBridge: true, isBatch: false });
      expect(anomalies(db).map(({ detail }) => detail)).toEqual([
        `ProposalAdded ${ID}: its extrinsic proposes 2 bridge txs (2 handled) and approves 1 proposal of this multisig, so which tx it carries can't be told`,
      ]);
    });

    // `propose_bridge_tx` raises no `TxsHandled`; no chain has used it
    it('records an anomaly for propose_bridge_tx, which raises no TxsHandled', async () => {
      const db = mockStore();
      await handleMultiSigProposalAdded(
        added(call(v6, 'bridge', 'proposeBridgeTx', tx(7)), {
          events: [addedRecord(MULTISIG), approvedRecord(0)],
        })
      );

      expect(paramsOf(db)).toEqual({ isBridge: true, isBatch: false });
      expect(anomalies(db).map(({ detail }) => detail)).toEqual([
        `ProposalAdded ${ID}: its extrinsic proposes 1 bridge tx (no TxsHandled) and approves 1 proposal of this multisig, so which tx it carries can't be told`,
      ]);
    });
  });

  it('writes the row and records an anomaly when no call proposes to the multisig', async () => {
    const db = mockStore();
    await handleMultiSigProposalAdded(added(call(v8, 'multiSig', 'approve', MULTISIG, 0, null)));

    expect(paramsOf(db).proposals).toBeUndefined();
    expect(anomalies(db)).toHaveLength(1);
  });

  it("pairs calls proposing to the same multisig with its proposals in the extrinsic's order", async () => {
    const db = mockStore();
    const join = call(v8, 'multiSig', 'approveJoinIdentity', MULTISIG, 5);
    const batch = call(v8, 'utility', 'batch', [propose(MULTISIG), propose(OTHER), join]);
    const events = [addedRecord(MULTISIG), addedRecord(OTHER), addedRecord(MULTISIG, 1)];
    await handleMultiSigProposalAdded(added(batch, { idx: 0, events }));
    await handleMultiSigProposalAdded(added(batch, { idx: 2, events, proposalId: 1 }));

    expect(paramsOf(db).proposals).toEqual([hello]);
    expect(paramsOf(db, `${MULTISIG}/1`).proposals).toEqual([
      { module: 'multisig', call: 'join_identity', args: { authId: '5' } },
    ]);
    expect(anomalies(db)).toHaveLength(0);
  });

  it('records an anomaly when the calls proposing to the multisig and its proposals differ in number', async () => {
    const db = mockStore();
    await handleMultiSigProposalAdded(
      added(call(v8, 'utility', 'batch', [propose(MULTISIG), propose(MULTISIG)]), {
        events: [addedRecord(MULTISIG)],
      })
    );

    expect(paramsOf(db).proposals).toBeUndefined();
    expect(anomalies(db).map(({ detail }) => detail)).toEqual([
      `ProposalAdded ${ID}: 2 calls in its extrinsic propose to this multisig but it adds 1 proposal, so which call this is can't be told`,
    ]);
  });

  it("keeps a call whose arguments don't encode, without its arguments, and records why", async () => {
    const db = mockStore();
    jest
      .spyOn(encode, 'tryCallArgs')
      .mockReturnValueOnce({ args: null, refs: [], failure: 'Vec<u8> was expected' });
    await handleMultiSigProposalAdded(added(propose(MULTISIG)));

    expect(paramsOf(db).proposals).toEqual([{ module: 'system', call: 'remark' }]);
    expect(anomalies(db).map(({ detail }) => detail)).toEqual([
      `ProposalAdded ${ID}: system.remark: Vec<u8> was expected`,
    ]);
  });

  it("keeps the proposal and records why when its expiry doesn't encode", async () => {
    const db = mockStore();
    jest.spyOn(encode, 'encodeValue').mockImplementationOnce(() => {
      throw new UnexpectedShapeError('u64 was expected');
    });
    await handleMultiSigProposalAdded(added(propose(MULTISIG, remark(), 1_900_000_000_000)));

    expect(paramsOf(db)).toMatchObject({ proposals: [hello], expiry: undefined });
    expect(anomalies(db).map(({ detail }) => detail)).toEqual([
      `ProposalAdded ${ID}: expiry: u64 was expected`,
    ]);
  });

  it('writes the row and records an anomaly with no extrinsic at all', async () => {
    const db = mockStore();
    await handleMultiSigProposalAdded(added());

    expect(db.MultiSigProposal[ID]).toBeDefined();
    expect(anomalies(db)).toHaveLength(1);
  });
});
