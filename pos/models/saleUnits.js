'use strict';

const normalize = value => String(value || '').trim().toLowerCase();

// Legacy packaging records only mark the default pack as a sale unit.
// Resolve an explicit piece or pack by name before falling back to the
// default. Products edited on mobile can have stale packaging rows.
function packagedSaleUnit(units, item, uom) {
  const stock = normalize(uom.stockUnit);
  const sale = normalize(uom.salesUnit);
  if (!['pc', 'pcs', 'piece', 'pieces'].includes(stock) ||
      stock === sale || !Number.isInteger(uom.salesFactor) || uom.salesFactor <= 1) return undefined;
  const name = normalize(item.unitName);
  if (name !== stock && name !== sale) return undefined;
  const factor = name === stock ? 1 : uom.salesFactor;
  if (Number(item.conversionFactor) !== factor) return undefined;
  return units.find(unit => unit.isActive !== false &&
    normalize(unit.unitName) === name && Number(unit.conversionFactor) === factor)
    || { unitName: item.unitName, conversionFactor: factor, id: null };
}

function sameSaleUnit(line, requested) {
  return line.productId === requested.productId &&
    (!requested.unitName || normalize(line.unitName || 'Pcs') === normalize(requested.unitName));
}

function returnSignature(items, includeUnits) {
  return items.filter(i => i.quantity > 0)
    .map(i => JSON.stringify([i.productId, includeUnits ? normalize(i.unitName || 'Pcs') : '', Number(i.quantity)]))
    .sort().join('|');
}

module.exports = { packagedSaleUnit, sameSaleUnit, returnSignature };
