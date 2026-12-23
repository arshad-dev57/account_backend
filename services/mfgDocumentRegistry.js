'use strict';

/**
 * Manufacturing document registry → Prisma models.
 * Field `n` = Prisma column; `l` = form label.
 *
 * Naming:
 *   Work Order  = ManufacturingProductionOrder
 *   Job Card    = ManufacturingWorkOrder
 *   Workstation = ManufacturingWorkCenter
 */

const workflow = require('../utils/manufacturingWorkflow');

const DRAFT_ACTIVE = [
  { key: 'submit', label: 'Submit', from: ['Draft'], to: 'Active', action: 'edit' },
  { key: 'cancel', label: 'Cancel', from: ['Active'], to: 'Draft', action: 'edit' },
  { key: 'obsolete', label: 'Mark Obsolete', from: ['Active'], to: 'Obsolete', action: 'edit' }
];

// Work Order lifecycle — wired to manufacturingController release/start/complete/cancel.
const WORK_ORDER_FLOW = [
  { key: 'release', label: 'Release', from: ['Draft', 'Planned'], to: 'Released', action: 'approve' },
  { key: 'start', label: 'Start', from: ['Released'], to: 'In Progress', action: 'approve' },
  {
    key: 'complete',
    label: 'Complete & Receive FG',
    from: ['In Progress', 'Released', 'Paused', 'Completed'],
    to: 'Completed',
    action: 'approve'
  },
  { key: 'pause', label: 'Pause', from: ['In Progress'], to: 'Paused', action: 'edit' },
  { key: 'resume', label: 'Resume', from: ['Paused'], to: 'In Progress', action: 'edit' },
  {
    key: 'close',
    label: 'Close',
    from: ['Completed'],
    to: 'Closed',
    action: 'approve'
  },
  {
    key: 'cancel',
    label: 'Cancel',
    from: [
      'Draft',
      'Planned',
      'Released',
      'In Progress',
      'Paused',
      'Partially Completed',
      'Completed'
    ],
    to: 'Cancelled',
    action: 'edit'
  }
];

const WORK_ORDER_BUTTONS = [
  {
    key: 'issue-materials',
    label: 'Issue Materials',
    from: ['Released', 'In Progress', 'Paused']
  }
];

const JOB_CARD_FLOW = [
  {
    key: 'start',
    label: 'Start Job',
    from: ['Pending', 'Open', 'Material Transferred', 'To Manufacture'],
    to: 'Work In Progress',
    action: 'edit'
  },
  { key: 'complete', label: 'Complete', from: ['Work In Progress', 'On Hold'], to: 'Completed', action: 'edit' },
  { key: 'hold', label: 'Pause', from: ['Work In Progress'], to: 'On Hold', action: 'edit' },
  { key: 'resume', label: 'Resume', from: ['On Hold'], to: 'Work In Progress', action: 'edit' },
  {
    key: 'cancel',
    label: 'Cancel',
    from: [
      'Pending',
      'Open',
      'Work In Progress',
      'On Hold',
      'Partially Transferred',
      'Material Transferred',
      'To Manufacture',
      'Submitted'
    ],
    to: 'Cancelled',
    action: 'edit'
  }
];

