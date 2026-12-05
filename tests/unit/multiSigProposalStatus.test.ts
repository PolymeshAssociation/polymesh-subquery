/**
 * What a multisig proposal's status says: whether it can still be voted on, and if not, why.
 */
import {
  handleMultiSigProposalApproved,
  handleMultiSigProposalExecuted,
} from '../../src/mappings/entities/multiSig/mapMultiSigProposal';
import { mockStore, namedEvent } from './helpers';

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
