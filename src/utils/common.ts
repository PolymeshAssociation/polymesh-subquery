import { decodeAddress } from '@polkadot/keyring';
import { Codec, Registry } from '@polkadot/types/types';
import { BN, hexHasPrefix, hexStripPrefix, isHex, u8aToHex } from '@polkadot/util';
import { SubstrateBlock, SubstrateExtrinsic } from '@subql/types';
import { Entity, FieldsExpression } from '@subql/types-core';
import { normaliseSpecVersion } from '../decode/specVersion';
import { utf8Text } from './bytes';
import { ErrorJson } from '../types';
import * as generatedModels from '../types/models';
export const emptyDid = '0x00'.padEnd(66, '0');

const blockIdLength = 10;

/**
 * Left pad ID with 0 so that lexical order is equal to numeric order
 */
export const padId = (id: string): string => {
  return id.padStart(blockIdLength, '0');
};

/**
 * Zero-pad a bare chain-assigned numeric id (an instruction / venue / PIP / authorization
 * sequence stored as a `String` id) so a lexicographic `orderBy: ID_DESC` is also a numeric
 * one — otherwise `"9999"` ranks above `"14712"`. Applied at construction and at every lookup, so
 * stored ids and the FK references to them stay consistent.
 *
 * `undefined` passes through (a nullable FK such as `Instruction.venueId` stays absent), mirroring
 * `getTextValue`, which this is almost always composed with.
 */
export function padNumericId(id: string): string;
export function padNumericId(id: string | undefined): string | undefined;
export function padNumericId(id: string | undefined): string | undefined {
  return id === undefined ? undefined : padId(id);
}

/* eslint-disable @typescript-eslint/explicit-module-boundary-types */
export const JSONStringifyExceptStringAndNull = (arg: any) => {
  if (arg !== undefined && arg !== null && typeof arg !== 'string') {
    return JSON.stringify(arg).replace(/(?:^")|(?:"$)/g, '');
  } else {
    return arg;
  }
};

/**
 * Function to get value for a specific key
 * It searches for snake_case and camelCase value for the given key
 */
export const extractValue = <T>(obj: unknown, key: string): T => {
  if (obj) {
    if (Object.keys(obj).includes(key)) {
      return obj[key] as T;
    }
    const camelCaseKey = snakeToCamelCase(key);
    if (Object.keys(obj).includes(camelCaseKey)) {
      return obj[camelCaseKey] as T;
    }
  }
  return undefined;
};

export const extractString = (obj: unknown, key: string): string => extractValue<string>(obj, key);

export const extractNumber = (obj: unknown, key: string): number => extractValue<number>(obj, key);

/** From JSON, where a chain integer is a number, or hex text once it outgrows one */
export const extractBigInt = (obj: unknown, key: string): bigint | undefined => {
  const value = extractValue<bigint | number | string | null | undefined>(obj, key);
  return value === undefined || value === null ? undefined : BigInt(value);
};

/**
 * @returns a javascript object built using an `iterable` of keys and values.
 * Values are mapped by the map parameter
 */
export const fromEntries = <K extends string | number, V, V2>(
  iterable: Iterable<[K, V]>,
  map: (v: V, i: number, k: K) => V2
): Partial<Record<K, V2>> => {
  const res: Partial<Record<K, V2>> = {};

  let i = 0;
  for (const [k, v] of iterable) {
    res[k] = map(v, i, k);
    i++;
  }
  return res;
};

export const camelToSnakeCase = (str: string): string =>
  str[0].toLowerCase() + str.slice(1).replace(/[A-Z]/g, letter => `_${letter.toLowerCase()}`);

export const snakeToCamelCase = (value: string): string =>
  value
    .toLowerCase()
    .replace(/([-_][a-z])/g, group => group.toUpperCase().replace('-', '').replace('_', ''));

export const capitalizeFirstLetter = (str: string): string => str[0].toUpperCase() + str.slice(1);

export const removeNullChars = (s?: string): string => s?.replace(/\0/g, '') || '';

/**
 * @returns the index of the first top level comma in `text` which is a string with nested () and <>.
 * This is meant for rust types, for example "Map<Map<(u8,u32),String>,bool>"" would return 24.
 * @param text
 */
export const findTopLevelCommas = (text: string, exitOnFirst = false): number[] => {
  let nestedLevel = 0;
  const commas = [];
  let i = 0;

  for (const char of text) {
    switch (char) {
      case '(':
      case '{':
      case '<': {
        nestedLevel++;
        break;
      }
      case ')':
      case '}':
      case '>': {
        nestedLevel--;
        break;
      }
      case ',': {
        if (nestedLevel === 1) {
          if (exitOnFirst) {
            return [i];
          } else {
            commas.push(i);
          }
        }
      }
    }
    i++;
  }
  if (commas.length === 0) {
    throw new Error(`No top level comma found in ${text}, it probably isn't a map`);
  }
  return commas;
};