const registry = {
  bom: {
    model: 'manufacturingBOM',
    doctype: 'BOM',
    workspace: 'manufacturing',
    section: 'Setup',
    titleField: 'bomNumber',
    numberField: 'bomNumber',
    numberPrefix: 'BOM',
    numberDocumentType: 'mfg-bom',
    unique: ['bomNumber'],
    statuses: ['Draft', 'Active', 'Obsolete'],
    actions: DRAFT_ACTIVE,
    buttons: [{ key: 'update-cost', label: 'Update Cost', from: ['Draft', 'Active'] }],
    columns: ['bomNumber', 'productName', 'quantity', 'status', 'totalEstimatedCost', 'isDefault'],
    search: ['bomNumber', 'productName'],
    include: { components: true },
    children: {
      components: {
        relation: 'components',
        model: 'manufacturingBOMComponent',
        foreignKey: 'bomId',
        mapRow: (row) => {
          const quantity = Number(row.quantity) || 0;
          const rate = Number(row.rate) || 0;
          const unitOfMeasure = String(row.unitOfMeasure || '').trim();
          if (!row.componentId) {
            return {
              componentId: row.componentId,
              componentName: row.componentName || '',
              quantity,
              unitOfMeasure: unitOfMeasure || 'Nos',
              rate,
              estimatedCost: 0,
              scrapPercentage: 0,
              expectedDamageMode: 'none',
              expectedDamageQty: 0,
              sequence: Number(row.sequence) || 0
            };
          }
          workflow.assertComponentDamage({
            ...row,
            quantity,
            unitOfMeasure,
            componentName: row.componentName || 'Component'
          });
          const damage = workflow.normalizeDamageFields(row);
          const estimatedCost =
            Number(row.estimatedCost || row.amount) || Math.round(quantity * rate * 10000) / 10000;
          return {
            componentId: row.componentId,
            componentName: row.componentName || '',
            quantity,
            unitOfMeasure: unitOfMeasure || 'Nos',
            rate,
            estimatedCost,
            bomNo: row.bomNo || null,
            sourceWarehouse: row.sourceWarehouse || null,
            doNotExplode: Boolean(row.doNotExplode),
            percentage: Number(row.percentage) || 0,
            scrapPercentage: damage.scrapPercentage,
            expectedDamageMode: damage.expectedDamageMode,
            expectedDamageQty: damage.expectedDamageQty,
            sequence: Number(row.sequence) || 0,
            notes: row.notes || null
          };
        }
      }
    },
    // Exact live ERPNext BOM form (desk/manufacturing/bom) field order + labels
    // Company is NOT on the form — create() always sets companyId from the active session.
    fields: [
      // ── Production Item ──────────────────────────────────────────────
      { tab: 'Production Item', n: 'productId', l: 'Item to Manufacture', t: 'link', o: 'product', r: true },
      {
        tab: 'Production Item',
        n: 'quantity',
        l: 'Quantity (Output Qty)',
        t: 'float',
        r: true,
        d: 1,
        when: [{ field: 'productId', truthy: true }]
      },
      {
        tab: 'Production Item',
        n: 'uom',
        l: 'Unit Of Measure',
        t: 'data',
        d: 'Nos',
        ro: true,
        fetchFrom: 'productId.stockUnitName',
        when: [{ field: 'productId', truthy: true }]
      },
      {
        tab: 'Production Item',
        s: 'Cost Allocation / Process Loss',
        n: 'costAllocationPer',
        l: '% Cost Allocation',
        t: 'float',
        d: 100,
        ro: true
      },
      {
        tab: 'Production Item',
        n: 'costAllocation',
        l: 'Cost Allocation',
        t: 'currency',
        d: 0,
        ro: true
      },
      { tab: 'Production Item', n: 'processLossPercentage', l: '% Process Loss', t: 'float', d: 0 },
      { tab: 'Production Item', n: 'processLossQty', l: 'Process Loss Qty', t: 'float', d: 0, ro: true },
      {
        tab: 'Production Item',
        s: 'Operations',
        n: 'withOperations',
        l: 'With Operations',
        t: 'bool',
        d: false,
        when: [{ field: 'isPhantomBom', equals: false }]
      },
      {
        tab: 'Production Item',
        n: 'trackSemiFinishedGoods',
        l: 'Produce Item per Operation',
        t: 'bool',
        d: false,
        when: [{ field: 'withOperations', equals: true }]
      },
      {
        tab: 'Production Item',
        n: 'transferMaterialAgainst',
        l: 'Transfer Material Against',
        t: 'select',
        o: ['Work Order', 'Job Card'],
        d: 'Work Order',
        when: [
          { field: 'withOperations', equals: true },
          { field: 'trackSemiFinishedGoods', equals: false }
        ]
      },
      {
        tab: 'Production Item',
        n: 'routingId',
        l: 'Routing',
        t: 'link',
        o: 'routing',
        when: [{ field: 'withOperations', equals: true }]
      },
      {
        tab: 'Production Item',
        n: 'fgBasedOperatingCost',
        l: 'Finished Goods based Operating Cost',
        t: 'bool',
        d: false
      },
      {
        tab: 'Production Item',
        n: 'operatingCostPerBomQuantity',
        l: 'Operating Cost Per BOM Quantity',
        t: 'currency',
        d: 0,
        when: [{ field: 'fgBasedOperatingCost', equals: true }]
      },
      {
        tab: 'Production Item',
        n: 'operations',
        l: 'Operations',
        t: 'table',
        when: [{ field: 'withOperations', equals: true }],
        rows: [
          { n: 'operation', l: 'Operation', t: 'data', r: true },
          { n: 'sequenceId', l: 'Sequence ID', t: 'int', d: 1 },
          { n: 'finishedGood', l: 'Output Item', t: 'link', o: 'product' },
          { n: 'finishedGoodQty', l: 'Output Qty', t: 'float', d: 0 },
          { n: 'bomNo', l: 'Output Item BOM', t: 'link', o: 'bom' },
          { n: 'workstationType', l: 'Workstation Type', t: 'link', o: 'workstation-type' },
          { n: 'workstation', l: 'Workstation', t: 'link', o: 'workstation' },
          { n: 'timeInMins', l: 'Operation Time', t: 'float', r: true, d: 0 },
          { n: 'hourRate', l: 'Hour Rate', t: 'currency', d: 0, ro: true },
          { n: 'labourHourRate', l: 'Labour Rate', t: 'currency', d: 0, ro: true },
          { n: 'machineHourRate', l: 'Machine Rate', t: 'currency', d: 0, ro: true },
          { n: 'labourRateSource', l: 'Labour Rate Source', t: 'data', ro: true },
          { n: 'machineRateSource', l: 'Machine Rate Source', t: 'data', ro: true },
          { n: 'operatingCost', l: 'Operating Cost', t: 'currency', d: 0, ro: true }
        ]
      },
      {
        tab: 'Production Item',
        n: 'components',
        l: 'Components',
        t: 'table',
        r: true,
        rows: [
          { n: 'componentId', l: 'Item Code', t: 'link', o: 'product', r: true },
          { n: 'quantity', l: 'Qty', t: 'float', r: true, d: 0 },
          {
            n: 'unitOfMeasure',
            l: 'UOM',
            t: 'data',
            d: 'Nos',
            r: true,
            fetchFrom: 'componentId.stockUnitName'
          },
          {
            n: 'rate',
            l: 'Rate',
            t: 'currency',
            d: 0,
            r: true,
            fetchFrom: 'componentId.costPrice'
          },
          { n: 'estimatedCost', l: 'Amount', t: 'currency', d: 0, ro: true },
          { n: 'normalQtyPerUnit', l: 'Normal / Unit', t: 'float', d: 0, ro: true },
          {
            n: 'expectedDamageMode',
            l: 'Expected Damage',
            t: 'select',
            o: ['none', 'qty', 'percent'],
            d: 'none'
          },
          { n: 'expectedDamageQty', l: 'Damage Qty / Unit', t: 'float', d: 0 },
          { n: 'scrapPercentage', l: 'Damage %', t: 'float', d: 0 },
          { n: 'expectedDamagePerUnit', l: 'Expected Damage / Unit', t: 'float', d: 0, ro: true },
          { n: 'totalIssuePerUnit', l: 'Total Issue / Unit', t: 'float', d: 0, ro: true }
        ]
      },
      {
        tab: 'Production Item',
        n: 'secondaryItems',
        l: 'Secondary Items',
        t: 'table',
        rows: [
          { n: 'itemCode', l: 'Item Code', t: 'link', o: 'product', r: true },
          { n: 'qty', l: 'Qty', t: 'float', d: 0 },
          {
            n: 'rate',
            l: 'Rate',
            t: 'currency',
            d: 0,
            fetchFrom: 'itemCode.costPrice'
          },
          { n: 'amount', l: 'Amount', t: 'currency', d: 0, ro: true }
        ]
      },

      // ── BOM Configuration ───────────────────────────────────────────
      { tab: 'BOM Configuration', n: 'isActive', l: 'Is Active', t: 'bool', d: true },
      { tab: 'BOM Configuration', n: 'isDefault', l: 'Is Default', t: 'bool', d: false },
      {
        tab: 'BOM Configuration',
        n: 'setRateOfSubAssemblyItemBasedOnBom',
        l: 'Set rate of sub-assembly item based on BOM',
        t: 'bool',
        d: true
      },
      { tab: 'BOM Configuration', n: 'isPhantomBom', l: 'Is Phantom BOM', t: 'bool', d: false },
      {
        tab: 'BOM Configuration',
        n: 'allowAlternativeItem',
        l: 'Allow Alternative Item',
        t: 'bool',
        d: false
      },
      {
        tab: 'BOM Configuration',
        s: 'Quality Inspection',
        n: 'inspectionRequired',
        l: 'Quality Inspection Required',
        t: 'bool',
        d: false,
        when: [{ field: 'isPhantomBom', equals: false }]
      },
      {
        tab: 'BOM Configuration',
        n: 'qualityInspectionTemplate',
        l: 'Quality Inspection Template',
        t: 'data',
        hint: 'Enter the inspection template name. Shown when Quality Inspection Required is checked.',
        when: [{ field: 'inspectionRequired', equals: true }]
      },
      {
        tab: 'BOM Configuration',
        s: 'Default Warehouse',
        n: 'defaultSourceWarehouse',
        l: 'Default Source Warehouse',
        t: 'link',
        o: 'warehouse'
      },
      {
        tab: 'BOM Configuration',
        n: 'defaultTargetWarehouse',
        l: 'Default Target Warehouse',
        t: 'link',
        o: 'warehouse'
      },
      {
        tab: 'BOM Configuration',
        s: 'Consume Components',
        n: 'backflushBasedOn',
        l: 'Based On',
        t: 'select',
        o: ['BOM', 'Material Transferred for Manufacture'],
        d: 'BOM'
      },

      // ── Costing ─────────────────────────────────────────────────────
      {
        tab: 'Costing',
        n: 'operatingCost',
        l: 'Operating Cost',
        t: 'currency',
        d: 0,
        ro: true,
        when: [{ field: 'isPhantomBom', equals: false }]
      },
      { tab: 'Costing', n: 'rawMaterialCost', l: 'Raw Material Cost', t: 'currency', d: 0, ro: true },
      { tab: 'Costing', n: 'labourCost', l: 'Planned Labour Cost', t: 'currency', d: 0, ro: true },
      { tab: 'Costing', n: 'machineCost', l: 'Planned Machine Cost', t: 'currency', d: 0, ro: true },
      {
        tab: 'Costing',
        n: 'plannedOverheadAmount',
        l: 'Manual Factory Overhead',
        t: 'currency',
        d: 0,
        hint: 'Leave 0 to use Manufacturing Settings overhead. Enter an amount to add factory overhead on this BOM.'
      },
      { tab: 'Costing', n: 'overheadCost', l: 'Planned Factory Overhead', t: 'currency', d: 0, ro: true },
      {
        tab: 'Costing',
        n: 'plannedCostNote',
        l: 'Costing Note',
        t: 'data',
        ro: true,
        d: 'BOM planned cost is an estimate. It is not actual stock consumption or finished-goods valuation. Labour uses Workstation / Workstation Type / Settings rates. Factory overhead uses the BOM amount when entered, otherwise Manufacturing Settings.'
      },
      {
        tab: 'Costing',
        n: 'secondaryItemsCost',
        l: 'Secondary Items Cost',
        t: 'currency',
        d: 0,
        ro: true,
        when: [{ field: 'isPhantomBom', equals: false }]
      },
      { tab: 'Costing', n: 'totalEstimatedCost', l: 'Total Cost', t: 'currency', d: 0, ro: true },

      // ── More Info ───────────────────────────────────────────────────
      {
        tab: 'More Info',
        s: 'Cost Configuration',
        n: 'rmCostAsPer',
        l: 'Rate Of Materials Based On',
        t: 'select',
        o: ['Valuation Rate', 'Last Purchase Rate', 'Price List'],
        d: 'Valuation Rate',
        when: [{ field: 'isPhantomBom', equals: false }]
      },
      {
        tab: 'More Info',
        n: 'buyingPriceList',
        l: 'Price List',
        t: 'data',
        when: [{ field: 'rmCostAsPer', equals: 'Price List' }]
      },
      { tab: 'More Info', n: 'currency', l: 'Currency', t: 'data', r: true, d: 'PKR' },
      { tab: 'More Info', n: 'conversionRate', l: 'Conversion Rate', t: 'float', r: true, d: 1 },
      {
        tab: 'More Info',
        s: 'Production Item Info',
        n: 'productName',
        l: 'Item Name',
        t: 'data',
        ro: true
      },
      { tab: 'More Info', n: 'description', l: 'Item Description', t: 'longText', ro: true },
      {
        tab: 'More Info',
        n: 'project',
        l: 'Project',
        t: 'data',
        when: [{ field: 'isPhantomBom', equals: false }]
      },

      // ── Exploded Items (ERPNext: only after save) ────────────────────
      {
        tab: 'Exploded Items',
        n: 'explodedItems',
        l: 'Exploded Items',
        t: 'table',
        ro: true,
        when: [{ field: 'bomNumber', truthy: true }],
        rows: [
          { n: 'itemCode', l: 'Item Code', t: 'data' },
          { n: 'itemName', l: 'Item Name', t: 'data' },
          { n: 'qty', l: 'Qty', t: 'float', d: 0 },
          { n: 'uom', l: 'UOM', t: 'data' },
          { n: 'rate', l: 'Rate', t: 'currency', d: 0 },
          { n: 'amount', l: 'Amount', t: 'currency', d: 0 }
        ]
      },

      // System-only (hidden — not on ERPNext form)
      { n: 'bomNumber', l: 'ID', t: 'data', ro: true, hidden: true },
      { n: 'effectiveFrom', l: 'Effective From', t: 'date', d: 'today', hidden: true },
      { n: 'version', l: 'Version', t: 'data', d: '1.0', hidden: true }
    ]
  },

  routing: {
    model: 'manufacturingRouting',
    doctype: 'Routing',
    workspace: 'manufacturing',
    section: 'Setup',
    titleField: 'routingNumber',
    numberField: 'routingNumber',
    numberPrefix: 'RT',
    numberDocumentType: 'mfg-routing',
    unique: ['routingNumber'],
    statuses: ['Draft', 'Active', 'Obsolete'],
    actions: DRAFT_ACTIVE,
    columns: ['routingNumber', 'productName', 'version', 'status', 'totalEstimatedTime'],
    search: ['routingNumber', 'productName'],
    include: { operations: true },
    children: {
      operations: {
        relation: 'operations',
        model: 'manufacturingRoutingOperation',
        foreignKey: 'routingId',
        mapRow: (row) => ({
          sequence: Number(row.sequence) || 1,
          operationName: row.operationName,
          workCenterId: row.workCenterId,
          setupTime: Number(row.setupTime) || 0,
          runTime: Number(row.runTime) || 0,
          estimatedCost: Number(row.estimatedCost) || 0,
          description: row.description || null,
          notes: row.notes || null
        })
      }
    },
    fields: [
      {
        n: 'routingNumber',
        l: 'Routing Name',
        t: 'data',
        ro: true,
        when: [{ field: 'routingNumber', truthy: true }]
      },
      { n: 'productId', l: 'Item', t: 'link', o: 'product', r: true },
      // Server fills productName from productId
      {
        n: 'productName',
        l: 'Item Name',
        t: 'data',
        ro: true,
        hidden: true,
        fetchFrom: 'productId.name'
      },
      { n: 'version', l: 'Version', t: 'data', d: '1.0' },
      { n: 'status', l: 'Status', t: 'select', o: ['Draft', 'Active', 'Obsolete'], d: 'Draft' },
      { n: 'description', l: 'Description', t: 'longText' },
      {
        s: 'Operations',
        n: 'operations',
        l: 'Operations',
        t: 'table',
        rows: [
          { n: 'sequence', l: 'Seq', t: 'int', r: true, d: 1 },
          { n: 'operationName', l: 'Operation', t: 'data', r: true },
          { n: 'workCenterId', l: 'Workstation', t: 'link', o: 'workstation', r: true },
          { n: 'setupTime', l: 'Setup Time', t: 'float', d: 0 },
          { n: 'runTime', l: 'Operating Time', t: 'float', d: 0 },
          { n: 'estimatedCost', l: 'Operating Cost', t: 'currency', d: 0 }
        ]
      },
      {
        n: 'totalEstimatedTime',
        l: 'Total Time',
        t: 'float',
        d: 0,
        ro: true,
        when: [{ field: 'routingNumber', truthy: true }]
      },
      {
        n: 'totalEstimatedCost',
        l: 'Total Cost',
        t: 'currency',
        d: 0,
        ro: true,
        when: [{ field: 'routingNumber', truthy: true }]
      },
      { n: 'notes', l: 'Notes', t: 'longText' }
    ]
  },

  operation: {
    model: 'manufacturingOperation',
    doctype: 'Operation',
    workspace: 'manufacturing',
    section: 'Setup',
    titleField: 'name',
    unique: ['name'],
    columns: ['name', 'workstationId', 'description', 'disabled'],
    search: ['name', 'description'],
    fields: [
      { n: 'name', l: 'Operation', t: 'data', r: true },
      { n: 'workstationId', l: 'Default Workstation', t: 'link', o: 'workstation' },
      { n: 'description', l: 'Description', t: 'longText' },
      { n: 'batchSize', l: 'Batch Size', t: 'float', d: 1 },
      { n: 'totalOperationTime', l: 'Total Operation Time', t: 'float', d: 0 },
      { n: 'disabled', l: 'Disabled', t: 'bool', d: false }
    ]
  },

  workstation: {
    model: 'manufacturingWorkCenter',
    doctype: 'Workstation',
    workspace: 'manufacturing',
    section: 'Setup',
    titleField: 'name',
    numberField: 'workCenterCode',
    numberPrefix: 'WS',
    numberDocumentType: 'mfg-workstation',
    unique: ['workCenterCode'],
    columns: ['workCenterCode', 'name', 'workstationTypeId', 'status', 'costPerHour'],
    search: ['workCenterCode', 'name'],
    fields: [
      { n: 'workCenterCode', l: 'ID', t: 'data', ro: true },
      { n: 'name', l: 'Workstation Name', t: 'data', r: true },
      { n: 'workstationTypeId', l: 'Workstation Type', t: 'link', o: 'workstation-type' },
      { n: 'department', l: 'Department', t: 'data' },
      { n: 'status', l: 'Status', t: 'select', o: ['Active', 'Inactive', 'Maintenance', 'Off'], d: 'Active' },
      { n: 'capacity', l: 'Production Capacity', t: 'float', d: 0 },
      { n: 'efficiency', l: 'Efficiency %', t: 'float', d: 100 },
      { s: 'Working Hours', n: 'costPerHour', l: 'Machine Hour Rate', t: 'currency', d: 0, hint: 'Hourly machine / workstation operating cost used for planned machine cost.' },
      { n: 'labourHourRate', l: 'Labour Hour Rate', t: 'currency', d: 0, hint: 'Hourly labour cost for this workstation. Used when Workstation Type labour rate is empty.' },
      { n: 'description', l: 'Description', t: 'longText' },
      { n: 'notes', l: 'Notes', t: 'longText' }
    ]
  },

  'workstation-type': {
    model: 'manufacturingWorkstationType',
    doctype: 'Workstation Type',
    workspace: 'manufacturing',
    section: 'Setup',
    titleField: 'name',
    unique: ['name'],
    columns: ['name', 'hourRate', 'description'],
    search: ['name'],
    fields: [
      { n: 'name', l: 'Workstation Type', t: 'data', r: true },
      { n: 'hourRate', l: 'Hour Rate', t: 'currency', d: 0 },
      { n: 'hourRateElectricity', l: 'Hour Rate Electricity', t: 'currency', d: 0 },
      { n: 'hourRateConsumable', l: 'Hour Rate Consumable', t: 'currency', d: 0 },
      { n: 'hourRateRent', l: 'Hour Rate Rent', t: 'currency', d: 0 },
      { n: 'hourRateLabour', l: 'Hour Rate Labour', t: 'currency', d: 0 },
      { n: 'description', l: 'Description', t: 'longText' }
    ]
  },

  'work-order': {
    model: 'manufacturingProductionOrder',
    doctype: 'Work Order',
    workspace: 'manufacturing',
    titleField: 'orderNumber',
    numberField: 'orderNumber',
    numberPrefix: 'MFGWO',
    numberDocumentType: 'mfg-work-order',
    statuses: [
      'Draft',
      'Planned',
      'Released',
      'In Progress',
      'Paused',
      'Completed',
      'Closed',
      'Cancelled'
    ],
    actions: WORK_ORDER_FLOW,
    buttons: WORK_ORDER_BUTTONS,
    columns: ['orderNumber', 'productName', 'salesOrderReference', 'plannedQuantity', 'producedQuantity', 'status', 'startDate'],
    search: ['orderNumber', 'productName'],
    include: {
      materialReservations: { include: { materialIssues: true } },
      scraps: true,
      bom: { include: { components: true } }
    },
    fields: [
      {
        n: 'orderNumber',
        l: 'Work Order',
        t: 'data',
        ro: true,
        hint: 'Number is generated automatically when you save (MFG-WO-#####)',
        // Shown after save only — auto-generated on create
        when: [{ field: 'orderNumber', truthy: true }]
      },
      {
        n: 'status',
        l: 'Status',
        t: 'select',
        o: [
          'Draft',
          'Planned',
          'Released',
          'In Progress',
          'Paused',
          'Completed',
          'Closed',
          'Cancelled'
        ],
        d: 'Draft',
        ro: true
      },
      {
        n: 'productId',
        l: 'Item To Manufacture',
        t: 'link',
        o: 'product',
        r: true,
        linkQuery: { hasBom: 'true' },
        hint: 'Only items with an Active/Draft BOM are listed'
      },
      // Server fills productName from productId — not shown on the form
      {
        n: 'productName',
        l: 'Item Name',
        t: 'data',
        ro: true,
        hidden: true,
        fetchFrom: 'productId.name'
      },
      {
        n: 'bomId',
        l: 'BOM No',
        t: 'link',
        o: 'bom',
        r: true,
        hint: 'Shows Active/Draft BOMs for the selected item'
      },
      {
        n: 'routingId',
        l: 'Routing',
        t: 'link',
        o: 'routing',
        hint: 'How the item is produced — filtered to the selected item'
      },
      { n: 'plannedQuantity', l: 'Qty To Manufacture', t: 'float', r: true, d: 1 },
      {
        n: 'producedQuantity',
        l: 'Manufactured Qty',
        t: 'float',
        d: 0,
        ro: true,
        when: [{ field: 'orderNumber', truthy: true }]
      },
      {
        n: 'scrapQuantity',
        l: 'Process Loss Qty',
        t: 'float',
        d: 0,
        ro: true,
        when: [{ field: 'orderNumber', truthy: true }]
      },
      { n: 'remainingQuantity', l: 'Qty', t: 'float', d: 0, hidden: true },
      {
        s: 'Warehouses',
        n: 'sourceWarehouseId',
        l: 'Source Warehouse',
        t: 'link',
        o: 'warehouse',
        r: true,
        hint: 'Raw materials are reserved and issued from here'
      },
      {
        n: 'wipWarehouseId',
        l: 'WIP Warehouse',
        t: 'link',
        o: 'warehouse',
        hint: 'Optional — work-in-progress holding location'
      },
      {
        n: 'finishedGoodsWarehouseId',
        l: 'FG Warehouse',
        t: 'link',
        o: 'warehouse',
        r: true,
        hint: 'Finished goods are received here on Complete'
      },
      { s: 'Time', n: 'startDate', l: 'Planned Start Date', t: 'datetime', r: true },
      { n: 'dueDate', l: 'Planned End Date', t: 'datetime', r: true },
      {
        n: 'actualStartDate',
        l: 'Actual Start Date',
        t: 'datetime',
        ro: true,
        when: [{ field: 'actualStartDate', truthy: true }]
      },
      {
        n: 'actualEndDate',
        l: 'Actual End Date',
        t: 'datetime',
        ro: true,
        when: [{ field: 'actualEndDate', truthy: true }]
      },
      { n: 'priority', l: 'Priority', t: 'select', o: ['Low', 'Normal', 'High', 'Urgent'], d: 'Normal' },
      {
        s: 'Reference',
        n: 'salesOrderReference',
        l: 'Sales Order',
        t: 'link',
        o: 'sales-order',
        hint: 'Copied onto the Job Card when manufacturing starts'
      },
      { n: 'notes', l: 'Project / Notes', t: 'longText' },
      { n: 'description', l: 'Description', t: 'longText' }
    ]
  },

  'job-card': {
    model: 'manufacturingWorkOrder',
    doctype: 'Job Card',
    workspace: 'manufacturing',
    titleField: 'workOrderNumber',
    numberField: 'workOrderNumber',
    numberPrefix: 'JC',
    numberDocumentType: 'mfg-job-card',
    statuses: [
      'Pending',
      'Open',
      'Work In Progress',
      'Partially Transferred',
      'Material Transferred',
      'On Hold',
      'Submitted',
      'To Manufacture',
      'Cancelled',
      'Completed'
    ],
    actions: JOB_CARD_FLOW,
    columns: ['workOrderNumber', 'productionOrderId', 'salesOrderReference', 'operationName', 'postingDate', 'workCenterId', 'plannedQuantity', 'status'],
    search: ['workOrderNumber', 'operationName', 'productionItem', 'itemName'],
    // Exact live ERPNext Job Card form (desk/manufacturing/job-card)
    // Company is session-scoped (set on create) — not shown on the form.
    fields: [
      // ── Details (default tab) ───────────────────────────────────────
      {
        n: 'workOrderNumber',
        l: 'Job Card',
        t: 'data',
        ro: true,
        when: [{ field: 'workOrderNumber', truthy: true }]
      },
      { n: 'productionOrderId', l: 'Work Order', t: 'link', o: 'work-order', r: true },
      {
        n: 'salesOrderReference',
        l: 'Sales Order',
        t: 'link',
        o: 'sales-order',
        ro: true,
        fetchFrom: 'productionOrderId.salesOrderReference',
        hint: 'From the Work Order',
        when: [{ field: 'productionOrderId', truthy: true }]
      },
      // Options filled from Work Order routing (or "Manufacture" when no routing)
      {
        n: 'operationName',
        l: 'Operation',
        // data on server (routing ops are dynamic); UI still renders as select via form patch
        t: 'data',
        r: true,
        d: 'Manufacture',
        hint: 'Loaded from the Work Order routing. Defaults to Manufacture when no routing exists.'
      },
      {
        n: 'plannedQuantity',
        l: 'Qty to Manufacture',
        t: 'float',
        d: 0,
        fetchFrom: 'productionOrderId.plannedQuantity'
      },
      {
        n: 'workCenterId',
        l: 'Workstation',
        t: 'link',
        o: 'workstation',
        hint: 'Filled from the selected routing operation when available'
      },
      {
        n: 'stockUom',
        l: 'Stock UOM',
        t: 'data',
        ro: true,
        fetchFrom: 'finishedGood.stockUnitName',
        when: [{ field: 'productionOrderId', truthy: true }]
      },
      {
        n: 'finishedGood',
        l: 'Item to Manufacture',
        t: 'link',
        o: 'product',
        ro: true,
        fetchFrom: 'productionOrderId.productId',
        hint: 'Filled from the selected Work Order',
        when: [{ field: 'productionOrderId', truthy: true }]
      },
      // Redundant with finishedGood / Work Order — kept for API only
      {
        n: 'itemName',
        l: 'Item Name',
        t: 'data',
        ro: true,
        hidden: true,
        fetchFrom: 'productionOrderId.productName'
      },
      {
        n: 'bomNo',
        l: 'BOM No',
        t: 'link',
        o: 'bom',
        ro: true,
        fetchFrom: 'productionOrderId.bomId',
        hint: 'Filled from the selected Work Order',
        when: [{ field: 'productionOrderId', truthy: true }]
      },
      // Duplicate of bomNo — not shown
      {
        n: 'semiFgBom',
        l: 'Manufacturing BOM',
        t: 'link',
        o: 'bom',
        ro: true,
        hidden: true,
        fetchFrom: 'productionOrderId.bomId'
      },
      { n: 'employeeId', l: 'Employee', t: 'link', o: 'employee' },
      { n: 'postingDate', l: 'Posting Date', t: 'date', d: 'today' },

      {
        s: 'References',
        n: 'productionItem',
        l: 'Final Product',
        t: 'link',
        o: 'product',
        ro: true,
        hidden: true,
        fetchFrom: 'productionOrderId.productId'
      },
      // naming series stays system-default; no need on the create form
      {
        n: 'namingSeries',
        l: 'Naming Series',
        t: 'select',
        o: ['PO-JOB.#####'],
        d: 'PO-JOB.#####',
        hidden: true
      },

      {
        s: 'Warehouse',
        n: 'workstationType',
        l: 'Workstation Type',
        t: 'link',
        o: 'workstation-type'
      },
      {
        n: 'sourceWarehouse',
        l: 'Source Warehouse',
        t: 'link',
        o: 'warehouse',
        fetchFrom: 'productionOrderId.sourceWarehouseId',
        when: [{ field: 'productionOrderId', truthy: true }]
      },
      {
        n: 'skipMaterialTransfer',
        l: 'Skip Material Transfer to WIP',
        t: 'bool',
        d: false,
        when: [{ field: 'finishedGood', truthy: true }]
      },
      {
        n: 'backflushFromWipWarehouse',
        l: 'Backflush Materials from WIP Warehouse',
        t: 'bool',
        d: false,
        when: [
          { field: 'finishedGood', truthy: true },
          { field: 'skipMaterialTransfer', equals: true }
        ]
      },
      {
        n: 'wipWarehouse',
        l: 'WIP Warehouse',
        t: 'link',
        o: 'warehouse',
        fetchFrom: 'productionOrderId.wipWarehouseId',
        when: [{ field: 'productionOrderId', truthy: true }]
      },
      {
        n: 'targetWarehouse',
        l: 'Target Warehouse (FG)',
        t: 'link',
        o: 'warehouse',
        fetchFrom: 'productionOrderId.finishedGoodsWarehouseId',
        when: [{ field: 'productionOrderId', truthy: true }]
      },

      {
        s: 'Progress',
        n: 'pendingQty',
        l: 'Pending qty',
        t: 'float',
        d: 0,
        when: [{ field: 'workOrderNumber', truthy: true }]
      },
      {
        n: 'scrapQuantity',
        l: 'Process Loss qty',
        t: 'float',
        d: 0,
        ro: true,
        when: [{ field: 'scrapQuantity', truthy: true }]
      },
      {
        n: 'completedQuantity',
        l: 'Total Completed qty',
        t: 'float',
        d: 0,
        ro: true,
        when: [
          { field: 'workOrderNumber', truthy: true },
          { field: 'isSubcontracted', equals: false }
        ]
      },
      {
        n: 'manufacturedQty',
        l: 'Manufactured Qty',
        t: 'float',
        d: 0,
        ro: true,
        when: [{ field: 'workOrderNumber', truthy: true }]
      },
      // Hidden: mixed Nos+KG sum is meaningless — line-level qty is the source of truth.
      {
        n: 'transferredQty',
        l: 'Transferred Raw Materials',
        t: 'float',
        d: 0,
        ro: true,
        hidden: true
      },
      {
        n: 'materialsIssueSummary',
        l: 'Materials issued',
        t: 'data',
        ro: true,
        hint: 'Per-line Transferred / Consumed qty is on the Raw Materials table (do not sum across different UOMs).',
        when: [{ field: 'items', truthy: true }]
      },

      // ── Raw Materials (auto from BOM / reservations — do not invent lines) ──
      {
        tab: 'Raw Materials',
        n: 'items',
        l: 'Items',
        t: 'table',
        hint: 'From Work Order BOM / issues. Issued qty is transferred. Actual consumed and actual damage are recorded separately and are not copied from expected damage. Qty is per line UOM — do not add Nos + KG.',
        rows: [
          { n: 'itemCode', l: 'Item Code', t: 'link', o: 'product', r: true },
          { n: 'itemName', l: 'Item Name', t: 'data', ro: true },
          { n: 'uom', l: 'UOM', t: 'data', ro: true, d: 'Nos' },
          { n: 'sourceWarehouse', l: 'Source Warehouse', t: 'link', o: 'warehouse' },
          { n: 'requiredQty', l: 'Required Qty', t: 'float', d: 0 },
          { n: 'normalQty', l: 'Normal Qty', t: 'float', d: 0, ro: true },
          { n: 'expectedDamageQty', l: 'Expected Damage', t: 'float', d: 0, ro: true },
          { n: 'transferredQty', l: 'Transferred Qty', t: 'float', d: 0, ro: true },
          { n: 'consumedQty', l: 'Actual Consumed', t: 'float', d: 0, ro: true },
          { n: 'damagedQty', l: 'Actual Damage', t: 'float', d: 0, ro: true }
        ]
      },
      {
        tab: 'Raw Materials',
        s: 'Quality Inspection',
        n: 'qualityInspectionTemplate',
        l: 'Quality Inspection Template',
        t: 'data',
        ro: true,
        hint: 'Copied from the BOM when Quality Inspection Required is set. Leave blank if the BOM does not require inspection.',
        when: [{ field: 'productionOrderId', truthy: true }]
      },
      {
        tab: 'Raw Materials',
        n: 'qualityInspection',
        l: 'Quality Inspection',
        t: 'data',
        ro: true,
        hint: 'Create / link a Quality Inspection after this Job Card is saved (when a template is set).',
        when: [
          { field: 'workOrderNumber', truthy: true },
          { field: 'qualityInspectionTemplate', truthy: true }
        ]
      },

      // ── Time logs ───────────────────────────────────────────────────
      {
        tab: 'Time logs',
        s: 'Scheduled Time',
        n: 'expectedStartDate',
        l: 'Expected Start Date',
        t: 'datetime'
      },
      {
        tab: 'Time logs',
        n: 'timeRequired',
        l: 'Expected Time Required (In Mins)',
        t: 'float',
        d: 0
      },
      { tab: 'Time logs', n: 'expectedEndDate', l: 'Expected End Date', t: 'datetime' },
      {
        tab: 'Time logs',
        n: 'scheduledTimeLogs',
        l: 'Scheduled Time Logs',
        t: 'table',
        ro: true,
        rows: [
          { n: 'fromTime', l: 'From Time', t: 'datetime' },
          { n: 'toTime', l: 'To Time', t: 'datetime' },
          { n: 'timeInMins', l: 'Time (In Mins)', t: 'float', d: 0 }
        ]
      },
      {
        tab: 'Time logs',
        s: 'Actual Time',
        n: 'startTime',
        l: 'Actual Start Date',
        t: 'datetime',
        ro: true,
        when: [{ field: 'startTime', truthy: true }]
      },
      {
        tab: 'Time logs',
        n: 'totalTimeInMins',
        l: 'Total Time in Mins',
        t: 'float',
        d: 0,
        ro: true,
        when: [{ field: 'totalTimeInMins', truthy: true }]
      },
      {
        tab: 'Time logs',
        n: 'endTime',
        l: 'Actual End Date',
        t: 'datetime',
        ro: true,
        when: [{ field: 'endTime', truthy: true }]
      },
      {
        tab: 'Time logs',
        n: 'timeLogs',
        l: 'Time Logs',
        t: 'table',
        rows: [
          { n: 'employee', l: 'Employee', t: 'link', o: 'employee' },
          { n: 'fromTime', l: 'From Time', t: 'datetime' },
          { n: 'toTime', l: 'To Time', t: 'datetime' },
          { n: 'timeInMins', l: 'Time In Mins', t: 'float', d: 0 },
          { n: 'completedQty', l: 'Completed Qty', t: 'float', d: 0 },
          { n: 'operation', l: 'Sub Operation', t: 'data' },
          { n: 'kind', l: 'Time Type', t: 'select', o: ['run', 'setup', 'idle', 'overtime'], d: 'run' }
        ]
      },
      {
        tab: 'Time logs',
        s: 'Actual Operation Cost',
        n: 'labourCost',
        l: 'Labour Cost',
        t: 'currency',
        d: 0,
        ro: true
      },
      { tab: 'Time logs', n: 'machineCost', l: 'Machine Cost', t: 'currency', d: 0, ro: true },
      {
        tab: 'Time logs',
        n: 'costCorrectionReason',
        l: 'Cost Correction Reason',
        t: 'data'
      },

      // ── Sub Operations ──────────────────────────────────────────────
      {
        tab: 'Sub Operations',
        n: 'subOperations',
        l: 'Sub Operations',
        t: 'table',
        ro: true,
        rows: [
          { n: 'subOperation', l: 'Operation', t: 'data' },
          { n: 'completedQty', l: 'Completed Qty', t: 'float', d: 0 },
          { n: 'completedTime', l: 'Completed Time', t: 'data' },
          { n: 'status', l: 'Status', t: 'data' }
        ]
      },

      // ── Secondary Items ─────────────────────────────────────────────
      {
        tab: 'Secondary Items',
        n: 'secondaryItems',
        l: 'Secondary Items',
        t: 'table',
        rows: [
          {
            n: 'secondaryItemType',
            l: 'Type',
            t: 'select',
            o: ['', 'By-product', 'Co-product', 'Scrap'],
            r: true
          },
          { n: 'itemCode', l: 'Secondary Item Code', t: 'link', o: 'product', r: true },
          { n: 'itemName', l: 'Secondary Item Name', t: 'data' },
          { n: 'stockQty', l: 'Qty', t: 'float', d: 0, r: true }
        ]
      },

      // ── Corrective Operation ────────────────────────────────────────
      {
        tab: 'Corrective Operation',
        n: 'forJobCard',
        l: 'For Job Card',
        t: 'link',
        o: 'job-card',
        ro: true,
        when: [{ field: 'isCorrectiveJobCard', equals: true }]
      },
      {
        tab: 'Corrective Operation',
        n: 'isCorrectiveJobCard',
        l: 'Is Corrective Job Card',
        t: 'bool',
        d: false,
        ro: true,
        when: [{ field: 'isCorrectiveJobCard', equals: true }]
      },
      {
        tab: 'Corrective Operation',
        n: 'hourRate',
        l: 'Hour Rate',
        t: 'currency',
        d: 0,
        when: [{ field: 'isCorrectiveJobCard', equals: true }]
      },
      {
        tab: 'Corrective Operation',
        n: 'forOperation',
        l: 'For Operation',
        t: 'data',
        when: [{ field: 'isCorrectiveJobCard', equals: true }]
      },

      // ── More Info ───────────────────────────────────────────────────
      {
        tab: 'More Info',
        n: 'requestedQty',
        l: 'Requested Qty',
        t: 'float',
        d: 0,
        ro: true,
        when: [{ field: 'isCorrectiveJobCard', equals: false }]
      },
      {
        tab: 'More Info',
        n: 'isSubcontracted',
        l: 'Is Subcontracted',
        t: 'bool',
        d: false,
        ro: true,
        when: [{ field: 'isCorrectiveJobCard', equals: false }]
      },
      { tab: 'More Info', n: 'project', l: 'Project', t: 'data' },
      { tab: 'More Info', n: 'notes', l: 'Remarks', t: 'longText' },
      {
        tab: 'More Info',
        s: 'Status and Reference',
        n: 'status',
        l: 'Status',
        t: 'select',
        o: [
          'Open',
          'Work In Progress',
          'Partially Transferred',
          'Material Transferred',
          'On Hold',
          'Submitted',
          'To Manufacture',
          'Cancelled',
          'Completed'
        ],
        d: 'Open',
        ro: true
      },
      { tab: 'More Info', n: 'operationRowId', l: 'Operation Row ID', t: 'int' },
      { tab: 'More Info', n: 'sequence', l: 'Sequence Id', t: 'int', d: 0, ro: true },

      // System
      { n: 'workOrderNumber', l: 'ID', t: 'data', ro: true, hidden: true },
      { n: 'trackSemiFinishedGoods', l: 'Produce Item per Operation', t: 'bool', d: false, hidden: true }
    ]
  },

  'production-plan': {
    model: 'manufacturingProductionPlan',
    doctype: 'Production Plan',
    workspace: 'manufacturing',
    section: 'Material Planning',
    available: false,
    titleField: 'name',
    numberField: 'name',
    numberPrefix: 'MFGPP',
    numberDocumentType: 'mfg-production-plan',
    statuses: ['Draft', 'Submitted', 'Not Started', 'In Process', 'Completed', 'Closed', 'Cancelled', 'Material Requested'],
    actions: [
      { key: 'submit', label: 'Submit', from: ['Draft'], to: 'Submitted', action: 'edit' },
      { key: 'cancel', label: 'Cancel', from: ['Draft', 'Submitted', 'Not Started', 'In Process'], to: 'Cancelled', action: 'edit' }
    ],
    columns: ['name', 'postingDate', 'status', 'getItemsFrom', 'totalPlannedQty'],
    search: ['name'],
    // Exact live ERPNext Production Plan form — single page, no extra tabs
    fields: [
      {
        n: 'namingSeries',
        l: 'Naming Series',
        t: 'select',
        o: ['MFG-PP-.YYYY.-'],
        d: 'MFG-PP-.YYYY.-',
        r: true
      },
      { n: 'companyId', l: 'Company', t: 'company', r: true },
      {
        n: 'getItemsFrom',
        l: 'Get Items From',
        t: 'select',
        o: ['', 'Sales Order', 'Material Request'],
        d: ''
      },
      { n: 'postingDate', l: 'Posting Date', t: 'date', r: true, d: 'today' },
      { n: 'reserveStock', l: 'Reserve Stock', t: 'bool', d: false },

      {
        s: 'Filters',
        n: 'itemCode',
        l: 'Item Code',
        t: 'link',
        o: 'product',
        when: [{ field: 'getItemsFrom', truthy: true }]
      },
      {
        n: 'customer',
        l: 'Customer',
        t: 'data',
        when: [{ field: 'getItemsFrom', equals: 'Sales Order' }]
      },
      {
        n: 'warehouse',
        l: 'Warehouse',
        t: 'data',
        when: [{ field: 'getItemsFrom', equals: 'Material Request' }]
      },
      {
        n: 'project',
        l: 'Project',
        t: 'data',
        when: [{ field: 'getItemsFrom', equals: 'Sales Order' }]
      },
      {
        n: 'salesOrderStatus',
        l: 'Sales Order Status',
        t: 'select',
        o: ['', 'To Deliver and Bill', 'To Bill', 'To Deliver'],
        when: [{ field: 'getItemsFrom', equals: 'Sales Order' }]
      },
      {
        n: 'fromDate',
        l: 'From Date',
        t: 'date',
        when: [{ field: 'getItemsFrom', truthy: true }]
      },
      {
        n: 'toDate',
        l: 'To Date',
        t: 'date',
        when: [{ field: 'getItemsFrom', truthy: true }]
      },
      {
        n: 'fromDeliveryDate',
        l: 'From Delivery Date',
        t: 'date',
        when: [{ field: 'getItemsFrom', equals: 'Sales Order' }]
      },
      {
        n: 'toDeliveryDate',
        l: 'To Delivery Date',
        t: 'date',
        when: [{ field: 'getItemsFrom', equals: 'Sales Order' }]
      },

      {
        s: 'Sales Orders',
        n: 'combineItems',
        l: 'Consolidate Sales Order Items',
        t: 'bool',
        d: false,
        when: [{ field: 'getItemsFrom', equals: 'Sales Order' }]
      },
      {
        n: 'salesOrders',
        l: 'Sales Orders',
        t: 'table',
        when: [{ field: 'getItemsFrom', equals: 'Sales Order' }],
        rows: [
          { n: 'salesOrder', l: 'Sales Order', t: 'data', r: true },
          { n: 'salesOrderDate', l: 'Date', t: 'date' },
          { n: 'customer', l: 'Customer', t: 'data' },
          { n: 'grandTotal', l: 'Grand Total', t: 'currency', d: 0 }
        ]
      },
      {
        s: 'Material Request Detail',
        n: 'materialRequests',
        l: 'Material Requests',
        t: 'table',
        when: [{ field: 'getItemsFrom', equals: 'Material Request' }],
        rows: [
          { n: 'materialRequest', l: 'Material Request', t: 'data', r: true },
          { n: 'materialRequestDate', l: 'Date', t: 'date' },
          { n: 'status', l: 'Status', t: 'data' }
        ]
      },

      {
        s: 'Select Items to Manufacture',
        n: 'poItems',
        l: 'Assembly Items',
        t: 'table',
        r: true,
        rows: [
          { n: 'itemCode', l: 'Item Code', t: 'link', o: 'product', r: true },
          { n: 'bomNo', l: 'BOM No', t: 'link', o: 'bom' },
          { n: 'plannedQty', l: 'Planned Qty', t: 'float', r: true, d: 0 },
          { n: 'stockUom', l: 'UOM', t: 'data', d: 'Nos' },
          { n: 'warehouse', l: 'Finished Goods Warehouse', t: 'data' },
          { n: 'plannedStartDate', l: 'Planned Start Date', t: 'datetime' }
        ]
      },

      {
        s: 'Sub Assembly Items',
        n: 'subAssemblyWarehouse',
        l: 'Sub Assembly Warehouse',
        t: 'data'
      },
      {
        n: 'skipAvailableSubAssemblyItem',
        l: 'Consider Projected Qty in Calculation',
        t: 'bool',
        d: true
      },
      {
        n: 'combineSubItems',
        l: 'Consolidate Sub Assembly Items',
        t: 'bool',
        d: false
      },
      {
        n: 'subAssemblyItems',
        l: 'Sub Assembly Items',
        t: 'table',
        rows: [
          { n: 'productionItem', l: 'Production Item', t: 'data' },
          { n: 'itemCode', l: 'Item Code', t: 'link', o: 'product', r: true },
          { n: 'bomNo', l: 'BOM No', t: 'link', o: 'bom' },
          { n: 'qty', l: 'Qty', t: 'float', d: 0 },
          { n: 'bomLevel', l: 'BOM Level', t: 'int', d: 1 },
          { n: 'scheduleDate', l: 'Schedule Date', t: 'datetime' },
          { n: 'warehouse', l: 'Warehouse', t: 'data' }
        ]
      },

      {
        s: 'For Raw Materials',
        n: 'includeNonStockItems',
        l: 'Include Non Stock Items',
        t: 'bool',
        d: true
      },
      {
        n: 'includeSubcontractedItems',
        l: 'Include Subcontracted Items',
        t: 'bool',
        d: true
      },
      {
        n: 'considerMinimumOrderQty',
        l: 'Consider Minimum Order Qty',
        t: 'bool',
        d: false
      },
      {
        n: 'includeSafetyStock',
        l: 'Include Safety Stock in Required Qty Calculation',
        t: 'bool',
        d: false
      },
      {
        n: 'ignoreExistingOrderedQty',
        l: 'Consider Projected Qty in Calculation (RM)',
        t: 'bool',
        d: true
      },
      {
        n: 'rawMaterialGroupWarehouse',
        l: 'Raw Material Group Warehouse',
        t: 'data'
      },
      { n: 'forWarehouse', l: 'For Warehouse', t: 'data' },
      {
        n: 'mrItems',
        l: 'Raw Materials',
        t: 'table',
        rows: [
          { n: 'itemCode', l: 'Item Code', t: 'link', o: 'product', r: true },
          { n: 'warehouse', l: 'Warehouse', t: 'data' },
          { n: 'requiredQty', l: 'Required Qty', t: 'float', d: 0 },
          { n: 'quantity', l: 'Qty to Order / Transfer', t: 'float', d: 0 },
          { n: 'uom', l: 'UOM', t: 'data', d: 'Nos' }
        ]
      },

      {
        s: 'Other Details',
        n: 'totalPlannedQty',
        l: 'Total Planned Qty',
        t: 'float',
        d: 0,
        ro: true
      },
      { n: 'totalProducedQty', l: 'Total Produced Qty', t: 'float', d: 0, ro: true },
      {
        n: 'status',
        l: 'Status',
        t: 'select',
        o: ['Draft', 'Submitted', 'Not Started', 'In Process', 'Completed', 'Closed', 'Cancelled', 'Material Requested'],
        d: 'Draft',
        ro: true
      },

      { n: 'name', l: 'Name', t: 'data', ro: true, hidden: true }
    ]
  },

  'master-production-schedule': {
    model: 'manufacturingMPS',
    doctype: 'Master Production Schedule',
    workspace: 'manufacturing',
    section: 'Material Planning',
    available: false,
    titleField: 'mpsNumber',
    numberField: 'mpsNumber',
    numberPrefix: 'MPS',
    numberDocumentType: 'mfg-mps',
    columns: ['mpsNumber', 'productName', 'week', 'year', 'plannedQuantity', 'status'],
    search: ['mpsNumber', 'productName'],
    fields: [
      { n: 'mpsNumber', l: 'Name', t: 'data', ro: true },
      { n: 'productId', l: 'Item', t: 'link', o: 'product', r: true },
      { n: 'productName', l: 'Item Name', t: 'data', ro: true },
      { n: 'week', l: 'Week', t: 'data', r: true },
      { n: 'month', l: 'Month', t: 'data' },
      { n: 'year', l: 'Year', t: 'int', r: true },
      { n: 'plannedQuantity', l: 'Planned Qty', t: 'float', d: 0 },
      { n: 'actualQuantity', l: 'Actual Qty', t: 'float', d: 0, ro: true },
      { n: 'status', l: 'Status', t: 'select', o: ['Planned', 'InProgress', 'Completed'], d: 'Planned' },
      { n: 'notes', l: 'Notes', t: 'longText' }
    ]
  },

  'downtime-entry': {
    model: 'manufacturingDowntimeEntry',
    doctype: 'Downtime Entry',
    workspace: 'manufacturing',
    section: 'Tools',
    titleField: 'name',
    numberField: 'name',
    numberPrefix: 'DT',
    numberDocumentType: 'mfg-downtime',
    columns: ['name', 'workstationId', 'fromTime', 'toTime', 'stopReason'],
    search: ['name', 'stopReason'],
    fields: [
      { n: 'name', l: 'ID', t: 'data', ro: true },
      { n: 'workstationId', l: 'Workstation', t: 'link', o: 'workstation', r: true },
      { n: 'operatorId', l: 'Operator', t: 'data' },
      { n: 'fromTime', l: 'From Time', t: 'datetime', r: true },
      { n: 'toTime', l: 'To Time', t: 'datetime', r: true },
      { n: 'stopReason', l: 'Stop Reason', t: 'data' },
      { n: 'remarks', l: 'Remarks', t: 'longText' }
    ]
  },

  'plant-floor': {
    model: 'manufacturingPlantFloor',
    doctype: 'Plant Floor',
    workspace: 'manufacturing',
    section: 'Setup',
    available: false,
    titleField: 'name',
    unique: ['name'],
    columns: ['name', 'warehouse', 'disabled'],
    search: ['name'],
    fields: [
      { n: 'name', l: 'Floor Name', t: 'data', r: true },
      { n: 'warehouse', l: 'Warehouse', t: 'data' },
      { n: 'disabled', l: 'Disabled', t: 'bool', d: false }
    ]
  },

  'manufacturing-settings': {
    model: 'manufacturingSetting',
    doctype: 'Manufacturing Settings',
    workspace: 'manufacturing',
    titleField: null,
    singleton: true,
    columns: ['companyId'],
    search: [],
    settingsJson: true,
    fields: [
      {
        s: 'Overproduction',
        n: 'overproductionPercentageForWorkOrder',
        l: 'Overproduction Percentage For Work Order',
        t: 'float',
        d: 0
      },
      {
        n: 'overproductionPercentageForSalesOrder',
        l: 'Overproduction Percentage For Sales Order',
        t: 'float',
        d: 0
      },
      {
        s: 'Capacity Planning',
        n: 'disableCapacityPlanning',
        l: 'Disable Capacity Planning',
        t: 'bool',
        d: false
      },
      { n: 'allowOvertime', l: 'Allow Overtime', t: 'bool', d: false },
      {
        s: 'Job Card',
        n: 'jobCardExcessTransfer',
        l: 'Allow Excess Material Transfer / Consumption',
        t: 'bool',
        d: false
      },
      {
        n: 'addCorrectiveOperationCostInFinishedGood',
        l: 'Add Corrective Operation Cost in Finished Good Valuation',
        t: 'bool',
        d: false
      },
      {
        s: 'Production Costing',
        n: 'overheadBasis',
        l: 'Factory Overhead Basis',
        t: 'select',
        o: ['none', 'labour_cost_percent', 'labour_hours', 'machine_cost_percent'],
        d: 'none'
      },
      { n: 'overheadRate', l: 'Factory Overhead Rate', t: 'float', d: 0 },
      { n: 'defaultLabourHourRate', l: 'Default Labour Hour Rate', t: 'currency', d: 0 },
      { n: 'monthlyLabourHours', l: 'Monthly Labour Hours For Salary Rate', t: 'float', d: 208 },
      {
        n: 'machineRateIncludesUtilities',
        l: 'Machine Rate Already Includes Electricity / Depreciation',
        t: 'bool',
        d: true
      }
    ]
  },

  'stock-entry': {
    model: 'manufacturingStockEntry',
    doctype: 'Stock Entry',
    workspace: 'manufacturing',
    available: false,
    titleField: 'name',
    numberField: 'name',
    numberPrefix: 'MATSTE',
    numberDocumentType: 'mfg-stock-entry',
    statuses: ['Draft', 'Submitted', 'Cancelled'],
    actions: [
      { key: 'submit', label: 'Submit', from: ['Draft'], to: 'Submitted', action: 'edit' },
      { key: 'cancel', label: 'Cancel', from: ['Draft', 'Submitted'], to: 'Cancelled', action: 'edit' }
    ],
    columns: ['name', 'purpose', 'postingDate', 'workOrderId', 'status'],
    search: ['name', 'purpose'],
    fields: [
      { n: 'name', l: 'ID', t: 'data', ro: true },
      {
        n: 'purpose',
        l: 'Purpose',
        t: 'select',
        o: [
          'Material Transfer for Manufacture',
          'Material Consumption for Manufacture',
          'Manufacture',
          'Material Transfer',
          'Material Issue'
        ],
        d: 'Material Transfer for Manufacture',
        r: true
      },
      { n: 'workOrderId', l: 'Work Order', t: 'link', o: 'work-order' },
      { n: 'bomId', l: 'BOM No', t: 'link', o: 'bom' },
      { n: 'postingDate', l: 'Posting Date', t: 'date', r: true, d: 'today' },
      { n: 'fromWarehouse', l: 'Source Warehouse', t: 'data' },
      { n: 'toWarehouse', l: 'Target Warehouse', t: 'data' },
      { n: 'fgCompletedQty', l: 'For Quantity', t: 'float', d: 0 },
      { n: 'status', l: 'Status', t: 'select', o: ['Draft', 'Submitted', 'Cancelled'], d: 'Draft', ro: true },
      {
        s: 'Items',
        n: 'items',
        l: 'Items',
        t: 'table',
        rows: [
          { n: 'itemCode', l: 'Item Code', t: 'data', r: true },
          { n: 'itemName', l: 'Item Name', t: 'data' },
          { n: 'qty', l: 'Qty', t: 'float', r: true, d: 1 },
          { n: 'uom', l: 'UOM', t: 'data', d: 'Nos' },
          { n: 'sWarehouse', l: 'Source Warehouse', t: 'data' },
          { n: 'tWarehouse', l: 'Target Warehouse', t: 'data' }
        ]
      },
      { n: 'remarks', l: 'Remarks', t: 'longText' }
    ]
  },

  'item-lead-time': {
    model: 'manufacturingItemLeadTime',
    doctype: 'Item Lead Time',
    workspace: 'manufacturing',
    section: 'Material Planning',
    available: false,
    titleField: 'name',
    numberField: 'name',
    numberPrefix: 'ILT',
    numberDocumentType: 'mfg-item-listing',
    columns: ['name', 'itemName', 'leadTimeDays', 'safetyStockDays'],
    search: ['name', 'itemName'],
    fields: [
      { n: 'name', l: 'ID', t: 'data', ro: true },
      { n: 'itemId', l: 'Item', t: 'link', o: 'product', r: true },
      { n: 'itemName', l: 'Item Name', t: 'data', ro: true },
      { n: 'leadTimeDays', l: 'Lead Time (Days)', t: 'float', d: 0, r: true },
      { n: 'safetyStockDays', l: 'Safety Stock Days', t: 'float', d: 0 },
      { n: 'notes', l: 'Notes', t: 'longText' }
    ]
  },

  'sales-forecast': {
    model: 'manufacturingSalesForecast',
    doctype: 'Sales Forecast',
    workspace: 'manufacturing',
    section: 'Material Planning',
    available: false,
    titleField: 'name',
    numberField: 'name',
    numberPrefix: 'SF',
    numberDocumentType: 'mfg-shop-floor',
    statuses: ['Draft', 'Submitted', 'Cancelled'],
    actions: [
      { key: 'submit', label: 'Submit', from: ['Draft'], to: 'Submitted', action: 'edit' },
      { key: 'cancel', label: 'Cancel', from: ['Draft', 'Submitted'], to: 'Cancelled', action: 'edit' }
    ],
    columns: ['name', 'fromDate', 'toDate', 'status'],
    search: ['name'],
    fields: [
      { n: 'name', l: 'Name', t: 'data', ro: true },
      { n: 'fromDate', l: 'From Date', t: 'date', r: true },
      { n: 'toDate', l: 'To Date', t: 'date', r: true },
      { n: 'status', l: 'Status', t: 'select', o: ['Draft', 'Submitted', 'Cancelled'], d: 'Draft', ro: true },
      {
        s: 'Items',
        n: 'items',
        l: 'Forecast Items',
        t: 'table',
        rows: [
          { n: 'itemCode', l: 'Item Code', t: 'data', r: true },
          { n: 'itemName', l: 'Item Name', t: 'data' },
          { n: 'forecastQty', l: 'Forecast Qty', t: 'float', d: 0 },
          { n: 'actualQty', l: 'Actual Qty', t: 'float', d: 0 }
        ]
      },
      { n: 'notes', l: 'Notes', t: 'longText' }
    ]
  },

  'bom-creator': {
    model: 'manufacturingBomCreator',
    doctype: 'BOM Creator',
    workspace: 'manufacturing',
    section: 'Tools',
    available: false,
    titleField: 'name',
    numberField: 'name',
    numberPrefix: 'BOMC',
    numberDocumentType: 'mfg-bom-creator',
    statuses: ['Draft', 'Submitted', 'Completed', 'Cancelled'],
    actions: [
      { key: 'submit', label: 'Submit', from: ['Draft'], to: 'Submitted', action: 'edit' },
      { key: 'complete', label: 'Create BOM', from: ['Submitted'], to: 'Completed', action: 'edit' },
      { key: 'cancel', label: 'Cancel', from: ['Draft', 'Submitted'], to: 'Cancelled', action: 'edit' }
    ],
    columns: ['name', 'designName', 'itemName', 'qty', 'status'],
    search: ['name', 'designName', 'itemName'],
    fields: [
      { n: 'name', l: 'ID', t: 'data', ro: true },
      { n: 'designName', l: 'Design Name', t: 'data' },
      { n: 'itemId', l: 'Finished Good', t: 'link', o: 'product', r: true },
      { n: 'itemName', l: 'Item Name', t: 'data', ro: true },
      { n: 'qty', l: 'Qty', t: 'float', d: 1, r: true },
      { n: 'routingId', l: 'Routing', t: 'link', o: 'routing' },
      { n: 'status', l: 'Status', t: 'select', o: ['Draft', 'Submitted', 'Completed', 'Cancelled'], d: 'Draft', ro: true },
      {
        s: 'Items',
        n: 'items',
        l: 'Raw Materials',
        t: 'table',
        rows: [
          { n: 'itemCode', l: 'Item Code', t: 'data', r: true },
          { n: 'itemName', l: 'Item Name', t: 'data' },
          { n: 'qty', l: 'Qty', t: 'float', d: 1 },
          { n: 'uom', l: 'UOM', t: 'data', d: 'Nos' }
        ]
      },
      {
        s: 'Operations',
        n: 'operations',
        l: 'Operations',
        t: 'table',
        rows: [
          { n: 'operation', l: 'Operation', t: 'data', r: true },
          { n: 'workstation', l: 'Workstation', t: 'data' },
          { n: 'timeInMins', l: 'Time (Mins)', t: 'float', d: 0 }
        ]
      },
      { n: 'remarks', l: 'Remarks', t: 'longText' }
    ]
  },

  'quality-inspection': {
    model: 'manufacturingQualityInspection',
    doctype: 'Quality Inspection',
    workspace: 'manufacturing',
    titleField: 'inspectionNumber',
    numberField: 'inspectionNumber',
    numberPrefix: 'QI',
    numberDocumentType: 'mfg-quality-inspection',
    columns: ['inspectionNumber', 'productionOrderId', 'productName', 'inspectionType', 'result', 'inspectionDate'],
    search: ['inspectionNumber', 'productName', 'operationName'],
    fields: [
      { n: 'inspectionNumber', l: 'ID', t: 'data', ro: true },
      {
        n: 'productionOrderId',
        l: 'Work Order',
        t: 'link',
        o: 'work-order',
        r: true
      },
      { n: 'workOrderId', l: 'Job Card', t: 'link', o: 'job-card' },
      { n: 'productId', l: 'Item', t: 'link', o: 'product', r: true },
      {
        n: 'productName',
        l: 'Item Name',
        t: 'data',
        ro: true,
        fetchFrom: 'productId.name'
      },
      { n: 'operationName', l: 'Operation', t: 'data' },
      {
        n: 'inspectionDate',
        l: 'Inspection Date',
        t: 'date',
        d: 'today',
        r: true
      },
      {
        n: 'inspectionType',
        l: 'Inspection Type',
        t: 'select',
        o: ['Incoming', 'InProcess', 'Final'],
        d: 'Final',
        r: true
      },
      {
        n: 'result',
        l: 'Result',
        t: 'select',
        o: ['Pending', 'Passed', 'Failed', 'Rework', 'Scrap'],
        d: 'Pending',
        r: true
      },
      { n: 'notes', l: 'Notes', t: 'longText' }
    ]
  },

  'bom-update-tool': {
    model: 'manufacturingBomUpdateTool',
    doctype: 'BOM Update Tool',
    workspace: 'manufacturing',
    section: 'Tools',
    available: false,
    titleField: 'name',
    numberField: 'name',
    numberPrefix: 'BOMUT',
    numberDocumentType: 'mfg-bom-update-tool',
    statuses: ['Draft', 'Completed'],
    actions: [{ key: 'complete', label: 'Update', from: ['Draft'], to: 'Completed', action: 'edit' }],
    columns: ['name', 'currentBomId', 'newBomId', 'replaceBom', 'status'],
    search: ['name'],
    fields: [
      { n: 'name', l: 'ID', t: 'data', ro: true },
      { n: 'currentBomId', l: 'Current BOM', t: 'link', o: 'bom', r: true },
      { n: 'newBomId', l: 'New BOM', t: 'link', o: 'bom', r: true },
      { n: 'replaceBom', l: 'Replace BOM', t: 'bool', d: false },
      { n: 'status', l: 'Status', t: 'select', o: ['Draft', 'Completed'], d: 'Draft', ro: true },
      { n: 'notes', l: 'Notes', t: 'longText' }
    ]
  }
};

module.exports = { registry };
