import { handleStakingEvent } from '../../src/mappings/entities/events/mapStakingEvent';
import { handlePayoutStarted } from '../../src/mappings/entities/identities/mapPolyxLedger';
import { IndexerAnomaly } from '../../src/types';
import { padId } from '../../src/utils/common';
import { __resetStakingCaches, resolveController } from '../../src/utils/staking';
import { codec, mockStore, namedEvent, tupleEvent, unnamedMeta } from './helpers';

const ALICE = '5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY';
const BOB = '5FHneW46xGXgs5mUiveU4sbTyGBzmstUspZC92UhjJM694ty';

describe('handleStakingEvent', () => {
  it('an unhandled v8 staking event records an IndexerAnomaly instead of silently dropping amount', async () => {
    const db = mockStore();

    // `Chilled` isn't registered against `handleStakingEvent` in project.ts today, but exercises
    // the same `get8xStakingEventDetails` fallthrough any future registration would hit.
    await handleStakingEvent(
      namedEvent({ section: 'staking', method: 'Chilled', fields: { stash: ALICE } })
    );

    const [row] = Object.values(db.StakingEvent) as any[];

    expect(row).toMatchObject({ stashId: ALICE });
    expect(row.amount).toBeUndefined();
    expect(Object.keys(db.IndexerAnomaly ?? {})).toHaveLength(1);
  });

  it('an unhandled v8 event with no stash field records an anomaly instead of throwing', async () => {
    const db = mockStore();

    // `EraPaid` isn't registered against `handleStakingEvent` in project.ts, but has no `stash`
    // field at all — exercising the default branch's safe (`'stash' in decoded`) read.
    await expect(
      handleStakingEvent(
        namedEvent({
          section: 'staking',
          method: 'EraPaid',
          fields: { eraIndex: 5, validatorPayout: '100', remainder: '5' },
        })
      )
    ).resolves.not.toThrow();

    const [row] = Object.values(db.StakingEvent) as any[];

    expect(row.stashId).toBeUndefined();
    expect(Object.keys(db.IndexerAnomaly ?? {})).toHaveLength(1);
  });

  it('decodes a pre-v8 tuple Nominated event without needing a registered decode shape', async () => {
    const db = mockStore();

    await expect(
      handleStakingEvent(
        tupleEvent({
          section: 'staking',
          method: 'Nominated',
          data: [codec(TEST_DID), codec(ALICE), codec(['0xvalidator1'])],
          specVersion: 7_004_001,
        })
      )
    ).resolves.not.toThrow();

    const [row] = Object.values(db.StakingEvent) as any[];

    expect(row).toMatchObject({ stashId: ALICE, nominatedValidators: ['0xvalidator1'] });
  });

  it('v8 Rewarded decodes the RewardDestination and resolves the recipient account', async () => {
    const db = mockStore();

    await handleStakingEvent(
      namedEvent({
        section: 'staking',
        method: 'Rewarded',
        fields: { stash: ALICE, dest: { account: BOB }, amount: '500' },
      })
    );

    const [row] = Object.values(db.StakingEvent) as any[];

    expect(row).toMatchObject({
      stashId: ALICE,
      amount: BigInt(500),
      rewardDestination: 'Account',
      rewardDestinationAccountId: BOB,
    });
  });

  /**
   * v8 `make_payout` still pays the deprecated `Controller` payee, to `bonded(stash)`; the event
   * names only the variant.
   */
  describe('a v8 reward to a Controller payee', () => {
    const CONTROLLER = '5DAAnrj7VHTznn2AWBemMuyBwZWs6FNFjdyVXUeYum3PTXFy';

    const rewardToController = () =>
      handleStakingEvent(
        namedEvent({
          section: 'staking',
          method: 'Rewarded',
          fields: { stash: ALICE, dest: 'Controller', amount: '250' },
        })
      );

    const bonded = (read: jest.Mock) => {
      (globalThis as any).api.query = { staking: { bonded: read } };
    };

    beforeEach(() => __resetStakingCaches());

    afterEach(() => {
      (globalThis as any).api.query = {};
    });

    it('names the controller as the payee', async () => {
      const db = mockStore();
      bonded(jest.fn().mockResolvedValue({ toJSON: () => CONTROLLER }));

      await rewardToController();

      const [row] = Object.values(db.StakingEvent) as any[];
      expect(row).toMatchObject({
        stashId: ALICE,
        rewardDestination: 'Controller',
        rewardDestinationAccountId: CONTROLLER,
      });
    });

    it('shares the controller read with the balance ledger, reading it once per block', async () => {
      mockStore();
      const read = jest.fn().mockResolvedValue({ toJSON: () => CONTROLLER });
      bonded(read);

      await rewardToController();
      // what the balance ledger's handler calls for the same reward
      expect(await resolveController(ALICE, padId('1000'))).toBe(CONTROLLER);

      expect(read).toHaveBeenCalledTimes(1);
    });

    it('names the stash, as the ledger credits it, when the stash is its own controller', async () => {
      const db = mockStore();
      bonded(jest.fn().mockResolvedValue({ toJSON: () => null }));

      await rewardToController();

      const [row] = Object.values(db.StakingEvent) as any[];
      expect(row.rewardDestinationAccountId).toBe(ALICE);
    });

    it('names the stash and records an anomaly when the controller does not decode', async () => {
      const db = mockStore();
      bonded(
        jest
          .fn()
          .mockRejectedValue(new Error('createType(AccountId):: Unable to decode on index 0'))
      );
      const anomaly = jest.spyOn(IndexerAnomaly.prototype, 'save').mockResolvedValue(undefined);

      await rewardToController();

      expect(anomaly).toHaveBeenCalledTimes(1);
      anomaly.mockRestore();
      const [row] = Object.values(db.StakingEvent) as any[];
      expect(row.rewardDestinationAccountId).toBe(ALICE);
    });

    it('fails the block when the controller read fails, rather than naming the stash', async () => {
      mockStore();
      bonded(jest.fn().mockRejectedValue(new Error('WebSocket is not connected')));

      await expect(rewardToController()).rejects.toThrow('WebSocket is not connected');
    });
  });

  it('SlashReported logs the reported validator, not an anomaly, at either era', async () => {
    const db = mockStore();

    await handleStakingEvent(
      namedEvent({
        section: 'staking',
        method: 'SlashReported',
        fields: { validator: ALICE, fraction: 100_000, slashEra: 12 },
      })
    );

    expect(Object.values(db.StakingEvent)[0]).toMatchObject({ stashId: ALICE });
    expect(db.IndexerAnomaly ?? {}).toEqual({});

    await handleStakingEvent(
      tupleEvent({
        section: 'staking',
        method: 'SlashReported',
        data: [codec(ALICE), codec(100_000), codec(12)],
        specVersion: 7_004_001,
        idx: 1,
      })
    );

    expect(Object.values(db.StakingEvent)).toHaveLength(2);
    expect(db.IndexerAnomaly ?? {}).toEqual({});
  });

  it('v8 Bonded/Unbonded still decode amount through the named-field path', async () => {
    const db = mockStore();

    await handleStakingEvent(
      namedEvent({ section: 'staking', method: 'Bonded', fields: { stash: ALICE, amount: '4000' } })
    );

    const [row] = Object.values(db.StakingEvent) as any[];

    expect(row).toMatchObject({ stashId: ALICE, amount: BigInt(4000) });
  });

  it("stamps the block's time on the row, so a stash's events can be read by date", async () => {
    const db = mockStore();

    await handleStakingEvent(
      namedEvent({ section: 'staking', method: 'Bonded', fields: { stash: ALICE, amount: '4000' } })
    );

    const [row] = Object.values(db.StakingEvent) as any[];

    expect(row.datetime).toEqual(new Date('2026-01-01T00:00:00Z'));
  });

  describe('the identity of a pre-v8 Unbonded', () => {
    const STASH_DID = '0x0200000000000000000000000000000000000000000000000000000000000000';
    const ZERO_DID = `0x${'00'.repeat(32)}`;
    const SUDO_DID = '0x0300000000000000000000000000000000000000000000000000000000000000';

    const seedStash = () =>
      mockStore({ Account: { [ALICE]: { id: ALICE, address: ALICE, identityId: STASH_DID } } });

    const extrinsicPhase = (extrinsicIdx: number) => ({
      type: 'ApplyExtrinsic',
      isApplyExtrinsic: true,
      asApplyExtrinsic: { toNumber: () => extrinsicIdx },
    });
    const namedPhase = (type: string) => ({ type, isApplyExtrinsic: false });

    const record = (method: string, data: unknown[], phase: unknown = extrinsicPhase(1)) => ({
      phase,
      event: { section: 'staking', method, data, meta: unnamedMeta(data.length) },
    });

    const unbonded = (did: string, events: unknown[] = [], extrinsicIdx = 1) =>
      tupleEvent({
        section: 'staking',
        method: 'Unbonded',
        data: [codec(did), codec(ALICE), codec('500')],
        specVersion: 6_003_050,
        idx: 0,
        extrinsic: { idx: extrinsicIdx, extrinsic: { hash: { toJSON: () => '0xab' } } },
        events,
      });

    it('keeps the caller identity of an ordinary unbond', async () => {
      const db = seedStash();

      await handleStakingEvent(unbonded(STASH_DID));

      expect(Object.values(db.StakingEvent)[0]).toMatchObject({ identityId: STASH_DID });
    });

    it('falls back to the stash identity when the origin was root (zero DID)', async () => {
      const db = seedStash();

      await handleStakingEvent(unbonded(ZERO_DID));

      expect(Object.values(db.StakingEvent)[0]).toMatchObject({ identityId: STASH_DID });
    });

    it('falls back to the stash identity when a CDD expiry run by a signed caller emitted it', async () => {
      const db = seedStash();
      const events = [
        record('Unbonded', []),
        record('InvalidatedNominators', [codec(SUDO_DID), codec(BOB), codec([ALICE])]),
      ];

      await handleStakingEvent(unbonded(SUDO_DID, events));

      expect(Object.values(db.StakingEvent)[0]).toMatchObject({ identityId: STASH_DID });
    });

    it('ignores an InvalidatedNominators from a different extrinsic', async () => {
      const db = seedStash();
      const events = [
        record('Unbonded', []),
        record(
          'InvalidatedNominators',
          [codec(SUDO_DID), codec(BOB), codec([ALICE])],
          extrinsicPhase(2)
        ),
      ];

      await handleStakingEvent(unbonded(SUDO_DID, events));

      expect(Object.values(db.StakingEvent)[0]).toMatchObject({ identityId: SUDO_DID });
    });

    const invalidated = (phase: unknown, nominators = [ALICE]) =>
      record('InvalidatedNominators', [codec(SUDO_DID), codec(BOB), codec(nominators)], phase);

    it('recognises a CDD expiry that ran outside any extrinsic, in the Initialization phase', async () => {
      const db = seedStash();
      const initialization = namedPhase('Initialization');
      const events = [record('Unbonded', [], initialization), invalidated(initialization)];

      await handleStakingEvent({ ...unbonded(SUDO_DID, events), extrinsic: undefined } as any);

      expect(Object.values(db.StakingEvent)[0]).toMatchObject({ identityId: STASH_DID });
    });

    it('stops scanning at a change of phase', async () => {
      const db = seedStash();
      const events = [record('Unbonded', []), invalidated(namedPhase('Finalization'))];

      await handleStakingEvent(unbonded(SUDO_DID, events));

      expect(Object.values(db.StakingEvent)[0]).toMatchObject({ identityId: SUDO_DID });
    });

    it('does not take another stash being expired for this one', async () => {
      const db = seedStash();
      const events = [record('Unbonded', []), invalidated(extrinsicPhase(1), [BOB])];

      await handleStakingEvent(unbonded(SUDO_DID, events));

      expect(Object.values(db.StakingEvent)[0]).toMatchObject({ identityId: SUDO_DID });
    });
  });

  it('stamps eraIndex from the same PayoutStarted cache PolyxEntry already uses', async () => {
    const db = mockStore();

    await handlePayoutStarted(
      namedEvent({
        section: 'staking',
        method: 'PayoutStarted',
        fields: { eraIndex: 7, validatorStash: ALICE },
      })
    );

    await handleStakingEvent(
      namedEvent({
        section: 'staking',
        method: 'Rewarded',
        fields: { stash: ALICE, dest: { account: BOB }, amount: '500' },
        idx: 1,
      })
    );

    const [row] = Object.values(db.StakingEvent) as any[];

    expect(row).toMatchObject({
      stashId: ALICE,
      eraIndex: 7,
      rewardDestination: 'Account',
      rewardDestinationAccountId: BOB,
    });
  });

  it("records which validator's payout paid each reward, and nothing on other events", async () => {
    const db = mockStore();
    const CAROL = '5FLSigC9HGRKVhB9FiEo4Y3koPsNmBmLJbpXg2mp1hXcS59Y';
    const payout = (validator: string, idx: number) =>
      handlePayoutStarted(
        namedEvent({
          section: 'staking',
          method: 'PayoutStarted',
          fields: { eraIndex: 7, validatorStash: validator, page: 0, next: null },
          blockNumber: '2000',
          idx,
        })
      );
    const event = (method: string, fields: Record<string, unknown>, idx: number) =>
      handleStakingEvent(
        namedEvent({ section: 'staking', method, fields, blockNumber: '2000', idx })
      );

    // two payouts back to back in one block, each paying a nominator
    await payout(ALICE, 0);
    await event('Rewarded', { stash: BOB, dest: 'Staked', amount: '10' }, 1);
    await payout(CAROL, 2);
    await event('Rewarded', { stash: BOB, dest: 'Staked', amount: '20' }, 3);
    await event('Bonded', { stash: BOB, amount: '5' }, 4);

    const rows = Object.values(db.StakingEvent) as any[];
    expect(rows.map(row => [row.eventId, row.validatorId])).toEqual([
      ['Rewarded', ALICE],
      ['Rewarded', CAROL],
      ['Bonded', undefined],
    ]);
  });

  /** Before v7.0 no `PayoutStarted` names the validator, so a reward records none. */
  it('records no validator for a pre-v7 reward', async () => {
    const db = mockStore();

    await handleStakingEvent(
      tupleEvent({
        section: 'staking',
        method: 'Reward',
        data: [codec('0xdid'), codec(BOB), codec('10')],
        specVersion: 6_000_000,
        blockNumber: '3000',
      })
    );

    expect(Object.values(db.StakingEvent)[0]).toMatchObject({ validatorId: undefined });
  });
});
