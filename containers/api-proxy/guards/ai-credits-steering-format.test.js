'use strict';

const { decimal } = require('../catalogue-contract/exact-pricing');
const { formatCreditsUsedOf } = require('./ai-credits/steering-format');

test.each([
  ['12.01', '25.09', '12.1 of 25'],
  ['1.008', '1.009', '1 of 1'],
  ['1.0101', '1.009', '1.02 of 1'],
  ['0.0000000501', '0.0000001', '0.000000051 of 0.0000001'],
])('formats %s credits against %s without overstating the remaining budget', (used, ceiling, expected) => {
  expect(formatCreditsUsedOf(decimal(used), decimal(ceiling))).toBe(expected);
});
