const { roundTo } = require('./inventoryMath');

function createCostLayers() {
  let layers = [];
  let head = 0;
  let value = 0;
  let unknown = 0;

  function track(layer, direction) {
    if (layer.rate == null) unknown = roundTo(unknown + direction * layer.quantity);
    else value += direction * layer.quantity * layer.rate;
  }

  return {
    receive(incoming) {
      let reorder = false;
      for (const layer of incoming) {
        if (!layer.quantity) continue;
        reorder ||= head < layers.length && layers.at(-1).age > layer.age;
        layers.push({ ...layer });
        track(layer, 1);
      }
      if (reorder) {
        layers = layers.slice(head).sort((a, b) => a.age - b.age);
        head = 0;
      }
    },
    issue(quantity) {
      const issued = [];
      while (quantity > 0 && head < layers.length) {
        const layer = layers[head];
        const taken = Math.min(quantity, layer.quantity);
        const allocation = { ...layer, quantity: taken };
        issued.push(allocation);
        track(allocation, -1);
        quantity = roundTo(quantity - taken);
        layer.quantity = roundTo(layer.quantity - taken);
        if (!layer.quantity) head++;
      }
      if (head && head * 2 >= layers.length) {
        layers = layers.slice(head);
        head = 0;
      }
      if (quantity > 0) issued.push({ quantity, rate: null, age: -1 });
      return issued;
    },
    removeOrigin(origin, quantity) {
      const active = layers.slice(head);
      const available = roundTo(active.reduce((sum, layer) => layer.origin === origin ? sum + layer.quantity : sum, 0));
      if (available < quantity) return null;
      const removed = [];
      for (const layer of active) {
        if (!quantity || layer.origin !== origin) continue;
        const taken = Math.min(quantity, layer.quantity);
        const allocation = { ...layer, quantity: taken };
        removed.push(allocation);
        track(allocation, -1);
        layer.quantity = roundTo(layer.quantity - taken);
        quantity = roundTo(quantity - taken);
      }
      layers = active.filter((layer) => layer.quantity);
      head = 0;
      return removed;
    },
    markUnknown() {
      layers = layers.slice(head).map((layer) => ({ ...layer, rate: null }));
      head = 0;
      unknown = roundTo(layers.reduce((sum, layer) => sum + layer.quantity, 0));
      value = 0;
    },
    balanceValue(quantity) {
      return quantity < 0 || unknown > 0 ? null : quantity === 0 ? 0 : roundTo(value, 4);
    },
  };
}

function costOf(layers) {
  if (layers.some(({ rate }) => rate == null)) return null;
  return roundTo(layers.reduce((total, { quantity, rate }) => total + quantity * rate, 0), 4);
}

module.exports = { createCostLayers, costOf };
