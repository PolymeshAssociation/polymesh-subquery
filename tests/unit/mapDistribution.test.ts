/**
 * `Distribution.remaining`, as `capitalDistribution.distributions` holds it: lowered by each
 * benefit claimed, before its tax, and nothing once the rest is reclaimed.
 */
import {
  handleBenefitClaimed,
  handleReclaimed,
  receivedBenefit,
  withheldTax,
} from '../../src/mappings/entities/assets/mapCorporateActions';
import { codec, MockDb, mockStore, tupleEvent } from './helpers';

const ASSET = '0x1234567890abcdef1234567890abcdef';
const CA_ID = codec({ assetId: ASSET, localId: 3 });
const ID = `${ASSET}/3`;
const CURRENCY = '0xabcdef1234567890abcdef1234567890';

describe("a distribution's remaining amount", () => {
  let db: MockDb;

  beforeEach(() => {
    db = mockStore({
      Distribution: {
        [ID]: {
          id: ID,
          currencyId: CURRENCY,
          amount: BigInt(1000),
          remaining: BigInt(1000),
          taxes: BigInt(0),
        },
      },
      Asset: { [CURRENCY]: { id: CURRENCY, isDivisible: true } },
    });
  });

  it('is lowered by a claimed benefit, before its tax', async () => {
    await handleBenefitClaimed(
      tupleEvent({
        section: 'capitalDistribution',
        method: 'BenefitClaimed',
        data: [codec(TEST_DID), codec(TEST_DID), CA_ID, codec({}), codec(300), codec(100000)],
      })
    );

    expect(db.Distribution[ID]).toMatchObject({ remaining: BigInt(700), taxes: BigInt(30) });
  });

  it('accrues the tax the runtime withholds, rounded to the nearest unit', async () => {
    await handleBenefitClaimed(
      tupleEvent({
        section: 'capitalDistribution',
        method: 'BenefitClaimed',
        data: [codec(TEST_DID), codec(TEST_DID), CA_ID, codec({}), codec(3), codec(900000)],
      })
    );

    expect(db.Distribution[ID]).toMatchObject({ remaining: BigInt(997), taxes: BigInt(3) });
    expect(Object.values(db.DistributionPayment)[0]).toMatchObject({
      tax: BigInt(900000),
      amountAfterTax: BigInt(0),
    });
  });

  it('is nothing once the rest is reclaimed', async () => {
    await handleReclaimed(
      tupleEvent({
        section: 'capitalDistribution',
        method: 'Reclaimed',
        data: [codec(TEST_DID), CA_ID, codec(1000)],
      })
    );

    expect(db.Distribution[ID]).toMatchObject({ remaining: BigInt(0) });
  });
});

describe("a claimed benefit's amount after tax", () => {
  const claim = async (isDivisible: boolean, specVersion?: number) => {
    const db = mockStore({
      Distribution: {
        [ID]: {
          id: ID,
          currencyId: CURRENCY,
          amount: BigInt(10_000_000),
          remaining: BigInt(10_000_000),
          taxes: BigInt(0),
        },
      },
      Asset: { [CURRENCY]: { id: CURRENCY, isDivisible } },
    });
    await handleBenefitClaimed(
      tupleEvent({
        section: 'capitalDistribution',
        method: 'BenefitClaimed',
        // testnet block 5888971: 2.85 units at 10% tax
        data: [codec(TEST_DID), codec(TEST_DID), CA_ID, codec({}), codec(2_850_000), codec(100000)],
        ...(specVersion === undefined ? {} : { specVersion }),
      })
    );
    return db;
  };

  it('is rounded down to a whole unit in an indivisible currency, the tax unchanged', async () => {
    const db = await claim(false);

    expect(Object.values(db.DistributionPayment)[0]).toMatchObject({
      amountAfterTax: BigInt(2_000_000),
    });
    expect(db.Distribution[ID]).toMatchObject({ taxes: BigInt(285_000) });
  });

  it('is the benefit less its tax in a divisible currency', async () => {
    const db = await claim(true);

    expect(Object.values(db.DistributionPayment)[0]).toMatchObject({
      amountAfterTax: BigInt(2_565_000),
    });
  });

  it('is the benefit less its tax before 5.0, which paid any currency in full', async () => {
    const db = await claim(false, 4_002_000);

    expect(Object.values(db.DistributionPayment)[0]).toMatchObject({
      amountAfterTax: BigInt(2_565_000),
    });
  });

  it.each([
    [2_565_000, 0, true, 2_000_000],
    [999_999, 0, true, 0],
    [2_565_000, 0, false, 2_565_000],
    [10_000_000, 2_500_000, true, 7_000_000],
  ])('of %s less %s in whole units (%s) is %s', (benefit, tax, wholeUnits, expected) => {
    expect(receivedBenefit(BigInt(benefit), BigInt(tax), wholeUnits)).toBe(BigInt(expected));
  });
});

describe('the tax withheld from a benefit', () => {
  it.each([
    [3, 900000, 3], // 2.7 rounds up
    [5, 700000, 3], // 3.5: a half rounds down
    [7, 300000, 2], // 2.1 rounds down
    [1000, 100000, 100], // exact
    ['123456789012345678901', 150000, '18518518351851851835'], // 18518518351851851835.15
  ])('of %s at %s parts per million is %s', (benefit, tax, expected) => {
    expect(withheldTax(BigInt(benefit), BigInt(tax))).toBe(BigInt(expected));
  });
});
