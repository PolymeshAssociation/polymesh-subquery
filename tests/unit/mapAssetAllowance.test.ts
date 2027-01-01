/**
 * v8 asset allowances. `handleApproval` upserts the remaining allowance;
 * `handleAllowanceSpent` takes the chain's own `remainingAllowance` rather than subtracting
 * `amountSpent`, so a missed or reordered event cannot accumulate drift.
 */

import { SubstrateEvent } from '@subql/types';
import { handleAllowanceSpent, handleApproval } from '../../src/mappings/entities/assets/mapAsset';
import { codec, MockDb, mockLedgerAccountQuery, mockStore, tupleEvent } from './helpers';

const ASSET = '0xasset0000000000000000000000000a';
const OWNER = '5Owner00000000000000000000000000000000000000000000';
const SPENDER = '5Spender000000000000000000000000000000000000000000';

const allowanceEvent = (
  method: 'Approval' | 'AllowanceSpent',
  values: string[],
  blockNumber = '800'
) => tupleEvent({ section: 'asset', method, data: values.map(v => codec(v)), blockNumber });

/**
 * The same event as a struct-style one, as a later v8 testnet runtime emits it: metadata names
 * every field, in snake_case (`asset_id`, not `assetId`).
 */
const namedAllowanceEvent = (
  method: 'Approval' | 'AllowanceSpent',
  fields: Record<string, string>
): SubstrateEvent =>
  ({
    idx: 2,
    block: {
      block: { header: { number: { toString: () => '800' } } },
      specVersion: 8_000_000,
      timestamp: new Date('2026-01-01T00:00:00Z'),
      events: [],
    },
    event: {
      section: 'asset',
      method,
      data: Object.values(fields).map(v => codec(v)),
      meta: {
        fields: Object.keys(fields).map(name => ({
          name: { isSome: true, unwrap: () => codec(name) },
          typeName: { isSome: true, unwrap: () => codec('Dummy') },
        })),
      },
    },
  } as unknown as SubstrateEvent);

describe('asset allowances', () => {
  let db: MockDb;

  beforeEach(() => {
    db = mockStore({
      Account: {
        [OWNER]: { id: OWNER, address: OWNER, identityId: '0x01' },
        [SPENDER]: { id: SPENDER, address: SPENDER, identityId: '0x02' },
      },
    });
  });

  const id = `${ASSET}/${OWNER}/${SPENDER}`;

  it('handleApproval upserts the remaining allowance', async () => {
    await handleApproval(allowanceEvent('Approval', [OWNER, SPENDER, ASSET, '1000']));

    expect(db['AssetAllowance'][id]).toMatchObject({
      assetId: ASSET,
      ownerId: OWNER,
      spenderId: SPENDER,
      amount: BigInt(1000),
      totalSpent: BigInt(0),
    });

    await handleApproval(allowanceEvent('Approval', [OWNER, SPENDER, ASSET, '250']));
    expect(db['AssetAllowance'][id].amount).toBe(BigInt(250));
  });

  it('creates an Account row for a spender with no identity, which approve never checks', async () => {
    const STRANGER = '5Stranger00000000000000000000000000000000000000000';
    (globalThis as any).api.query = mockLedgerAccountQuery();

    await handleApproval(allowanceEvent('Approval', [OWNER, STRANGER, ASSET, '7']));

    expect(db['AssetAllowance'][`${ASSET}/${OWNER}/${STRANGER}`].spenderId).toBe(STRANGER);
    expect(db['Account'][STRANGER]).toMatchObject({ id: STRANGER, address: STRANGER });
  });

  it('handleApproval resolves the same fields when the runtime names asset_id in snake_case', async () => {
    await handleApproval(
      namedAllowanceEvent('Approval', {
        owner: OWNER,
        spender: SPENDER,
        asset_id: ASSET,
        amount: '1000',
      })
    );

    expect(db['AssetAllowance'][id]).toMatchObject({
      assetId: ASSET,
      ownerId: OWNER,
      spenderId: SPENDER,
      amount: BigInt(1000),
    });
  });

  it('handleAllowanceSpent sets amount from remainingAllowance, not by subtraction', async () => {
    db['AssetAllowance'] = {
      [id]: {
        id,
        assetId: ASSET,
        ownerId: OWNER,
        spenderId: SPENDER,
        amount: BigInt(1000),
        totalSpent: BigInt(0),
      },
    };

    // amountSpent 300, but the chain reports remaining 690 (a 10-unit fee, say) — take 690, not 700
    await handleAllowanceSpent(
      allowanceEvent('AllowanceSpent', [OWNER, SPENDER, ASSET, '300', '690'])
    );

    expect(db['AssetAllowance'][id].amount).toBe(BigInt(690));
    expect(db['AssetAllowance'][id].totalSpent).toBe(BigInt(300));

    await handleAllowanceSpent(
      allowanceEvent('AllowanceSpent', [OWNER, SPENDER, ASSET, '90', '600'])
    );
    expect(db['AssetAllowance'][id].amount).toBe(BigInt(600));
    expect(db['AssetAllowance'][id].totalSpent).toBe(BigInt(390));
  });

  describe('approvedEvent', () => {
    const approve = (amount: string, blockNumber: string) =>
      handleApproval(allowanceEvent('Approval', [OWNER, SPENDER, ASSET, amount], blockNumber));
    const spend = (spent: string, remaining: string, blockNumber: string) =>
      handleAllowanceSpent(
        allowanceEvent('AllowanceSpent', [OWNER, SPENDER, ASSET, spent, remaining], blockNumber)
      );
    const inBlock = (blockNumber: string) =>
      expect.stringMatching(new RegExp(`^${blockNumber.padStart(10, '0')}/`));

    it('stays at the approval when the allowance is spent', async () => {
      await approve('1000', '800');
      await spend('300', '700', '801');

      expect(db['AssetAllowance'][id]).toMatchObject({
        approvedEventId: inBlock('800'),
        updatedEventId: inBlock('801'),
      });
    });

    it('is the last approval after a revoke, and createdEvent the first', async () => {
      await approve('1000', '800');
      await approve('0', '801');
      expect(db['AssetAllowance'][id].approvedEventId).toEqual(inBlock('801'));

      await approve('500', '802');
      expect(db['AssetAllowance'][id]).toMatchObject({
        createdEventId: inBlock('800'),
        approvedEventId: inBlock('802'),
      });
    });

    it('moves when the amount is changed while the allowance is live', async () => {
      await approve('1000', '800');
      await approve('250', '801');

      expect(db['AssetAllowance'][id].approvedEventId).toEqual(inBlock('801'));
    });

    it('falls back to the spend that created the row, until an approval', async () => {
      await spend('300', '700', '800');
      expect(db['AssetAllowance'][id]).toMatchObject({
        createdEventId: inBlock('800'),
        approvedEventId: inBlock('800'),
      });

      await spend('100', '600', '801');
      expect(db['AssetAllowance'][id].approvedEventId).toEqual(inBlock('800'));

      await approve('1000', '802');
      expect(db['AssetAllowance'][id].approvedEventId).toEqual(inBlock('802'));
    });
  });
});
