const { createCostLayers, costOf } = require('./stockLedgerCost');
const { roundTo } = require('./inventoryMath');

function fifoError(message, code = 'FIFO_RECONCILIATION_REQUIRED') {
  return Object.assign(new Error(message), { code, statusCode: 409 });
}

const stockKey = (productId, locationId) => JSON.stringify([productId, locationId]);

function replayFifo(openings, postings) {
  const warehouse = new Map();
  const results = new Map();
  const dispatched = new Map();
  const returns = new Map();
  const production = new Map();
  const reversedConversion = new Set();
  const invoicedReceipts = new Set();
  const reversedSettlements = new Set();

  function stock(input) {
    const key = stockKey(input.productId, input.locationId);
    if (!warehouse.has(key)) warehouse.set(key, { layers: createCostLayers(), quantity: 0 });
    return warehouse.get(key);
  }

  for (const opening of openings) {
    const state = stock(opening);
    state.quantity = roundTo(state.quantity + opening.quantity);
    state.layers.receive([{ age: -1, origin: opening.id, rate: opening.unitCost, quantity: opening.quantity, assetRole: opening.assetRole || 'inventory' }]);
  }

  for (const posting of postings) {
    const event = posting.input;
    const { kind, quantity, unitCost, productionKey } = event;
    const state = event.productId ? stock(event) : null;
    const work = productionKey ? production.get(productionKey) || { available: 0 } : null;
    if (work) production.set(productionKey, work);
    let layers = [];
    let amount = 0;
    let delta = 0;
    const requireCost = () => {
      if (!Number.isFinite(unitCost) || unitCost < 0) throw fifoError('Verified receipt cost required.');
    };
    const consume = () => {
      if (quantity > state.quantity) throw fifoError('Insufficient stock in posting-date order.', 'FIFO_INSUFFICIENT_STOCK');
      delta = -quantity;
      return state.layers.issue(quantity);
    };

    if (kind === 'receipt' || kind === 'finished') {
      if (kind === 'receipt') {
        requireCost();
        amount = roundTo(quantity * unitCost, 4);
      } else {
        // An explicit share transfers the outstanding posted WIP for partial completions.
        const share = event.wipFraction ?? 1;
        if (!work?.hasPostedCost || share <= 0 || share > 1) {
          throw fifoError('Finished goods require recorded material or conversion costs and a valid WIP share.');
        }
        amount = roundTo(work.available * share, 4);
        work.available = roundTo(work.available - amount, 4);
      }
      layers = [{ age: results.size, origin: posting.id, rate: amount / quantity, quantity, assetRole: kind === 'finished' ? 'finished' : 'inventory' }];
      delta = quantity;
    } else if (kind === 'issue' || kind === 'material' || kind === 'dispatch') {
      layers = consume();
      amount = costOf(layers);
      if (amount == null) throw fifoError('FIFO would consume a layer with unverified cost.', 'FIFO_UNKNOWN_COST');
      if (kind === 'material') {
        work.available = roundTo(work.available + amount, 4);
        work.hasPostedCost = true;
      }
      if (kind === 'dispatch') {
        const transit = createCostLayers();
        transit.receive(layers);
        dispatched.set(posting.id, { transit, quantity, event });
      }
    } else if (kind === 'receiveTransfer') {
      const source = dispatched.get(event.sourceId);
      if (!source || source.event.productId !== event.productId ||
          ![source.event.destinationId, source.event.locationId].includes(event.locationId) ||
          quantity > source.quantity) {
        throw fifoError('Transfer must reference an earlier dispatch with sufficient remaining quantity.');
      }
      layers = source.transit.issue(quantity);
      source.quantity = roundTo(source.quantity - quantity);
      amount = costOf(layers);
      delta = quantity;
    } else if (kind === 'restore') {
      const original = results.get(event.sourceId);
      if (!original || !['issue', 'material'].includes(original.event.kind) ||
          original.event.productId !== event.productId) {
        throw fifoError('Return requires a costed original issue for the same item.');
      }
      if (!returns.has(event.sourceId)) {
        const originalLayers = createCostLayers();
        originalLayers.receive(original.result.layers);
        returns.set(event.sourceId, { originalLayers, quantity: original.event.quantity });
      }
      const remaining = returns.get(event.sourceId);
      if (quantity > remaining.quantity) throw fifoError('Return exceeds the original issue quantity.');
      layers = remaining.originalLayers.issue(quantity);
      remaining.quantity = roundTo(remaining.quantity - quantity);
      amount = costOf(layers);
      delta = quantity;
      if (original.event.kind === 'material') {
        const originalWork = production.get(original.event.productionKey);
        if (!originalWork || originalWork.available < amount) throw fifoError('Reverse the finished goods before returning materials.');
        originalWork.available = roundTo(originalWork.available - amount, 4);
      }
    } else if (kind === 'reverseReceipt') {
      const original = results.get(event.sourceId);
      if (!original || !['receipt', 'finished'].includes(original.event.kind) ||
          original.event.productId !== event.productId || original.event.locationId !== event.locationId) {
        throw fifoError('Receipt reversal requires the original costed receipt in the same warehouse.');
      }
      layers = state.layers.removeOrigin(event.sourceId, quantity);
      if (!layers) throw fifoError('Original receipt layer has already been consumed or moved.');
      amount = costOf(layers);
      delta = -quantity;
      if (original.event.kind === 'finished') {
        const originalWork = production.get(original.event.productionKey);
        originalWork.available = roundTo(originalWork.available + amount, 4);
      }
    } else if (kind === 'settleReceipts') {
      if (!event.sourceIds?.length) throw fifoError('Purchase invoice must identify its costed goods receipts.');
      for (const id of event.sourceIds) {
        const receipt = results.get(id);
        if (!receipt || receipt.event.kind !== 'receipt' || invoicedReceipts.has(id)) {
          throw fifoError('Goods receipt has no available accrual to clear.');
        }
        amount += receipt.result.amount;
        invoicedReceipts.add(id);
      }
      amount = roundTo(amount, 4);
      if (roundTo(amount, 2) !== roundTo(unitCost, 2)) throw fifoError('Invoice value differs from the goods received accrual.');
    } else if (kind === 'reverseSettlement') {
      const original = results.get(event.sourceId);
      if (!original || original.event.kind !== 'settleReceipts' || reversedSettlements.has(event.sourceId)) {
        throw fifoError('Original GRNI settlement is unavailable.');
      }
      reversedSettlements.add(event.sourceId);
      for (const id of original.event.sourceIds) invoicedReceipts.delete(id);
      amount = original.result.amount;
    } else if (kind === 'reverseConversion') {
      const original = results.get(event.sourceId);
      if (!original || original.event.kind !== 'conversion' ||
          original.event.productionKey !== productionKey || reversedConversion.has(event.sourceId) ||
          work.available < original.result.amount) {
        throw fifoError('Conversion reversal requires the original posting and sufficient WIP.');
      }
      amount = original.result.amount;
      work.available = roundTo(work.available - amount, 4);
      reversedConversion.add(event.sourceId);
    } else if (kind === 'conversion') {
      amount = unitCost;
      requireCost();
      work.available = roundTo(work.available + amount, 4);
      work.hasPostedCost = true;
    } else {
      throw fifoError('Unsupported FIFO posting operation.');
    }

    if (delta > 0) state.layers.receive(layers);
    if (state) state.quantity = roundTo(state.quantity + delta);
    results.set(posting.id, {
      event,
      result: {
        amount,
        layers,
        quantity: state?.quantity ?? null,
        balanceValue: state?.layers.balanceValue(state.quantity) ?? null,
      },
    });
  }

  return { results, warehouse };
}

module.exports = { replayFifo, fifoError, stockKey };
