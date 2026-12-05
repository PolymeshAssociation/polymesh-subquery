/**
 * `Distribution.remaining`, as `capitalDistribution.distributions` holds it: lowered by each
 * benefit claimed, before its tax, and nothing once the rest is reclaimed.
 */
import {
  handleBenefitClaimed,
  handleReclaimed,
  withheldTax,
} from '../../src/mappings/entities/assets/mapCorporateActions';
import { codec, MockDb, mockStore, tupleEvent } from './helpers';

const ASSET = '0x1234567890abcdef1234567890abcdef';
const CA_ID = codec({ assetId: ASSET, localId: 3 });
const ID = `${ASSET}/3`;

describe("a distribution's remaining amount", () => {
  let db: MockDb;

  beforeEach(() => {
    db = mockStore({
      Distribution: {
        [ID]: { id: ID, amount: BigInt(1000), remaining: BigInt(1000), taxes: BigInt(0) },
      },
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