export const getOrDefault = <K, V>(map: Map<K, V>, key: K, getDefault: () => V): V => {
  const v = map.get(key);
  if (v !== undefined) {
    return v;
  } else {
    const def = getDefault();
    map.set(key, def);
    return def;
  }
};

/** Decoded through a `Buffer`, as `text.ts` does, rather than the host's bytes and `TextDecoder` */
export const serializeTicker = (item: Codec): string =>
  removeNullChars(Buffer.from(hexStripPrefix(item.toHex()), 'hex').toString('utf8'));

export const getFirstKeyFromJson = (item: Codec): string => {
  return Object.keys(item.toJSON())[0];
};

export const getFirstValueFromJson = (item: Codec): string => {
  return item.toJSON()[getFirstKeyFromJson(item)];
};

export const getTextValue = (item: Codec): string => {
  return item?.toString().trim().length > 0 ? item.toString().trim() : undefined;
};

export const getNumberValue = (item: Codec): number => {
  return Number(getTextValue(item));
};

/**
 * The date of a chain moment, in Unix milliseconds. The sender of a transaction picks most of them
 * from a whole `u64`, which reaches past what a `Date` holds, so any later than `END_OF_TIME` is
 * given as that. `moment` can be the hex text that a `u64` too large for a JSON number has as JSON.
 */
export const dateOfMoment = (moment: string | number): Date =>
  new Date(Math.min(Number(moment), Number(END_OF_TIME)));

export const getDateValue = (item: Codec): Date | undefined => {
  return item?.toString().trim().length > 0 ? dateOfMoment(item.toString()) : undefined;
};

export const getBigIntValue = (item: Codec): bigint => {
  return BigInt(getTextValue(item) || 0);
};

export const getBooleanValue = (item: Codec): boolean => {
  return JSON.parse(getTextValue(item) || 'false');
};

/**
 * Text from hex bytes: as UTF-8, which is how an event codec renders the same bytes, or a character
 * per byte for bytes that are no UTF-8.
 */
export const hexToString = (input: string): string => {
  const text =
    utf8Text(input) ??
    Array.from(Buffer.from(hexStripPrefix(input), 'hex'), byte => String.fromCodePoint(byte)).join(
      ''
    );
  return removeNullChars(text);
};

/**
 * If given string that begins with "0x", this method will create a string from its binary representation.
 * Otherwise it returns the string as it is.
 *
 * @example
 *   1. "0x424152" => "BAR"
 *   2. "FOO" => "FOO"
 */
export const coerceHexToString = (input: string): string => {
  if (hexHasPrefix(input)) {
    return hexToString(input);
  }
  return input;
};

export const getSigner = (extrinsic: SubstrateExtrinsic): string => {
  return hexStripPrefix(
    u8aToHex(
      decodeAddress(
        extrinsic.extrinsic.signer.toString(),
        false,
        extrinsic.extrinsic.registry.chainSS58
      )
    )
  );
};

export const END_OF_TIME = BigInt('253402194600000');

/**
 * `null`, for a field the generated models type as `string | undefined`: an open interval or
 * nomination is written and looked up with an explicit `null` in its closing field, because the
 * store's cache matches a filter with `isEqual`, which does not take an unset field for `null`.
 * The cast stays: the generated field types cannot admit `null`, and the store accepts it.
 */
export const EXPLICIT_NULL = null as unknown as undefined;

export function addIfNotIncludes<T>(arr: T[], item: T): void {
  if (!arr.includes(item)) {
    arr.push(item);
  }
}

/** An NFT's row id, which its `Nft` and `NftApproval` rows share */
export const nftRowId = (assetId: string, nftId: number | string): string =>
  `${assetId}/${padId(String(nftId))}`;

/** The id of the freeze of a token for the holder of `holdingId`, who need not have it */
export const nftFreezeId = (holdingId: string, nftId: number | string): string =>
  `${holdingId}/${padId(String(nftId))}`;

export function removeIfIncludes<T>(arr: T[], item: T): void {
  if (arr.includes(item)) {
    const index = arr.indexOf(item);
    arr.splice(index, 1);
  }
}

/** The account that signed `extrinsic`; undefined for an event with none (a scheduled one). */
export const getSignerAddress = (extrinsic: SubstrateExtrinsic | undefined): string | undefined =>
  extrinsic?.extrinsic.signer.toString();

export const logError = (message: string): void => {
  logger.error(message);
};

export const bytesToString = (item: Codec): string => {
  const value = getTextValue(item);
  if (isHex(value)) {
    return hexToString(value);
  }
  if (value) {
    return removeNullChars(value);
  }
  return undefined;
};

export const getStringArrayValue = (item: Codec): string[] => {
  const set = JSON.parse(item.toString());

  return set;
};

/**
 * A dispatch error's type and docs, named from the error table of the runtime that decoded it.
 *
 * Not `api.registry`: on a block the node labels with the neighbouring runtime's spec, that holds
 * the other runtime's metadata, while the event itself was decoded at its own block's runtime.
 */
