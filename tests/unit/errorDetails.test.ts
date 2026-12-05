import { Codec, Registry } from '@polkadot/types/types';
import { getErrorDetails } from '../../src/utils/common';
import { fakeChain } from './seed/fakeChain';

// a fake chain installs its own `store` and `api`; only its registry is wanted here
const globals = globalThis as { store?: unknown; api?: unknown };
const { store: mockedStore, api: mockedApi } = globals;
const v8 = fakeChain(8_002_010);
Object.assign(globals, { store: mockedStore, api: mockedApi });

/** a registry whose error table names settlement error `0x22` `name` */
const registryNaming = (name: string) =>
  ({
    findMetaError: ({
      index,
      error,
    }: {
      index: { toNumber(): number };
      error: { toNumber(): number };
    }) =>
      index.toNumber() === 37 && error.toNumber() === 0x22
        ? { section: 'settlement', name, docs: [`${name} docs`] }
        : { section: 'unknown', name: 'Unknown', docs: [] },
  } as unknown as Registry);

const dispatchError = (registry: Registry) =>
  ({
    registry,
    toString: () => JSON.stringify({ module: { index: 37, error: '0x22000000' } }),
  } as unknown as Codec);

describe('getErrorDetails', () => {
  /**
   * testnet 10,036,148, the first block on 6.0: the node can label it 5.4, and its `api` then
   * decodes with 5.4's metadata, while the event was decoded with 6.0's
   */
  it('names a module error from the error table of the runtime that decoded it', () => {
    (globalThis as any).api.registry = registryNaming('DeprecatedCallOnV2Instruction');

    expect(
      getErrorDetails(dispatchError(registryNaming('FailedToReleaseLockOrTransferAssets')))
    ).toEqual({
      errorType: 'settlement.FailedToReleaseLockOrTransferAssets',
      details: 'FailedToReleaseLockOrTransferAssets docs',
    });
  });

  // testnet's EVM reverts are mostly `NoProviders`, a variant that carries nothing
  it('names a variant that carries nothing from its bare name', () => {
    const noProviders = v8.registry.createType('DispatchError', { NoProviders: null });

    expect(getErrorDetails(noProviders)).toEqual({ errorType: 'NoProviders' });
  });

  it('names a variant that carries nothing from its JSON', () => {
    const json = v8.registry.createType('DispatchError', { NoProviders: null }).toJSON();

    expect(getErrorDetails({ toString: () => JSON.stringify(json) } as Codec, v8.registry)).toEqual(
      { errorType: 'NoProviders' }
    );
  });

  it('keeps the detail of a variant that carries one', () => {
    const overflow = v8.registry.createType('DispatchError', { Arithmetic: 'Overflow' });

    expect(getErrorDetails(overflow)).toEqual({ errorType: 'Arithmetic', details: 'Overflow' });
  });
});
