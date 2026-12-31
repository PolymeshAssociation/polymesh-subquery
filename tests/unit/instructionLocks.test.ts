/**
 * What an instruction locks of its senders' holdings, and when it lets go: the chain's own
 * `lock_asset` / `unlock_asset`, which report nothing.
 */
import {
  handleAffirmationWithdrawn,
  handleInstructionFinalizedEvent,
  handleInstructionRejected,
  handleFailedToExecuteInstruction,
  handleInstructionUpdate,
} from '../../src/mappings/entities/settlements/mapSettlement';
import {
  codec,
  MockDb,
  mockBulkWrites,
  mockLedgerAccountQuery,
  mockStore,
  tupleEvent,
} from './helpers';

const I = '0000000042';
const ASSET = '0xa3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3';
const NFTS = '0xb4b4b4b4b4b4b4b4b4b4b4b4b4b4b4b4';
const DID_A = '0x0a'.padEnd(66, '0');
const DID_B = '0x0b'.padEnd(66, '0');
const ACCOUNT_B = '5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY';
const TOKEN = `${NFTS}/0000000007`;

const A = { portfolio: { did: DID_A, kind: { default: null } } };
const B = { account: ACCOUNT_B };
const HOLDING_A = `${ASSET}/${DID_A}/0`;
const HOLDING_B = `${ASSET}/${ACCOUNT_B}`;
const TOKENS_A = `${NFTS}/${DID_A}/0`;

const holding = (id: string) => ({ id, locked: BigInt(0), lockedNftCount: 0 });
const fromA = { fromId: DID_A, fromPortfolioId: `${DID_A}/0`, toId: DID_B, toAccountId: ACCOUNT_B };
const fromB = { fromId: DID_B, fromAccountId: ACCOUNT_B, toId: DID_A, toPortfolioId: `${DID_A}/0` };

describe('instruction locks', () => {
  let db: MockDb;
  let idx: number;

  const holderEvent = (method: string, holder: unknown) =>
    tupleEvent({
      section: 'settlement',
      method,
      data: [codec(DID_A), codec(holder), codec(42)],
      idx: idx++,
    });
  const affirm = (holder: unknown) =>
    handleInstructionUpdate(holderEvent('InstructionAffirmed', holder));
  const withdraw = (holder: unknown) =>
    handleAffirmationWithdrawn(holderEvent('AffirmationWithdrawn', holder));
  const instructionEvent = (method: string) =>
    tupleEvent({
      section: 'settlement',
      method,
      data: [codec(DID_A), codec(42)],
      idx: idx++,
      // the runtime stopped emitting `InstructionFailed` at 8.0
      specVersion: method === 'InstructionFailed' ? 7_002_000 : undefined,
    });
  const finalize = (method: string) => handleInstructionFinalizedEvent(instructionEvent(method));
  const reject = () => handleInstructionRejected(instructionEvent('InstructionRejected'));

  const locked = () => [db.Holding[HOLDING_A].locked, db.Holding[HOLDING_B].locked].map(Number);

  beforeEach(() => {
    idx = 1;
    const legs = [
      { ...fromA, legType: 'Fungible', assetId: ASSET, amount: BigInt(10) },
      { ...fromA, legType: 'Fungible', assetId: ASSET, amount: BigInt(5) },
      { ...fromB, legType: 'Fungible', assetId: ASSET, amount: BigInt(3) },
      { ...fromA, legType: 'NonFungible', assetId: NFTS, nftIds: [BigInt(7)] },
      { fromId: DID_A, toId: DID_B, legType: 'OffChain', ticker: 'USD', amount: BigInt(99) },
    ];
    db = mockStore({
      Instruction: { [I]: { id: I, status: 'Created', legCount: legs.length } },
      Leg: Object.fromEntries(
        legs.map((leg, i) => [
          `${I}/${i}`,
          { id: `${I}/${i}`, instructionId: I, addresses: [], ...leg },
        ])
      ),
      Holding: Object.fromEntries([HOLDING_A, HOLDING_B, TOKENS_A].map(id => [id, holding(id)])),
      Nft: { [TOKEN]: { id: TOKEN, assetId: NFTS, nftId: BigInt(7), holdingId: TOKENS_A } },
      Account: { [ACCOUNT_B]: { id: ACCOUNT_B, address: ACCOUNT_B, identityId: DID_B } },
    });
    mockBulkWrites(db, ['Nft', 'Leg']);
    (globalThis as any).api.query = mockLedgerAccountQuery();
  });

  afterEach(() => {
    expect(Object.values(db.IndexerAnomaly ?? {})).toEqual([]);
  });

  it("locks every on-chain leg a holder sends when it affirms, and no one else's", async () => {
    await affirm(A);

    expect(locked()).toEqual([15, 0]);
    expect(db.Holding[TOKENS_A].lockedNftCount).toBe(1);
    expect(db.Nft[TOKEN].lockedById).toBe(I);
  });

  it("locks an account's legs", async () => {
    await affirm(B);

    expect(locked()).toEqual([0, 3]);
  });

  it('locks once for a holder already affirmed', async () => {
    await affirm(A);
    await affirm(A);

    expect(locked()).toEqual([15, 0]);
  });

  it('unlocks when the affirmation is withdrawn', async () => {
    await affirm(A);
    await withdraw(A);

    expect(locked()).toEqual([0, 0]);
    expect(db.Holding[TOKENS_A].lockedNftCount).toBe(0);
    expect(db.Nft[TOKEN].lockedById).toBeUndefined();
  });

  it('unlocks when it executes, a token wherever it has moved to', async () => {
    await affirm(A);
    await affirm(B);
    // the transfers' events come before `InstructionExecuted`
    db.Nft[TOKEN].holdingId = `${NFTS}/${ACCOUNT_B}`;
    await finalize('InstructionExecuted');

    expect(locked()).toEqual([0, 0]);
    expect(db.Holding[TOKENS_A].lockedNftCount).toBe(0);
    expect(db.Nft[TOKEN]).toMatchObject({
      lockedById: undefined,
      holdingId: `${NFTS}/${ACCOUNT_B}`,
    });
  });

  it('keeps its locks when execution fails, until a retry executes', async () => {
    await affirm(A);
    await affirm(B);
    await finalize('InstructionFailed');
    await handleFailedToExecuteInstruction(
      tupleEvent({
        section: 'settlement',
        method: 'FailedToExecuteInstruction',
        data: [codec(42), codec({ other: null })],
        idx: idx++,
      })
    );
    expect(locked()).toEqual([15, 3]);
    expect(db.Nft[TOKEN].lockedById).toBe(I);

    await finalize('InstructionExecuted');
    expect(locked()).toEqual([0, 0]);
  });

  it("is unchanged by a mediator locking the instruction, whose assets it doesn't touch", async () => {
    await affirm(A);
    await finalize('InstructionLocked');
    expect(locked()).toEqual([15, 0]);
    await finalize('InstructionUnlocked');
    expect(locked()).toEqual([15, 0]);
  });

  it('unlocks on rejection only what is still locked', async () => {
    await affirm(A);
    await affirm(B);
    await withdraw(A);
    await reject();

    expect(locked()).toEqual([0, 0]);
  });

  it('leaves the locks other instructions hold', async () => {
    db.Holding[HOLDING_A].locked = BigInt(100);
    await affirm(A);
    await reject();

    expect(locked()).toEqual([100, 0]);
  });
});