export const getErrorDetails = (item: Codec, registry: Registry = item.registry): ErrorJson => {
  const text = item.toString();
  // a variant that carries nothing, such as `NoProviders`, prints as its bare name, not JSON
  if (!text.startsWith('{')) {
    return { errorType: capitalizeFirstLetter(text) };
  }
  const dispatchError = JSON.parse(text);

  if ('module' in dispatchError) {
    const { index, error } = dispatchError.module;

    const metaError = {
      index: new BN(index, 10),
      error: new BN(hexStripPrefix(error), 'hex', 'le'),
    };

    const { docs, name, section } = registry.findMetaError(metaError);
    return { errorType: `${section}.${name}`, details: docs.join('\n') };
  }

  const errorType = Object.keys(dispatchError)[0];

  let details: string | undefined;
  if (typeof dispatchError[errorType] === 'string') {
    details = dispatchError[errorType];
  } else if (dispatchError[errorType] !== null) {
    details = Object.keys(dispatchError[errorType])[0];
  }

  return {
    errorType: capitalizeFirstLetter(errorType),
    details,
  };
};

/**
 * A block's spec version on the public chain's scale.
 *
 * Every version comparison in the indexer goes through this, so the `polymesh_private_dev`
 * offsets live in one place rather than being repeated per predicate. See
 * `normaliseSpecVersion`.
 */
export const specVersionOf = (block: SubstrateBlock): number =>
  normaliseSpecVersion(block.specVersion);

export const is7xSpecVersion = (specVersion: number): boolean =>
  normaliseSpecVersion(specVersion) >= 7_000_000;

export const is7xChain = (block: SubstrateBlock): boolean => is7xSpecVersion(block.specVersion);

/**
 * From the spec version 7.3, sto events were modified to include asset ID details
 */
export const is7Dot3Chain = (block: SubstrateBlock): boolean => specVersionOf(block) >= 7_003_000;

/**
 * From 8.1.3 an NFT controller transfer has an event of its own, emitted after the holdings update
 */
export const hasNftControllerTransferEvent = (block: SubstrateBlock): boolean =>
  specVersionOf(block) >= 8_001_030;

/**
 * Whether a spec version is 8.x or later.
 *
 * Split out from `is8xChain` because upgrade detection compares the version the chain came
 * *from*, for which there is no block to hand.
 */
export const is8xSpecVersion = (specVersion: number): boolean =>
  normaliseSpecVersion(specVersion) >= 8_000_000;

export const is8xChain = (block: SubstrateBlock): boolean => is8xSpecVersion(block.specVersion);

/**
 * `store.getByFields` rejects a limit above the node's query limit, so pages are kept small
 */
const PAGE_SIZE = 100;

/**
 * Rebuilds a raw store record into its generated model instance.
 *
 * `store.getByFields` hands back plain objects — the generated `Model.getByFields` is what
 * normally maps them through `Model.create`, and reading the store directly skips that. A plain
 * row carries every field but none of the methods, so `row.save()` on it would throw.
 *
 * An entity with no generated model is returned untouched rather than dropped.
 */
const hydrate = <T extends Entity>(entityName: string, rows: T[]): T[] => {
  const model = (generatedModels as Record<string, { create?: (record: unknown) => Entity }>)[
    entityName
  ];

  return model?.create ? rows.map(row => model.create(row) as T) : rows;
};

/**
 * Every row matching `filter`, read in pages, as saveable entity instances.
 *
 * `store.getByFields` returns one page, so reading a whole set is a loop; the filter is an
 * expression list, so narrowing belongs in the query.
 *
 * Ordered by `id`. Every entity's id is unique, so offset paging over it is a total order; the
 * filter columns are not, and paging over one of those repeats a row and skips another.
 *
 * Note the store searches its write cache before the database, so a page can include rows
 * written earlier in this block.
 */
export const getAllByFields = async <T extends Entity>(
  entityName: string,
  filter: FieldsExpression<T>[]
): Promise<T[]> => {
  const results: T[] = [];
  let offset = 0;

  // eslint-disable-next-line no-constant-condition
  while (true) {
    const page = await store.getByFields<T>(entityName, filter, {
      limit: PAGE_SIZE,
      offset,
      orderBy: 'id',
      orderDirection: 'ASC',
    });

    results.push(...hydrate(entityName, page));

    if (page.length < PAGE_SIZE) {
      return results;
    }

    offset += page.length;
  }
};

/**
 * When a block was produced.
 *
 * SubQuery types a block's timestamp as optional because some chains have no timestamp pallet.
 * Every Polymesh block sets one in its first inherent, so a block without it is not one this index
 * can make sense of — it fails loudly here rather than a date column being filled with a guess.
 */
export const blockTime = (block: SubstrateBlock): Date => {
  if (!block.timestamp) {
    throw new Error(`Block ${block.block.header.number.toString()} carries no timestamp`);
  }

  return block.timestamp;
};
