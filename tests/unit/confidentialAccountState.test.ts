/**
 * The account state updates the chain reports from 8.2.1: one per account tree leaf, saying which
 * action produced it and which nullifier it spent. A client that lost its local state rebuilds it
 * from these, so each must map its nullifier to its leaf, its kind and the settlement leg.
 *
 * The events are decoded with the real 8.2.1 metadata: blocks recorded from testnet are replayed
 * through the handlers in chain order, and the variants testnet has not emitted yet are built from
 * the same registry.
 */
import { Metadata, TypeRegistry } from '@polkadot/types';
import { getSpecTypes } from '@polkadot/types-known';
import { Codec } from '@polkadot/types/types';
import { SubstrateEvent } from '@subql/types';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import chainTypes from '../../src/chainTypes';
import {
  handleConfidentialAccountStateUpdated,
  nullifierPrefixOf,
} from '../../src/mappings/entities/confidentialAssets/mapConfidentialAccountState';
import {
  handleConfidentialAccountAssetRegistered,
  handleConfidentialAssetMinted,
} from '../../src/mappings/entities/confidentialAssets/mapConfidentialAsset';
import { handleConfidentialCurveTreeLeafUpdated } from '../../src/mappings/entities/confidentialAssets/mapConfidentialCurveTree';
import {
  handleConfidentialLegPartyUpdated,
  handleConfidentialSettlementStatusUpdated,
} from '../../src/mappings/entities/confidentialAssets/mapConfidentialSettlement';
import { padId } from '../../src/utils';
import recorded from '../fixtures/confidential/account-state-8002010.json';
import { MockDb, mockStore } from './helpers';

const SPEC_VERSION = 8_002_010;
const FIXTURES = join(__dirname, '..', 'fixtures');

const registry = new TypeRegistry();
registry.setKnownTypes({ typesBundle: chainTypes.typesBundle as never });
registry.register(chainTypes.types as never);
registry.register(getSpecTypes(registry, 'Polymesh', 'polymesh_testnet', SPEC_VERSION));
const metadata = new Metadata(
  registry,
  gunzipSync(readFileSync(join(FIXTURES, 'args', 'metadata', `${SPEC_VERSION}.bin.gz`)))
);
registry.setMetadata(metadata);
registry.setChainProperties(registry.createType('ChainProperties', { ss58Format: 42 }));

/** `value`, or a failed test naming what was missing */
const found = <T>(value: T | undefined, what: string): T => {
  if (value === undefined) {
    throw new Error(`${what} not found`);
  }
  return value;
};

/** The type the metadata gives a confidential-assets event's field */
const fieldType = (method: string, field: number): string => {
  const pallet = found(
    metadata.asLatest.pallets.find(({ name }) => name.toString() === 'ConfidentialAssets'),
    'the ConfidentialAssets pallet'
  );
  const variant = found(
    registry.lookup
      .getSiType(pallet.events.unwrap().type)
      .def.asVariant.variants.find(({ name }) => name.toString() === method),
    `the ${method} event`
  );
  const typeDef = registry.lookup.getTypeDef(variant.fields[field].type);
  return typeDef.lookupName ?? typeDef.type;
};

interface BlockRecord {
  phase: Codec & { isApplyExtrinsic: boolean; asApplyExtrinsic: Codec & { toNumber(): number } };
  event: { section: string; method: string; data: Codec[] };
}

const HANDLERS: Partial<Record<string, (event: SubstrateEvent) => Promise<void>>> = {
  AccountStateLeafInserted: handleConfidentialCurveTreeLeafUpdated,
  AccountStateUpdated: handleConfidentialAccountStateUpdated,
  AccountAssetRegistered: handleConfidentialAccountAssetRegistered,
  AssetMinted: handleConfidentialAssetMinted,
  SenderAffirmed: handleConfidentialLegPartyUpdated,
  ReceiverAffirmed: handleConfidentialLegPartyUpdated,
  ReceiverClaimed: handleConfidentialLegPartyUpdated,
  SettlementStatusUpdated: handleConfidentialSettlementStatusUpdated,
};

