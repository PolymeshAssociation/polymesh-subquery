/**
 * A text a user entered is stored as the chain holds it, whichever runtime's decoding gave it:
 * before metadata v14 the type bundle decoded names and details as `Text`, which the index trimmed,
 * and from v14 the metadata gives `Bytes`, which it did not (testnet venue 36 is "New STO !!! ").
 */
import { TypeRegistry } from '@polkadot/types';
import { Codec } from '@polkadot/types/types';
import { VM } from 'vm2';
import { bytesText, requiredBytesText, requiredText, storedText } from '../../src/utils/text';
import { UnexpectedShapeError } from '../../src/utils/codec';
import { inSandbox } from './sandbox';

const registry = new TypeRegistry();
const as = (type: string, value?: unknown): Codec => registry.createType(type, value);

describe('storedText', () => {
  it.each(['Bytes', 'Text'])('reads a %s exactly as stored, spaces included', type => {
    expect(storedText(as(type, 'New STO !!! '))).toBe('New STO !!! ');
    expect(storedText(as(type, ' ARVOGOLD '))).toBe(' ARVOGOLD ');
  });

  it('gives an empty value as "", and no value as undefined', () => {
    expect(storedText(as('Bytes', ''))).toBe('');
    expect(storedText(as('Text', ''))).toBe('');
    expect(storedText(as('Option<Bytes>'))).toBeUndefined();
    expect(storedText(undefined)).toBeUndefined();
    expect(storedText(null)).toBeUndefined();
  });

  it("reads an Option's value", () => {
    expect(storedText(as('Option<Bytes>', 'Series A '))).toBe('Series A ');
    expect(storedText(as('Option<Bytes>', ''))).toBe('');
  });

  it('drops the NUL padding of a fixed-width value, and gives other bytes that are no text as hex', () => {
    expect(storedText(as('Bytes', 'ACME\0\0\0'))).toBe('ACME');
    expect(storedText(as('Bytes', '0x410042'))).toBe('0x410042');
    expect(storedText(as('Bytes', '0xc328'))).toBe('0xc328');
  });
});

describe('requiredText', () => {
  it('gives the text, "" included, and names a value that is absent', () => {
    expect(requiredText(as('Bytes', ''), 'the name')).toBe('');
    expect(() => requiredText(as('Option<Bytes>'), 'the name')).toThrow(/the name was expected/);
  });
});

describe('bytesText', () => {
  it.each([
    ['text', as('Bytes', 'Rarity'), 'Rarity'],
    ['a trailing NUL', as('Bytes', '0x05000000'), '0x05000000'],
    ['only NULs', as('Bytes', '0x00000000'), '0x00000000'],
    ['bytes that are not UTF-8', as('Bytes', '0xff61'), '0xff61'],
    ['nothing', as('Bytes', ''), ''],
    ["an Option's text", as('Option<Bytes>', 'Text'), 'Text'],
    ['an empty Option', as('Option<Bytes>'), undefined],
    ['no value', undefined, undefined],
  ])('keeps every byte of %s', (_, value, expected) => {
    expect(bytesText(value)).toBe(expected);
  });

  it('names a required value that is absent', () => {
    expect(requiredBytesText(as('Bytes', ''), 'a key name')).toBe('');
    expect(() => requiredBytesText(undefined, 'a key name')).toThrow(UnexpectedShapeError);
  });
});

describe('storedText inside the mappings sandbox', () => {
  const sandboxed = inSandbox(
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    () => require('../../src/utils/text') as typeof import('../../src/utils/text')
  );

  it('decodes without the host TextDecoder', () => {
    expect(sandboxed().storedText(as('Bytes', 'Café — 株式 '))).toBe('Café — 株式 ');
  });

  it('reads a codec from the other side of the bridge, without instanceof', () => {
    const bridged = new VM().run(`({ toHex: () => '0x2050422020' })`) as Codec;
    expect(sandboxed().storedText(bridged)).toBe(' PB  ');
  });

  it('reads variable-length bytes there too', () => {
    expect(sandboxed().bytesText(as('Bytes', 'Café — 株式'))).toBe('Café — 株式');
    expect(sandboxed().bytesText(as('Bytes', '0x0500'))).toBe('0x0500');
  });
});
