/**
 * What a multisig proposal's status says: whether it can still be voted on, and if not, why.
 */
import {
  handleMultiSigProposalApproved,
  handleMultiSigProposalExecuted,
  handleMultiSigProposalsInvalidated,
} from '../../src/mappings/entities/multiSig/mapMultiSigProposal';
import { codec, mockBulkWrites, mockStore, namedEvent, tupleEvent } from './helpers';
import { fakeChain } from './seed/fakeChain';

const MS = '5ErsSYhQZSEqhkAG7cYvBj2KD4DK1TXpW7gtyyRDjaXg2gh5';
const DID = `0x${'01'.repeat(32)}`;
const CREATED = '0000000900/0000000001';

const proposal = (proposalId: number, status = 'Active') => ({
  id: `${MS}/${proposalId}`,
  multisigId: MS,
  proposalId,
  status,
  createdEventId: CREATED,
  updatedEventId: CREATED,
});

const multiSigEvent = (method: string, fields: Record<string, unknown>, idx = 2) =>
  namedEvent({ section: 'multiSig', method, fields, idx });

describe('a proposal reaching its threshold from 7.0', () => {
  it('leaves the status to the execution that follows in the same call', async () => {
    const db = mockStore({ MultiSigProposal: { [`${MS}/1`]: proposal(1) } });

    await handleMultiSigProposalApproved(
      multiSigEvent('ProposalApproved', { callerDid: DID, multisig: MS, proposalId: 1 }, 2)
    );
    expect(db.MultiSigProposal[`${MS}/1`]).toMatchObject({
      status: 'Active',
      updatedEventId: CREATED,
    });

    await handleMultiSigProposalExecuted(
      multiSigEvent(
        'ProposalExecuted',
        { callerDid: DID, multisig: MS, proposalId: 1, result: { ok: null } },
        3
      )
    );
    expect(db.MultiSigProposal[`${MS}/1`]).toMatchObject({
      status: 'Success',
      updatedEventId: '0000001000/0000000003',
    });
  });
});

/**
 * From 7.0 adding a signer, removing signers or changing the signatures required sets
 * `LastInvalidProposal` to the multisig's last proposal, and the chain refuses votes on it and every
 * proposal before it, with no event per proposal.
 */
describe('a change to the multisig from 7.0', () => {
  const OTHER_MS = '5FHneW46xGXgs5mUiveU4sbTyGBzmstUspZC92UhjJM694ty';
  const SIGNER = '5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY';

  const changes = [
    ['MultiSigSignerAdded', { callerDid: DID, multisig: MS, signer: SIGNER }],
    ['MultiSigSignersRemoved', { callerDid: DID, multisig: MS, signers: [SIGNER] }],
    ['MultiSigSignersRequiredChanged', { callerDid: DID, multisig: MS, sigsRequired: 2 }],
  ] as const;

  const withProposals = (rows: Record<string, unknown>) => {
    const db = mockStore({ MultiSigProposal: rows });
    mockBulkWrites(db, 'MultiSigProposal');
    return db;
  };

  const seeded = () =>
    withProposals({
      [`${MS}/0`]: proposal(0, 'Success'),
      [`${MS}/1`]: proposal(1),
      [`${MS}/2`]: proposal(2),
      [`${OTHER_MS}/0`]: { ...proposal(0), id: `${OTHER_MS}/0`, multisigId: OTHER_MS },
    });

  it.each(changes)('invalidates its active proposals on %s', async (method, fields) => {
    const db = seeded();

    await handleMultiSigProposalsInvalidated(multiSigEvent(method, fields, 4));

    expect(db.MultiSigProposal[`${MS}/1`]).toMatchObject({
      status: 'Invalidated',
      updatedEventId: '0000001000/0000000004',
    });
    expect(db.MultiSigProposal[`${MS}/2`].status).toBe('Invalidated');
    expect(db.MultiSigProposal[`${MS}/0`]).toMatchObject({
      status: 'Success',
      updatedEventId: CREATED,
    });
    expect(db.MultiSigProposal[`${OTHER_MS}/0`].status).toBe('Active');
  });

  /**
   * Handlers run in event order, so a proposal a batch adds after the change is created after this
   * handler runs, and one it added before is already in the store for it to read.
   */
  it('leaves a proposal added later in the same batch active', async () => {
    const db = withProposals({ [`${MS}/1`]: proposal(1) });

    await handleMultiSigProposalsInvalidated(multiSigEvent(...changes[1], 4));
    db.MultiSigProposal[`${MS}/2`] = proposal(2);

    expect(db.MultiSigProposal[`${MS}/1`].status).toBe('Invalidated');
    expect(db.MultiSigProposal[`${MS}/2`].status).toBe('Active');
  });

  // mainnet 17,615,909: a proposal removing a signer raises the change between its own
  // `ProposalApproved` and `ProposalExecuted`, so its execution, not the change, sets its status
  it('leaves a proposal that made the change to its own execution', async () => {
    const db = withProposals({ [`${MS}/1`]: proposal(1) });
    const executing = { callerDid: DID, multisig: MS, proposalId: 1 };

    await handleMultiSigProposalApproved(multiSigEvent('ProposalApproved', executing, 2));
    await handleMultiSigProposalsInvalidated(multiSigEvent(...changes[1], 3));
    await handleMultiSigProposalExecuted(
      multiSigEvent('ProposalExecuted', { ...executing, result: { ok: null } }, 4)
    );

    expect(db.MultiSigProposal[`${MS}/1`]).toMatchObject({
      status: 'Success',
      updatedEventId: '0000001000/0000000004',
    });
  });

  it('invalidates nothing before 7.0, whose runtime had no such rule', async () => {
    const db = seeded();

    await handleMultiSigProposalsInvalidated(
      tupleEvent({
        section: 'multiSig',
        method: 'MultiSigSignerAdded',
        specVersion: 6_003_000,
        data: [codec(DID), codec(MS), codec({ Account: SIGNER })],
      })
    );

    expect(db.MultiSigProposal[`${MS}/1`].status).toBe('Active');
  });
});

