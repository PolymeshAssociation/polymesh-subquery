import { createHash } from 'crypto';
import { TypeRegistry } from '@polkadot/types';
import { detailFrom } from '../../src/mappings/entities/assets/mapAssetMetadata';
import { parseSchedule } from '../../src/mappings/entities/assets/mapCheckpoint';
import { ballotRow } from '../../src/mappings/entities/assets/mapCorporateBallot';
import { dateOfMoment, END_OF_TIME, getDateValue } from '../../src/utils/common';
import { getDocValue } from '../../src/utils/assets';

const registry = new TypeRegistry();
const LAST = '18446744073709551615';
const LAST_HEX = '0xffffffffffffffff';
const CAP = Number(END_OF_TIME);

const make = (type: string, value: unknown) => registry.createType(type as never, value) as never;

/** The sender of a transaction picks these moments, from the whole `u64` */
describe('a moment later than a Date holds', () => {
  it.each([LAST, LAST_HEX, '8640000000000001', '253402194600001'])(
    'is given as the end of time for %s',
    moment => {
      expect(dateOfMoment(moment).getTime()).toBe(CAP);
    }
  );

  it.each([0, 1_700_000_000_123, CAP])('leaves %s as it is', moment => {
    expect(dateOfMoment(moment).getTime()).toBe(moment);
  });

  it('is capped when read from a codec, and none stays none', () => {
    expect(getDateValue(make('Option<u64>', LAST))?.getTime()).toBe(CAP);
    expect(getDateValue(make('Option<u64>', null))).toBeUndefined();
  });

  it('is capped in a metadata detail', () => {
    const detail = detailFrom({ expire: LAST_HEX, lockStatus: { lockedUntil: LAST_HEX } });
    expect(detail.expiry?.getTime()).toBe(CAP);
    expect(detail.lockedUntil?.getTime()).toBe(CAP);
  });

  it('is capped in a checkpoint schedule, whose JSON gives it as hex', () => {
    const schedule = make('{"pending":"BTreeSet<u64>"}', { pending: [1_700_000_000_000, LAST] });
    const { scheduledCheckpoints } = parseSchedule(
      { scheduleId: make('u64', 1), schedule } as never,
      8_000_000
    );
    expect(scheduledCheckpoints?.map(date => date.getTime())).toEqual([1_700_000_000_000, CAP]);
  });

  it('is capped in a ballot, whose JSON gives it as hex', () => {
    const row = ballotRow(
      'asset',
      'asset/0',
      {
        range: make('{"start":"u64","end":"u64"}', { start: 1_700_000_000_000, end: LAST }),
        meta: make('{"title":"Bytes","motions":"Vec<Text>"}', { title: 't', motions: [] }),
        rcv: make('bool', false),
      },
      undefined,
      'event'
    );
    expect(row.startDate.getTime()).toBe(1_700_000_000_000);
    expect(row.endDate.getTime()).toBe(CAP);
  });

  it('is capped as the filing date of a document', () => {
    const doc = make(
      '{"uri":"Text","contentHash":{"_enum":{"H256":"H256"}},"name":"Text","docType":"Option<Text>","filingDate":"Option<u64>"}',
      {
        uri: 'u',
        contentHash: { H256: `0x${createHash('sha256').digest('hex')}` },
        name: 'n',
        docType: null,
        filingDate: LAST,
      }
    );
    expect(getDocValue(doc).filedAt?.getTime()).toBe(CAP);
  });
});
