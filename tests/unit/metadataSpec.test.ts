/**
 * `MetadataKey`: one row per metadata key the chain has registered, global or local to an asset,
 * with the whole of its spec.
 */
import { Codec } from '@polkadot/types/types';
import {
  handleGlobalMetadataSpecUpdated,
  handleLocalMetadataKeyDeleted,
  handleRegisterAssetMetadataGlobalType,
  handleRegisterAssetMetadataLocalType,
} from '../../src/mappings/entities/assets/mapAssetMetadata';
import { getAssetId } from '../../src/utils';
import { codec, MockDb, mockStore, tupleEvent } from './helpers';
import { fakeChain } from './seed/fakeChain';

// a fake chain installs its own `store` and `api`; only its registry is wanted here
const globals = globalThis as { store?: unknown; api?: unknown };
const { store: mockedStore, api: mockedApi } = globals;
const { registry } = fakeChain(8_002_010);
Object.assign(globals, { store: mockedStore, api: mockedApi });

const ASSET = '0x1234567890abcdef1234567890abcdef';

const spec = (fields: { url?: string; description?: string; typeDef?: string } = {}): Codec =>
  registry.createType('PolymeshPrimitivesAssetMetadataAssetMetadataSpec', {
    url: null,
    description: null,
    typeDef: null,
    ...fields,
  });

const event = (method: string, data: unknown[], specVersion?: number) =>
  tupleEvent({ section: 'asset', method, data, blockNumber: '700', specVersion });

const registerLocal = (keyId: number, name: string, keySpec = spec(), asset = ASSET) =>
  handleRegisterAssetMetadataLocalType(
    event('RegisterAssetMetadataLocalType', [
      codec('0xdid'),
      codec(asset),
      codec(name),
      codec(keyId),
      keySpec,
    ])
  );

const registerGlobal = (keyId: number, name: string, keySpec = spec()) =>
  handleRegisterAssetMetadataGlobalType(
    event('RegisterAssetMetadataGlobalType', [codec(name), codec(keyId), keySpec])
  );

const updateGlobalSpec = (name: string, keySpec: unknown) =>
  handleGlobalMetadataSpecUpdated(event('GlobalMetadataSpecUpdated', [codec(name), keySpec]));

describe('a metadata key', () => {
  let db: MockDb;

  beforeEach(() => {
    db = mockStore({ Asset: { [ASSET]: { id: ASSET, type: 'EquityCommon' } } });
  });

  it('is stored with its spec when an asset registers it', async () => {
    await registerLocal(
      1,
      'Prospectus',
      spec({ url: 'https://acme.example', description: 'A prospectus', typeDef: 'Text' })
    );

    expect(db['MetadataKey'][`${ASSET}/Local/1`]).toMatchObject({
      scope: 'Local',
      keyId: BigInt(1),
      assetId: ASSET,
      name: 'Prospectus',
      url: 'https://acme.example',
      description: 'A prospectus',
      typeDef: 'Text',
    });
  });

  it('belongs to no asset when it is global', async () => {
    await registerGlobal(4, 'imageUri', spec({ description: 'An image' }));

    expect(db['MetadataKey']['Global/4']).toMatchObject({
      scope: 'Global',
      keyId: BigInt(4),
      name: 'imageUri',
      description: 'An image',
    });
    expect(db['MetadataKey']['Global/4'].assetId).toBeUndefined();
  });

  it('keeps a type definition that is not text as the hex of all its bytes', async () => {
    await registerGlobal(4, 'imageUri', spec({ typeDef: '0x04000000' }));

    expect(db['MetadataKey']['Global/4'].typeDef).toBe('0x04000000');
  });

  it('leaves a field its spec lacks unset, and an empty one ""', async () => {
    await registerGlobal(4, 'imageUri', spec({ url: '' }));

    expect(db['MetadataKey']['Global/4'].url).toBe('');
    expect(db['MetadataKey']['Global/4'].description).toBeUndefined();
  });

  it("takes a global key's new spec, leaving a local key of the same name alone", async () => {
    await registerLocal(1, 'imageUri', spec({ description: 'Ours' }));
    await registerGlobal(4, 'imageUri', spec({ description: 'Old' }));

    await updateGlobalSpec('imageUri', spec({ description: 'New' }));

    expect(db['MetadataKey']['Global/4'].description).toBe('New');
    expect(db['MetadataKey'][`${ASSET}/Local/1`].description).toBe('Ours');
  });

  it('loses a field its new spec leaves out', async () => {
    await registerGlobal(4, 'imageUri', spec({ url: 'https://old.example', description: 'Old' }));

    await updateGlobalSpec('imageUri', spec({ description: 'New' }));

    expect(db['MetadataKey']['Global/4'].url).toBeUndefined();
  });

  it('is a new key when a deleted one is registered again by name', async () => {
    await registerLocal(1, 'Coupon');
    await handleLocalMetadataKeyDeleted(
      event('LocalMetadataKeyDeleted', [codec('0xdid'), codec(ASSET), codec(1)])
    );
    await registerLocal(2, 'Coupon');

    expect(Object.keys(db['MetadataKey'])).toEqual([`${ASSET}/Local/2`]);
  });

  it("is keyed by its asset's id where the event names a ticker", async () => {
    const ticker = '0x4e4654544553543100000000';
    const assetId = await getAssetId(ticker, { specVersion: 6_002_010 } as never);
    db['Asset'][assetId] = { id: assetId };

    await handleRegisterAssetMetadataLocalType(
      event(
        'RegisterAssetMetadataLocalType',
        [codec('0xdid'), codec(ticker), codec('Coupon'), codec(1), spec()],
        6_002_010
      )
    );

    expect(db['MetadataKey'][`${assetId}/Local/1`]).toMatchObject({ assetId, name: 'Coupon' });
  });

  it('is stored without its spec, with an anomaly, when the spec has another shape', async () => {
    await registerGlobal(4, 'imageUri', registry.createType('Bytes', '0x01') as never);

    expect(db['MetadataKey']['Global/4']).toMatchObject({ name: 'imageUri' });
    expect(db['MetadataKey']['Global/4'].url).toBeUndefined();
    expect(Object.values(db['IndexerAnomaly'])).toHaveLength(1);
  });
});