describe('a failed execution from 7.0', () => {
  // a fake chain installs its own `store` and `api`; only its registry is wanted here
  const globals = globalThis as { store?: unknown; api?: unknown };
  const { store: mockedStore, api: mockedApi } = globals;
  const v8 = fakeChain(8_002_010);
  Object.assign(globals, { store: mockedStore, api: mockedApi });

  /** The type 8.2's metadata gives `ProposalExecuted.result`: the dispatch's own `Result` */
  const resultType = (() => {
    const named = <T extends { name: { toString(): string } }>(items: T[], name: string): T => {
      const item = items.find(each => each.name.toString() === name);
      if (!item) {
        throw new Error(`8.2's metadata has no ${name}`);
      }
      return item;
    };
    const pallet = named([...v8.registry.metadata.pallets], 'MultiSig');
    const events = v8.registry.lookup.getSiType(pallet.events.unwrap().type);
    const executed = named([...events.def.asVariant.variants], 'ProposalExecuted');
    return v8.registry.createLookupType(named([...executed.fields], 'result').type);
  })();

  /** `ProposalExecuted` carrying `result`, decoded as the chain decodes it */
  const executed = (result: unknown) => {
    const event = multiSigEvent('ProposalExecuted', {
      callerDid: DID,
      multisig: MS,
      proposalId: 1,
      result: null,
    });
    (event.event.data as unknown as unknown[])[3] = v8.registry.createType(resultType, result);
    return event;
  };

  // mainnet's failed executions from 7.0: 17 pallet errors, such as balances' 0x04, and one `Token`
  it.each([
    [{ Module: { index: 5, error: '0x04000000' } }, 'balances.Expendability'],
    [{ Token: 'Frozen' }, 'Token'],
    ['BadOrigin', 'BadOrigin'],
  ])('stores why it failed, as the error it names: %j', async (error, errorType) => {
    const db = mockStore({ MultiSigProposal: { [`${MS}/1`]: proposal(1) } });

    await handleMultiSigProposalExecuted(executed({ Err: error }));

    expect(db.MultiSigProposal[`${MS}/1`]).toMatchObject({
      status: 'Failed',
      failureReason: { errorType },
    });
  });

  it('stores no reason for a success', async () => {
    const db = mockStore({ MultiSigProposal: { [`${MS}/1`]: proposal(1) } });

    await handleMultiSigProposalExecuted(executed({ Ok: null }));

    expect(db.MultiSigProposal[`${MS}/1`].status).toBe('Success');
    expect(db.MultiSigProposal[`${MS}/1`].failureReason).toBeUndefined();
  });
});