/** Every confidential-assets record of the block through its handler, in chain order */
const replay = async (
  block: number,
  records: BlockRecord[],
  specVersion = SPEC_VERSION
): Promise<void> => {
  const substrateBlock = {
    block: { header: { number: registry.createType('u32', block) } },
    timestamp: new Date('2026-11-25T00:00:00Z'),
    specVersion,
    events: records,
  };
  for (const [idx, record] of records.entries()) {
    const handler = HANDLERS[record.event.method];
    if (record.event.section !== 'confidentialAssets' || !handler) {
      continue;
    }
    await handler({
      idx,
      block: substrateBlock,
      event: record.event,
      phase: record.phase,
      extrinsic: record.phase.isApplyExtrinsic
        ? { idx: record.phase.asApplyExtrinsic.toNumber() }
        : undefined,
    } as unknown as SubstrateEvent);
  }
};

const recordedBlock = (block: number): BlockRecord[] => {
  const { eventsHex } = found(
    recorded.blocks.find(entry => entry.block === block),
    `block ${block}`
  );
  return registry.createType('Vec<EventRecord>', eventsHex) as unknown as BlockRecord[];
};

const eventId = (block: number, idx: number): string =>
  `${padId(String(block))}/${padId(String(idx))}`;

/** A record as the block hands it to a handler, in extrinsic `extrinsic` */
const record = (extrinsic: number, method: string, data: Codec[]): BlockRecord => ({
  phase: registry.createType('Phase', {
    ApplyExtrinsic: extrinsic,
  }) as unknown as BlockRecord['phase'],
  event: { section: 'confidentialAssets', method, data },
});

const leafInserted = (extrinsic: number, leafIndex: number, commitment: string): BlockRecord =>
  record(extrinsic, 'AccountStateLeafInserted', [
    registry.createType('u64', leafIndex),
    registry.createType('[u8;32]', commitment),
  ]);

const stateUpdated = (
  extrinsic: number,
  leafIndex: number,
  commitment: string,
  action: unknown
): BlockRecord =>
  record(extrinsic, 'AccountStateUpdated', [
    registry.createType('u64', leafIndex),
    registry.createType('[u8;32]', commitment),
    registry.createType(fieldType('AccountStateUpdated', 2), action),
  ]);

const assetRegistered = (extrinsic: number, did: string, account: string, assetId: number) =>
  record(extrinsic, 'AccountAssetRegistered', [
    registry.createType(fieldType('AccountAssetRegistered', 0), did),
    registry.createType(fieldType('AccountAssetRegistered', 1), account),
    registry.createType(fieldType('AccountAssetRegistered', 2), assetId),
  ]);

const bytes32 = (byte: string): string => `0x${byte.repeat(32)}`;

let db: MockDb;

beforeEach(() => {
  db = mockStore();
});

