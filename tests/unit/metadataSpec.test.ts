/**
 * `GlobalMetadataKey.spec`: the spec's canonical encoding as JSON text, so its text reads as text.
 */
import { metadataSpecText } from '../../src/mappings/entities/assets/mapAssetMetadata';
import { fakeChain } from './seed/fakeChain';

// a fake chain installs its own `store` and `api`; only its registry is wanted here
const globals = globalThis as { store?: unknown; api?: unknown };
const { store: mockedStore, api: mockedApi } = globals;
const { registry } = fakeChain(8_002_010);
Object.assign(globals, { store: mockedStore, api: mockedApi });

describe('a global metadata spec', () => {
  it('is its canonical encoding: text as text, camelCase keys, none as null', () => {
    const spec = registry.createType('PolymeshPrimitivesAssetMetadataAssetMetadataSpec', {
      url: 'https://acme.example/rating',
      description: 'A rating',
      typeDef: null,
    });

    expect(JSON.parse(metadataSpecText(spec))).toEqual({
      url: 'https://acme.example/rating',
      description: 'A rating',
      typeDef: null,
    });
  });
});
