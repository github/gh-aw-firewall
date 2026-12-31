'use strict';

const exact = require('../../catalogue-contract/exact-pricing');

function getAccountingPromotion({ promotion, componentSources, source, tier }) {
  const discountedComponents = promotion?.active && promotion.discountPercent > 0
    ? Object.entries(componentSources)
      .filter(([, provenance]) => provenance.source === 'provider')
      .map(([field]) => field)
    : [];
  const hundred = exact.decimal(100);
  const discount = exact.decimal(promotion?.discountPercent ?? 0);
  const discountFactor = exact.divide({
    n: hundred.n * discount.d - discount.n * hundred.d,
    d: hundred.d * discount.d,
  }, hundred);
  const pricingPromotion = promotion ? {
    ...promotion,
    applied: discountedComponents.length > 0,
    discountedComponents,
    listPriceSource: source,
    listPriceTier: tier,
    effectivePriceSource: discountedComponents.length > 0 ? 'provider_promotion' : source,
    effectivePriceTier: tier,
  } : undefined;

  return { discountedComponents, discountFactor, pricingPromotion };
}

module.exports = { getAccountingPromotion };