describe('the updates recorded on testnet', () => {
  it('records each asset registration, with no nullifier, and links it to the account asset', async () => {
    await replay(26884795, recordedBlock(26884795));

    const account = '0x008344e69e4dac4fb12c3c9c6dc70de4b566ffc9536d3b30da69b874050dd22a';
    expect(Object.keys(db.ConfidentialAccountStateUpdate).sort()).toEqual(
      ['291', '292', '293', '294'].map(padId)
    );
    expect(db.ConfidentialAccountStateUpdate[padId('291')]).toEqual({
      id: padId('291'),
      kind: 'AccountAssetRegistration',
      leafId: 'Account/291',
      accountId: account,
      assetId: '60',
      counter: 0,
      createdEventId: eventId(26884795, 3),
    });
    expect(db.ConfidentialCurveTreeLeaf['Account/291']).toMatchObject({ leafIndex: BigInt(291) });
    expect(db.ConfidentialAccountAsset[`60/${account}`]).toEqual({
      id: `60/${account}`,
      accountId: account,
      assetId: '60',
      identityId: '0x0710d4a404d5008bca37a7a3c3fe756ba2d8baac39f657c2632d17a6a6bc5b48',
      counter: 0,
      initialUpdateId: padId('291'),
      createdEventId: eventId(26884795, 4),
      updatedEventId: eventId(26884795, 4),
    });
  });

  it('records a mint with its nullifier, account, asset and amount', async () => {
    await replay(26884804, recordedBlock(26884804));

    expect(db.ConfidentialAccountStateUpdate[padId('297')]).toEqual({
      id: padId('297'),
      kind: 'AssetMinting',
      leafId: 'Account/297',
      nullifier: '0x18e28eb31bcde8985721769188bf281bf27e7eac0d30b1a3de436deed94fd4b2',
      nullifierPrefix: 0x18e2,
      accountId: '0x008344e69e4dac4fb12c3c9c6dc70de4b566ffc9536d3b30da69b874050dd22a',
      assetId: '60',
      amount: BigInt(600),
      createdEventId: eventId(26884804, 3),
    });
  });

  it('records affirmations and claims against the leg they settle', async () => {
    await replay(26884820, recordedBlock(26884820));

    const receiver = db.ConfidentialAccountStateUpdate[padId('307')];
    expect(receiver).toEqual({
      id: padId('307'),
      kind: 'ReceiverAffirmation',
      leafId: 'Account/307',
      nullifier: '0x5f82aa50e4d1cbb7edca6d47a35b46f33ca4eb5724cf7adf5d6e698563b4df91',
      nullifierPrefix: 0x5f82,
      legId: '0xa837944290b431428706f135dd4904032bce8b3d6e5b19471f8f516049ab9c8c/0',
      createdEventId: eventId(26884820, 3),
    });
    expect(db.ConfidentialAccountStateUpdate[padId('315')]).toMatchObject({
      kind: 'ReceiverClaim',
      nullifier: '0x85f97bdc07b555e39809dc06919f7b7a67050862d3201b2758bc738a871aa53c',
      legId: '0x90ec84ef132398ea8a625245c1848eef541557ca9e6bcac7a5d908b64344811e/0',
    });
    expect(
      Object.values(db.ConfidentialAccountStateUpdate).map(({ kind }) => kind as string)
    ).toEqual([
      ...Array(4).fill('ReceiverAffirmation'),
      ...Array(4).fill('SenderAffirmation'),
      'ReceiverClaim',
    ]);
    // the leg id is the one the affirmation handler writes for the same leg
    expect(Object.values(db.ConfidentialLegAffirmation).map(({ legId }) => legId)).toContain(
      receiver.legId
    );
  });

  it('records no anomaly for any of them', async () => {
    for (const { block } of recorded.blocks) {
      await replay(block, recordedBlock(block));
    }

    expect(db.IndexerAnomaly).toBeUndefined();
  });
});

