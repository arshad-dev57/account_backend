# FIFO cutover exceptions

Read-only checks against the local ERP database on 17 December 2026.

| Check | Finding | Evidence needed before cutover |
|---|---|---|
| Tatri (AF-0197) | 50 KG opening quantity on the item master, no posted opening movement, and no verified opening unit cost. Current company on-hand is 14 KG. | A source document or approved reconciliation for the opening cost. The current item cost is insufficient evidence. |
| Standard goods receipts | 136 of 137 completed Goods Receiving movements have neither a stored unit cost nor a stored movement value. | Match confirmed receipt lines, currency and discount snapshots, plus applicable landed-cost adjustments. |
| Delivery documents | 119 completed Delivery movements have no surviving matching delivery document in the same company. | Recover source records or approve an explicit exception and supporting stock reconciliation. |
| Existing on-hand | 20,923 warehouse stock rows have positive on-hand across the local database. | Independently verify remaining quantities, layer costs and inventory GL by company before activation. |

The additive migration creates FIFO posting and valuation audit tables. It does not enable FIFO, seed opening costs, or rewrite existing stock and journal entries.