describe('the variants testnet has not emitted yet', () => {
  const NULLIFIER = `0xab12${'00'.repeat(30)}`;
  const SETTLEMENT = bytes32('cd');

  it.each([
    'SenderAffirmation',
    'ReceiverAffirmation',
    'SenderUpdateCounter',
    'ReceiverClaim',
    'SenderRevertAffirmation',
    'ReceiverRevertAffirmation',
    'InstantSenderAffirmation',
    'InstantReceiverAffirmation',
  ])('records %s against its leg, with no account, asset or amount', async kind => {
    await replay(100, [
      leafInserted(1, 9, bytes32('01')),
      stateUpdated(1, 9, bytes32('01'), {
        [kind]: { nullifier: NULLIFIER, legRef: { settlement: SETTLEMENT, legId: 3 } },
      }),
    ]);

    expect(db.ConfidentialAccountStateUpdate[padId('9')]).toEqual({
      id: padId('9'),
      kind,
      leafId: 'Account/9',
      nullifier: NULLIFIER,
      nullifierPrefix: 0xab12,
      legId: `${SETTLEMENT}/3`,
      createdEventId: eventId(100, 1),
    });
  });

  it.each(['SenderAffirmation', 'AssetMinting'])(
    'reports %s with no nullifier, and still stores it',
    async kind => {
      // as a later runtime that renamed the field would decode it
      const action = registry.createType(
        JSON.stringify({ _enum: { [kind]: { spentNullifier: '[u8;32]' } } }) as never,
        { [kind]: { spentNullifier: NULLIFIER } }
      );
      await replay(100, [
        record(1, 'AccountStateUpdated', [
          registry.createType('u64', 9),
          registry.createType('[u8;32]', bytes32('01')),
          action,
        ]),
      ]);

      expect(db.ConfidentialAccountStateUpdate[padId('9')]).toMatchObject({ kind });
      expect(db.ConfidentialAccountStateUpdate[padId('9')].nullifier).toBeUndefined();
      expect(Object.values(db.IndexerAnomaly)).toEqual([
        expect.objectContaining({
          kind: 'UnreadableValue',
          eventId: 'AccountStateUpdated',
          detail: `AccountStateUpdated ${kind} of account leaf 9 has no nullifier; stored without one`,
        }),
      ]);
    }
  );

  it('keeps a mint amount past the range of a JSON number', async () => {
    await replay(100, [
      stateUpdated(1, 9, bytes32('01'), {
        AssetMinting: {
          account: bytes32('ee'),
          assetId: 7,
          amount: '18446744073709551615',
          nullifier: NULLIFIER,
        },
      }),
    ]);

    expect(db.ConfidentialAccountStateUpdate[padId('9')].amount).toBe(
      BigInt('18446744073709551615')
    );
  });
});

describe('an action this indexer does not know yet', () => {
  /** An action enum with variants 8.2.1 doesn't have, as a later runtime might add */
  const laterAction = (action: unknown): Codec =>
    registry.createType(
      JSON.stringify({
        _enum: {
          AccountUnfreezing: {
            nullifier: '[u8;32]',
            account: '[u8;32]',
            assetId: 'u32',
            counter: 'u16',
          },
          SomethingBare: 'Null',
        },
      }) as never,
      action
    );

  const laterUpdate = (leafIndex: number, action: unknown): BlockRecord =>
    record(1, 'AccountStateUpdated', [
      registry.createType('u64', leafIndex),
      registry.createType('[u8;32]', bytes32('01')),
      laterAction(action),
    ]);

  it('is stored as Unknown with every field it has that the row stores, and reported', async () => {
    const nullifier = `0x7f01${'00'.repeat(30)}`;
    await replay(300, [
      laterUpdate(20, {
        AccountUnfreezing: { nullifier, account: bytes32('aa'), assetId: 7, counter: 2 },
      }),
    ]);

    expect(db.ConfidentialAccountStateUpdate[padId('20')]).toEqual({
      id: padId('20'),
      kind: 'Unknown',
      leafId: 'Account/20',
      nullifier,
      nullifierPrefix: 0x7f01,
      accountId: bytes32('aa'),
      assetId: '7',
      counter: 2,
      createdEventId: eventId(300, 0),
    });
    expect(Object.values(db.IndexerAnomaly).map(({ kind, detail }) => [kind, detail])).toEqual([
      [
        'UnknownEnumValue',
        'ConfidentialAccountStateUpdateKind has no member "AccountUnfreezing"; recorded as "Unknown"',
      ],
    ]);
  });

  it('is stored as Unknown even when it carries no fields, and its missing nullifier is no anomaly', async () => {
    await replay(300, [laterUpdate(21, 'SomethingBare')]);

    expect(db.ConfidentialAccountStateUpdate[padId('21')]).toEqual({
      id: padId('21'),
      kind: 'Unknown',
      leafId: 'Account/21',
      createdEventId: eventId(300, 0),
    });
    // only the unknown variant itself is reported
    expect(Object.values(db.IndexerAnomaly).map(({ kind }) => kind)).toEqual(['UnknownEnumValue']);
  });
});

describe('the nullifier prefix', () => {
  it('is the first two bytes, big-endian', () => {
    expect(nullifierPrefixOf(`0x0001${'ff'.repeat(30)}`)).toBe(1);
    expect(nullifierPrefixOf(`0x0100${'00'.repeat(30)}`)).toBe(256);
    expect(nullifierPrefixOf(`0xffff${'00'.repeat(30)}`)).toBe(65535);
  });
});

describe("an account asset's initial update", () => {
  const DID = bytes32('0a');
  const ACCOUNT = bytes32('aa');
  const OTHER = bytes32('bb');

  const registration = (account: string, assetId: number, counter: number) => ({
    AccountAssetRegistration: { account, assetId, counter },
  });

  it('is the registration update emitted just before it, in a batch of several', async () => {
    await replay(200, [
      leafInserted(2, 10, bytes32('01')),
      stateUpdated(2, 10, bytes32('01'), registration(ACCOUNT, 1, 3)),
      assetRegistered(2, DID, ACCOUNT, 1),
      leafInserted(2, 11, bytes32('02')),
      stateUpdated(2, 11, bytes32('02'), registration(ACCOUNT, 2, 0)),
      assetRegistered(2, DID, ACCOUNT, 2),
      leafInserted(2, 12, bytes32('03')),
      stateUpdated(2, 12, bytes32('03'), registration(OTHER, 1, 5)),
      assetRegistered(2, DID, OTHER, 1),
    ]);

    expect(db.ConfidentialAccountAsset[`1/${ACCOUNT}`]).toMatchObject({
      identityId: DID,
      counter: 3,
      initialUpdateId: padId('10'),
    });
    expect(db.ConfidentialAccountAsset[`2/${ACCOUNT}`]).toMatchObject({
      counter: 0,
      initialUpdateId: padId('11'),
    });
    expect(db.ConfidentialAccountAsset[`1/${OTHER}`]).toMatchObject({
      counter: 5,
      initialUpdateId: padId('12'),
    });
    expect(db.IndexerAnomaly).toBeUndefined();
  });

  it('is none before 8.2.1, which reports no update, and that is no anomaly', async () => {
    await replay(
      200,
      [leafInserted(1, 10, bytes32('01')), assetRegistered(1, DID, ACCOUNT, 1)],
      8_002_000
    );

    const row = db.ConfidentialAccountAsset[`1/${ACCOUNT}`];
    expect(row).toMatchObject({ identityId: DID });
    expect(row.counter).toBeUndefined();
    expect(row.initialUpdateId).toBeUndefined();
    expect(db.IndexerAnomaly).toBeUndefined();
  });

  it("is never another extrinsic's update, and its absence from 8.2.1 is reported", async () => {
    await replay(200, [
      stateUpdated(1, 10, bytes32('01'), registration(ACCOUNT, 1, 3)),
      assetRegistered(2, DID, ACCOUNT, 1),
    ]);

    expect(db.ConfidentialAccountAsset[`1/${ACCOUNT}`].initialUpdateId).toBeUndefined();
    expect(Object.values(db.IndexerAnomaly)).toEqual([
      expect.objectContaining({
        kind: 'UnreadableValue',
        eventId: 'AccountAssetRegistered',
        detail: `AccountAssetRegistered of asset 1 to account ${ACCOUNT} found no AccountStateUpdated registration earlier in its extrinsic; initialUpdate and counter left unset`,
      }),
    ]);
  });
});
