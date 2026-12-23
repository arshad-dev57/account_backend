'use strict';

/**
 * Manufacturing sidebar reports — company-scoped production data.
 */

const prisma = require('../prisma/client');
const workflow = require('../utils/manufacturingWorkflow');

function badRequest(message) {
  const error = new Error(message);
  error.status = 400;
  return error;
}

function range(query, fallbackDays = 30) {
  // Inclusive calendar days: from = start of day, to = end of day (UTC).
  const from = query.from ? new Date(`${String(query.from).slice(0, 10)}T00:00:00.000Z`) : null;
  const to = query.to ? new Date(`${String(query.to).slice(0, 10)}T23:59:59.999Z`) : null;
  if (to && Number.isNaN(to.getTime())) throw badRequest('Invalid "to" date');
  if (from && Number.isNaN(from.getTime())) throw badRequest('Invalid "from" date');
  if (from && to && from > to) throw badRequest('Start date must be before end date');
  const end = to || new Date();
  if (!to && !from) {
    const start = new Date(end);
    start.setUTCDate(start.getUTCDate() - fallbackDays);
    return { from: start, to: end };
  }
  return { from: from || end, to: end };
}

function dateFilters() {
  return [
    { key: 'from', label: 'From Date', type: 'date' },
    { key: 'to', label: 'To Date', type: 'date' }
  ];
}

async function labelSalesOrders(companyId, refs) {
  const ids = [...new Set((refs || []).map((id) => String(id || '')).filter(Boolean))];
  if (!ids.length) return new Map();
  const orders = await prisma.order.findMany({
    where: { companyId, id: { in: ids } },
    select: { id: true, orderNumber: true, customerName: true }
  });
  return new Map(
    orders.map((order) => [
      order.id,
      order.customerName ? `${order.orderNumber} · ${order.customerName}` : order.orderNumber
    ])
  );
}

function money(value) {
  return Math.round(Number(value || 0) * 100) / 100;
}

function salesOrderLabel(ref, labels) {
  if (!ref) return '';
  return labels.get(String(ref)) || String(ref);
}

function pack(report, doctype, columns, filterDefs, query, rows, dateBasis, pagination) {
  const { from, to } = range(query);
  return {
    report,
    doctype,
    columns,
    filterDefs: filterDefs || dateFilters(),
    filters: {
      available: ['date'],
      values: query,
      date: Boolean(dateBasis),
      dateBasis: dateBasis || '',
      from: from.toISOString().slice(0, 10),
      to: to.toISOString().slice(0, 10),
      employeeId: null,
      department: null
    },
    total: pagination?.total ?? rows.length,
    limit: pagination?.limit ?? rows.length,
    offset: pagination?.offset ?? 0,
    rows
  };
}

function pageParams(query, fallbackLimit = 25) {
  const exportAll = String(query?.export || '') === '1';
  const limit = exportAll
    ? Math.min(Math.max(Number(query.limit) || 2000, 1), 2000)
    : Math.min(Math.max(Number(query.limit) || fallbackLimit, 1), 200);
  const offset = exportAll ? 0 : Math.max(Number(query.offset) || 0, 0);
  return { limit, offset, exportAll };
}

async function salesOrderFilter(companyId, query) {
  const salesOrderQuery = String(query.salesOrder || '').trim();
  const customerQuery = String(query.customer || '').trim();
  if (!salesOrderQuery && !customerQuery) return null;
  const orders = await prisma.order.findMany({
    where: {
      companyId,
      ...(salesOrderQuery ? { orderNumber: { contains: salesOrderQuery, mode: 'insensitive' } } : {}),
      ...(customerQuery ? { customerName: { contains: customerQuery, mode: 'insensitive' } } : {})
    },
    select: { id: true, orderNumber: true }
  });
  const ids = orders.map((order) => order.id);
  const numbers = orders.map((order) => order.orderNumber);
  const or = [];
  if (ids.length) or.push({ salesOrderReference: { in: ids } });
  if (numbers.length) or.push({ salesOrderReference: { in: numbers } });
  if (salesOrderQuery) or.push({ salesOrderReference: { contains: salesOrderQuery, mode: 'insensitive' } });
  return or.length ? { OR: or } : { id: '__none__' };
}

function contains(query, key) {
  const value = String(query?.[key] || '').trim();
  return value ? { contains: value, mode: 'insensitive' } : null;
}

function reportedGoodQty(order) {
  const cards = (order.workOrders || []).filter((card) => card.status !== 'Cancelled');
  const withOutput = cards
    .filter((card) => Number(card.completedQuantity || 0) > 0)
    .sort((a, b) => Number(a.sequence || 0) - Number(b.sequence || 0));
  const last = withOutput[withOutput.length - 1];
  return Math.max(Number(order.producedQuantity || 0), last ? Number(last.completedQuantity || 0) : 0);
}

const WO_STATUS_OPTIONS = [
  '',
  'Draft',
  'Planned',
  'Released',
  'In Progress',
  'Paused',
  'Completed',
  'Closed',
  'Cancelled'
].map((value) => ({ value, label: value || 'All' }));

function workOrderSummaryFilters() {
  return [
    { key: 'from', label: 'Planned start from', type: 'date' },
    { key: 'to', label: 'Planned start to', type: 'date' },
    { key: 'status', label: 'Status', type: 'select', options: WO_STATUS_OPTIONS },
    { key: 'workOrder', label: 'Work Order', type: 'data' },
    { key: 'item', label: 'Item', type: 'data' },
    { key: 'salesOrder', label: 'Sales Order', type: 'data' },
    { key: 'customer', label: 'Customer', type: 'data' }
  ];
}

const OPEN_STATUSES = ['Draft', 'Not Started', 'Planned', 'Released'];
const WIP_STATUSES = ['In Process', 'In Progress', 'Paused', 'Stopped'];
const DONE_STATUSES = ['Completed', 'Closed'];

const reports = {
  'work-order-summary': {
    doctype: 'Work Order Summary',
    dateBasis: 'Planned start date',
    filterDefs: workOrderSummaryFilters(),
    columns: [
      { key: 'orderNumber', label: 'Work Order' },
      { key: 'salesOrder', label: 'Sales Order' },
      { key: 'productName', label: 'Item' },
      { key: 'plannedQuantity', label: 'Qty To Manufacture', type: 'number' },
      { key: 'producedQuantity', label: 'Manufactured Qty', type: 'number' },
      { key: 'status', label: 'Status' },
      { key: 'startDate', label: 'Planned Start', type: 'date' },
      { key: 'dueDate', label: 'Planned End', type: 'date' }
    ],
    async build(companyId, query) {
      const { from, to } = range(query);
      const where = {
        companyId,
        startDate: { gte: from, lte: to }
      };
      const status = String(query.status || '');
      if (WO_STATUS_OPTIONS.some((option) => option.value && option.value === status)) {
        where.status = status;
      }
      const workOrder = contains(query, 'workOrder');
      const item = contains(query, 'item');
      if (workOrder) where.orderNumber = workOrder;
      if (item) where.productName = item;
      const rows = await prisma.manufacturingProductionOrder.findMany({
        where,
        include: {
          workOrders: { select: { completedQuantity: true, status: true, sequence: true } }
        },
        orderBy: { startDate: 'asc' },
        take: 500
      });
      const labels = await labelSalesOrders(companyId, rows.map((r) => r.salesOrderReference));
      const salesOrderQuery = String(query.salesOrder || '').trim().toLowerCase();
      const customerQuery = String(query.customer || '').trim().toLowerCase();
      return rows.map((r) => ({
        orderNumber: r.orderNumber,
        salesOrder: salesOrderLabel(r.salesOrderReference, labels),
        productName: r.productName,
        plannedQuantity: r.plannedQuantity,
        producedQuantity: reportedGoodQty(r),
        status: r.status,
        startDate: r.startDate,
        dueDate: r.dueDate
      })).filter((row) => {
        if (salesOrderQuery && !String(row.salesOrder).toLowerCase().includes(salesOrderQuery)) return false;
        if (customerQuery && !String(row.salesOrder).toLowerCase().includes(customerQuery)) return false;
        return true;
      });
    }
  },

  'open-work-orders': {
    doctype: 'Open Work Orders',
    filterDefs: [],
    columns: [
      { key: 'orderNumber', label: 'Work Order' },
      { key: 'salesOrder', label: 'Sales Order' },
      { key: 'productName', label: 'Item' },
      { key: 'plannedQuantity', label: 'Qty', type: 'number' },
      { key: 'status', label: 'Status' },
      { key: 'startDate', label: 'Planned Start', type: 'date' }
    ],
    async build(companyId) {
      const rows = await prisma.manufacturingProductionOrder.findMany({
        where: { companyId, status: { in: OPEN_STATUSES } },
        orderBy: { startDate: 'asc' },
        take: 500,
        select: {
          orderNumber: true,
          salesOrderReference: true,
          productName: true,
          plannedQuantity: true,
          status: true,
          startDate: true
        }
      });
      const labels = await labelSalesOrders(companyId, rows.map((r) => r.salesOrderReference));
      return rows.map((r) => ({
        orderNumber: r.orderNumber,
        salesOrder: salesOrderLabel(r.salesOrderReference, labels),
        productName: r.productName,
        plannedQuantity: r.plannedQuantity,
        status: r.status,
        startDate: r.startDate
      }));
    }
  },

  'work-orders-in-progress': {
    doctype: 'Work Orders in Progress',
    filterDefs: [],
    columns: [
      { key: 'orderNumber', label: 'Work Order' },
      { key: 'salesOrder', label: 'Sales Order' },
      { key: 'productName', label: 'Item' },
      { key: 'plannedQuantity', label: 'Qty', type: 'number' },
      { key: 'producedQuantity', label: 'Produced', type: 'number' },
      { key: 'status', label: 'Status' }
    ],
    async build(companyId) {
      const rows = await prisma.manufacturingProductionOrder.findMany({
        where: { companyId, status: { in: WIP_STATUSES } },
        orderBy: { updatedAt: 'desc' },
        take: 500,
        select: {
          orderNumber: true,
          salesOrderReference: true,
          productName: true,
          plannedQuantity: true,
          producedQuantity: true,
          status: true
        }
      });
      const labels = await labelSalesOrders(companyId, rows.map((r) => r.salesOrderReference));
      return rows.map((r) => ({
        orderNumber: r.orderNumber,
        salesOrder: salesOrderLabel(r.salesOrderReference, labels),
        productName: r.productName,
        plannedQuantity: r.plannedQuantity,
        producedQuantity: r.producedQuantity,
        status: r.status
      }));
    }
  },

  'completed-work-orders': {
    doctype: 'Completed Work Orders',
    filterDefs: dateFilters(),
    columns: [
      { key: 'orderNumber', label: 'Work Order' },
      { key: 'salesOrder', label: 'Sales Order' },
      { key: 'productName', label: 'Item' },
      { key: 'plannedQuantity', label: 'Qty', type: 'number' },
      { key: 'producedQuantity', label: 'Produced', type: 'number' },
      { key: 'actualEndDate', label: 'Completed On', type: 'date' }
    ],
    async build(companyId, query) {
      const { from, to } = range(query, 90);
      const rows = await prisma.manufacturingProductionOrder.findMany({
        where: {
          companyId,
          status: { in: DONE_STATUSES },
          OR: [{ actualEndDate: { gte: from, lte: to } }, { updatedAt: { gte: from, lte: to } }]
        },
        orderBy: { updatedAt: 'desc' },
        take: 500,
        select: {
          orderNumber: true,
          salesOrderReference: true,
          productName: true,
          plannedQuantity: true,
          producedQuantity: true,
          actualEndDate: true
        }
      });
      const labels = await labelSalesOrders(companyId, rows.map((r) => r.salesOrderReference));
      return rows.map((r) => ({
        orderNumber: r.orderNumber,
        salesOrder: salesOrderLabel(r.salesOrderReference, labels),
        productName: r.productName,
        plannedQuantity: r.plannedQuantity,
        producedQuantity: r.producedQuantity,
        actualEndDate: r.actualEndDate
      }));
    }
  },

  'job-card-summary': {
    doctype: 'Job Card Summary',
    dateBasis: 'Job card created date',
    filterDefs: [
      { key: 'from', label: 'Created from', type: 'date' },
      { key: 'to', label: 'Created to', type: 'date' }
    ],
    columns: [
      { key: 'workOrderNumber', label: 'Job Card' },
      { key: 'productionOrder', label: 'Work Order' },
      { key: 'salesOrder', label: 'Sales Order' },
      { key: 'operationName', label: 'Operation' },
      { key: 'plannedQuantity', label: 'For Qty', type: 'number' },
      { key: 'completedQuantity', label: 'Completed', type: 'number' },
      { key: 'status', label: 'Status' },
      { key: 'workCenterId', label: 'Workstation' }
    ],
    async build(companyId, query) {
      const { from, to } = range(query);
      const rows = await prisma.manufacturingWorkOrder.findMany({
        where: { companyId, createdAt: { gte: from, lte: to } },
        include: {
          workCenter: { select: { name: true } },
          productionOrder: { select: { orderNumber: true, salesOrderReference: true, status: true } }
        },
        orderBy: { createdAt: 'desc' },
        take: 500
      });
      const labels = await labelSalesOrders(
        companyId,
        rows.map((r) => r.productionOrder?.salesOrderReference)
      );
      return rows.map((r) => {
        const parentCancelled = r.productionOrder?.status === 'Cancelled';
        const planned = Number(r.plannedQuantity || 0);
        const completed = Number(r.completedQuantity || 0);
        const status = parentCancelled ? 'Cancelled' : r.status;
        const completedQuantity =
          !parentCancelled && ['Completed', 'Closed'].includes(String(r.status)) && completed <= 0 && planned > 0
            ? planned
            : completed;
        return {
          workOrderNumber: r.workOrderNumber,
          productionOrder: r.productionOrder?.orderNumber || '',
          salesOrder: salesOrderLabel(r.productionOrder?.salesOrderReference, labels),
          operationName: r.operationName,
          plannedQuantity: planned,
          completedQuantity,
          status,
          workCenterId: r.workCenter?.name || r.workCenterId
        };
      });
    }
  },

  'downtime-analysis': {
    doctype: 'Downtime Analysis',
    dateBasis: 'Downtime start',
    filterDefs: dateFilters(),
    columns: [
      { key: 'name', label: 'ID' },
      { key: 'workstation', label: 'Workstation' },
      { key: 'fromTime', label: 'From', type: 'date' },
      { key: 'toTime', label: 'To', type: 'date' },
      { key: 'minutes', label: 'Minutes', type: 'number' },
      { key: 'stopReason', label: 'Stop Reason' }
    ],
    async build(companyId, query) {
      const { from, to } = range(query, 90);
      const rows = await prisma.manufacturingDowntimeEntry.findMany({
        where: { companyId, fromTime: { gte: from, lte: to } },
        include: { workstation: { select: { name: true } } },
        orderBy: { fromTime: 'desc' },
        take: 500
      });
      return rows.map((r) => ({
        name: r.name,
        workstation: r.workstation?.name || r.workstationId,
        fromTime: r.fromTime,
        toTime: r.toTime,
        minutes: Math.max(0, (new Date(r.toTime) - new Date(r.fromTime)) / 60000),
        stopReason: r.stopReason || ''
      }));
    }
  },

  'bom-operations-time': {
    doctype: 'BOM Operations Time',
    filterDefs: [],
    columns: [
      { key: 'routingNumber', label: 'Routing' },
      { key: 'productName', label: 'Item' },
      { key: 'operationName', label: 'Operation' },
      { key: 'setupTime', label: 'Setup Time', type: 'number' },
      { key: 'runTime', label: 'Operating Time', type: 'number' },
      { key: 'workstation', label: 'Workstation' }
    ],
    async build(companyId) {
      const routings = await prisma.manufacturingRouting.findMany({
        where: { companyId, status: { in: ['Active', 'Draft'] } },
        include: {
          operations: {
            include: { workCenter: { select: { name: true } } },
            orderBy: { sequence: 'asc' }
          }
        },
        take: 200
      });
      const rows = [];
      for (const routing of routings) {
        for (const op of routing.operations) {
          rows.push({
            routingNumber: routing.routingNumber,
            productName: routing.productName,
            operationName: op.operationName,
            setupTime: op.setupTime,
            runTime: op.runTime,
            workstation: op.workCenter?.name || op.workCenterId
          });
        }
      }
      return rows;
    }
  },

  'production-analytics': {
    doctype: 'Production Analytics',
    dateBasis: 'Work order created date',
    filterDefs: dateFilters(),
    columns: [
      { key: 'status', label: 'Status' },
      { key: 'count', label: 'Work Orders', type: 'number' },
      { key: 'plannedQty', label: 'Planned Qty', type: 'number' },
      { key: 'producedQty', label: 'Produced Qty', type: 'number' }
    ],
    async build(companyId, query) {
      const { from, to } = range(query, 90);
      const rows = await prisma.manufacturingProductionOrder.findMany({
        where: { companyId, createdAt: { gte: from, lte: to } },
        select: { status: true, plannedQuantity: true, producedQuantity: true }
      });
      const map = new Map();
      for (const row of rows) {
        const cur = map.get(row.status) || { status: row.status, count: 0, plannedQty: 0, producedQty: 0 };
        cur.count += 1;
        cur.plannedQty += Number(row.plannedQuantity) || 0;
        cur.producedQty += Number(row.producedQuantity) || 0;
        map.set(row.status, cur);
      }
      return [...map.values()];
    }
  },

  'production-planning-report': {
    doctype: 'Production Planning Report',
    filterDefs: dateFilters(),
    columns: [
      { key: 'name', label: 'Production Plan' },
      { key: 'postingDate', label: 'Posting Date', type: 'date' },
      { key: 'status', label: 'Status' },
      { key: 'getItemsFrom', label: 'Get Items From' }
    ],
    async build(companyId, query) {
      const { from, to } = range(query, 90);
      return prisma.manufacturingProductionPlan.findMany({
        where: { companyId, postingDate: { gte: from, lte: to } },
        orderBy: { postingDate: 'desc' },
        take: 500,
        select: { name: true, postingDate: true, status: true, getItemsFrom: true }
      });
    }
  },

  'work-order-consumed-materials': {
    doctype: 'Work Order Consumed Materials',
    dateBasis: 'Material issue date',
    filterDefs: [
      { key: 'from', label: 'Issue date from', type: 'date' },
      { key: 'to', label: 'Issue date to', type: 'date' }
    ],
    columns: [
      { key: 'orderNumber', label: 'Work Order' },
      { key: 'componentName', label: 'Item' },
      { key: 'plannedNormal', label: 'Planned normal', type: 'number' },
      { key: 'expectedDamage', label: 'Expected damage', type: 'number' },
      { key: 'issuedQuantity', label: 'Issued', type: 'number' },
      { key: 'returnedQuantity', label: 'Returned', type: 'number' },
      { key: 'actualNormal', label: 'Actual normal', type: 'number' },
      { key: 'actualDamage', label: 'Actual damage', type: 'number' },
      { key: 'damageVariance', label: 'Damage variance', type: 'number' },
      { key: 'netConsumed', label: 'Net issued', type: 'number' },
      { key: 'unitOfMeasure', label: 'UOM' },
      { key: 'consumptionDate', label: 'Issue date', type: 'date' }
    ],
    async build(companyId, query) {
      const { from, to } = range(query, 90);
      const issues = await prisma.manufacturingMaterialIssue.findMany({
        where: {
          companyId,
          issueDate: { gte: from, lte: to },
          productionOrder: { status: { not: 'Cancelled' } }
        },
        include: {
          productionOrder: {
            select: {
              orderNumber: true,
              status: true,
              materialReservations: {
                select: {
                  componentId: true,
                  normalQuantity: true,
                  expectedDamageQuantity: true,
                  requiredQuantity: true,
                  actualConsumedQuantity: true,
                  actualDamagedQuantity: true,
                  usageRecorded: true
                }
              }
            }
          }
        },
        orderBy: { issueDate: 'desc' },
        take: 500
      });
      const grouped = new Map();
      for (const issue of issues) {
        const key = `${issue.productionOrderId}|${issue.componentId}|${issue.unitOfMeasure || ''}`;
        const reservation = (issue.productionOrder?.materialReservations || []).find(
          (r) => r.componentId === issue.componentId
        );
        const breakdown = workflow.reservationBreakdown(reservation || {});
        const row = grouped.get(key) || {
          orderNumber: issue.productionOrder?.orderNumber || '',
          componentName: issue.componentName || '',
          plannedNormal: breakdown.normalQuantity,
          expectedDamage: breakdown.expectedDamageQuantity,
          actualNormal: breakdown.usageRecorded ? breakdown.actualConsumedQuantity : 0,
          actualDamage: breakdown.usageRecorded ? breakdown.actualDamagedQuantity : 0,
          damageVariance: breakdown.usageRecorded ? breakdown.actualDamageVariance : null,
          issuedQuantity: 0,
          returnedQuantity: 0,
          unitOfMeasure: issue.unitOfMeasure || '',
          consumptionDate: issue.issueDate
        };
        const qty = Number(issue.issuedQuantity || 0);
        if (String(issue.status) === 'Returned') row.returnedQuantity += qty;
        else row.issuedQuantity += qty;
        if (issue.issueDate && (!row.consumptionDate || issue.issueDate > row.consumptionDate)) {
          row.consumptionDate = issue.issueDate;
        }
        grouped.set(key, row);
      }
      return [...grouped.values()].map((row) => ({
        ...row,
        netConsumed: Math.max(0, row.issuedQuantity - row.returnedQuantity)
      }));
    }
  },

  'work-order-material-damage': {
    doctype: 'Work Order Material Damage',
    dateBasis: 'Work Order start date',
    filterDefs: workOrderSummaryFilters(),
    columns: [
      { key: 'orderNumber', label: 'Work Order' },
      { key: 'productName', label: 'Finished item' },
      { key: 'componentName', label: 'Component' },
      { key: 'plannedNormal', label: 'Planned normal', type: 'number' },
      { key: 'expectedDamage', label: 'Expected damage', type: 'number' },
      { key: 'actualNormal', label: 'Actual normal', type: 'number' },
      { key: 'actualDamage', label: 'Actual damage', type: 'number' },
      { key: 'damageVariance', label: 'Damage variance', type: 'number' },
      { key: 'unitOfMeasure', label: 'UOM' },
      { key: 'status', label: 'Status' }
    ],
    async build(companyId, query) {
      const { from, to } = range(query);
      const where = { companyId, startDate: { gte: from, lte: to }, status: { not: 'Cancelled' } };
      const workOrder = contains(query, 'workOrder');
      const item = contains(query, 'item');
      if (workOrder) where.orderNumber = workOrder;
      if (item) where.productName = item;
      const orders = await prisma.manufacturingProductionOrder.findMany({
        where,
        include: {
          materialReservations: true,
          bom: { include: { components: true } }
        },
        orderBy: { startDate: 'desc' },
        take: 300
      });
      const rows = [];
      for (const order of orders) {
        const bomQty = Number(order.bom?.quantity || 1) || 1;
        const reservations = order.materialReservations || [];
        const source = reservations.length
          ? reservations
          : (order.bom?.components || []).map((c) => {
              const req = workflow.componentRequirement(c, order.plannedQuantity, bomQty);
              return {
                componentId: c.componentId,
                componentName: c.componentName,
                requiredQuantity: req.totalQuantity,
                normalQuantity: req.normalQuantity,
                expectedDamageQuantity: req.expectedDamageQuantity,
                actualConsumedQuantity: 0,
                actualDamagedQuantity: 0,
                usageRecorded: false
              };
            });
        for (const reservation of source) {
          const component = (order.bom?.components || []).find((c) => c.componentId === reservation.componentId);
          const breakdown = workflow.reservationBreakdown(
            reservation,
            component,
            order.plannedQuantity,
            bomQty
          );
          rows.push({
            orderNumber: order.orderNumber,
            productName: order.productName,
            componentName: reservation.componentName,
            plannedNormal: breakdown.normalQuantity,
            expectedDamage: breakdown.expectedDamageQuantity,
            actualNormal: breakdown.usageRecorded ? breakdown.actualConsumedQuantity : 0,
            actualDamage: breakdown.usageRecorded ? breakdown.actualDamagedQuantity : 0,
            damageVariance: breakdown.usageRecorded ? breakdown.actualDamageVariance : null,
            unitOfMeasure: component?.unitOfMeasure || '',
            status: order.status
          });
        }
      }
      return rows;
    }
  },

  'quality-inspection-summary': {
    doctype: 'Quality Inspection Summary',
    filterDefs: dateFilters(),
    columns: [
      { key: 'inspectionNumber', label: 'Inspection' },
      { key: 'productName', label: 'Item' },
      { key: 'result', label: 'Result' },
      { key: 'inspectionDate', label: 'Date', type: 'date' }
    ],
    async build(companyId, query) {
      const { from, to } = range(query, 90);
      try {
        return await prisma.manufacturingQualityInspection.findMany({
          where: { companyId, createdAt: { gte: from, lte: to } },
          orderBy: { createdAt: 'desc' },
          take: 500,
          select: {
            inspectionNumber: true,
            productName: true,
            result: true,
            inspectionDate: true
          }
        });
      } catch {
        return [];
      }
    }
  },

  'sales-order-production-status': {
    doctype: 'Sales Order Production Status',
    dateBasis: 'Sales order date',
    filterDefs: [
      { key: 'from', label: 'Order date from', type: 'date' },
      { key: 'to', label: 'Order date to', type: 'date' },
      { key: 'salesOrder', label: 'Sales Order', type: 'data' },
      { key: 'customer', label: 'Customer', type: 'data' }
    ],
    columns: [
      { key: 'customerName', label: 'Customer' },
      { key: 'salesOrder', label: 'Sales Order' },
      { key: 'item', label: 'Item' },
      { key: 'orderedQty', label: 'Ordered Qty', type: 'number' },
      { key: 'completedQty', label: 'Completed Qty', type: 'number' },
      { key: 'expectedDelivery', label: 'Expected Delivery', type: 'date' },
      { key: 'status', label: 'Status' },
      { key: 'dispatch', label: 'Dispatch' }
    ],
    async build(companyId, query) {
      const { from, to } = range(query);
      const where = {
        companyId,
        orderType: 'Sales Order',
        isDeleted: false,
        orderDate: { gte: from, lte: to }
      };
      const customer = contains(query, 'customer');
      const salesOrder = contains(query, 'salesOrder');
      if (customer) where.customerName = customer;
      if (salesOrder) where.orderNumber = salesOrder;
      const orders = await prisma.order.findMany({
        where,
        include: { items: { select: { productId: true, productName: true, quantity: true } } },
        orderBy: { orderDate: 'desc' },
        take: 200
      });
      const ids = orders.map((order) => order.id);
      const workOrders = ids.length
        ? await prisma.manufacturingProductionOrder.findMany({
            where: {
              companyId,
              salesOrderReference: { in: ids },
              status: { not: 'Cancelled' }
            },
            include: {
              workOrders: { select: { completedQuantity: true, status: true, sequence: true } }
            }
          })
        : [];
      const deliveries = ids.length
        ? await prisma.delivery.findMany({
            where: { companyId, salesOrderId: { in: ids }, isDeleted: false },
            select: { salesOrderId: true, deliveryNumber: true, deliveryStatus: true }
          })
        : [];
      const producedByOrderProduct = new Map();
      for (const workOrder of workOrders) {
        const key = `${workOrder.salesOrderReference}|${workOrder.productId}`;
        producedByOrderProduct.set(
          key,
          (producedByOrderProduct.get(key) || 0) + reportedGoodQty(workOrder)
        );
      }
      const dispatchByOrder = new Map();
      for (const delivery of deliveries) {
        const label = [delivery.deliveryNumber, delivery.deliveryStatus].filter(Boolean).join(' ');
        const prev = dispatchByOrder.get(delivery.salesOrderId) || [];
        prev.push(label);
        dispatchByOrder.set(delivery.salesOrderId, prev);
      }
      return orders.flatMap((order) => {
        const lines = order.items.length ? order.items : [{ productId: '', productName: '', quantity: 0 }];
        return lines.map((line) => ({
          customerName: order.customerName,
          salesOrder: order.orderNumber,
          item: line.productName || '',
          orderedQty: Number(line.quantity || 0),
          completedQty: producedByOrderProduct.get(`${order.id}|${line.productId}`) || 0,
          expectedDelivery: order.expectedDeliveryDate,
          status: order.orderStatus,
          dispatch: (dispatchByOrder.get(order.id) || []).join(', ')
        }));
      });
    }
  },

  'job-costing': {
    doctype: 'Job Costing',
    dateBasis: 'Planned start date',
    filterDefs: workOrderSummaryFilters(),
    columns: [
      { key: 'orderNumber', label: 'Work Order' },
      { key: 'salesOrder', label: 'Sales Order' },
      { key: 'productName', label: 'Item' },
      { key: 'status', label: 'Status' },
      { key: 'plannedQuantity', label: 'Qty', type: 'number' },
      { key: 'producedQuantity', label: 'Manufactured', type: 'number' },
      { key: 'materialCost', label: 'Material', type: 'currency' },
      { key: 'operatingCost', label: 'Operating', type: 'currency' },
      { key: 'overhead', label: 'Overhead', type: 'currency' },
      { key: 'additionalCost', label: 'Scrap', type: 'currency' },
      { key: 'totalCost', label: 'Total', type: 'currency' },
      { key: 'unitCost', label: 'Cost / unit', type: 'currency' },
      { key: 'costBasis', label: 'Cost basis' }
    ],
    async build(companyId, query) {
      const { from, to } = range(query);
      const where = { companyId, startDate: { gte: from, lte: to } };
      const status = String(query.status || '');
      if (WO_STATUS_OPTIONS.some((option) => option.value && option.value === status)) {
        where.status = status;
      }
      const workOrder = contains(query, 'workOrder');
      const item = contains(query, 'item');
      if (workOrder) where.orderNumber = workOrder;
      if (item) where.productName = item;
      const salesFilter = await salesOrderFilter(companyId, query);
      if (salesFilter) Object.assign(where, salesFilter);
      const { limit, offset } = pageParams(query);
      const [total, orders] = await Promise.all([
        prisma.manufacturingProductionOrder.count({ where }),
        prisma.manufacturingProductionOrder.findMany({
          where,
          select: {
            id: true,
            orderNumber: true,
            salesOrderReference: true,
            productName: true,
            status: true,
            plannedQuantity: true,
            producedQuantity: true
          },
          orderBy: [{ createdAt: 'desc' }, { orderNumber: 'desc' }],
          take: limit,
          skip: offset
        })
      ]);
      const labels = await labelSalesOrders(companyId, orders.map((order) => order.salesOrderReference));
      const costing = require('./mfgCostingService');
      const rows = [];
      for (const order of orders) {
        const { snapshot } = await costing.buildWorkOrderCosting(prisma, companyId, order.id, { persist: false });
        rows.push({
          orderNumber: order.orderNumber,
          salesOrder: salesOrderLabel(order.salesOrderReference, labels),
          productName: order.productName,
          status: order.status,
          plannedQuantity: order.plannedQuantity,
          producedQuantity: Number(order.producedQuantity || 0),
          materialCost: snapshot.materialCost,
          operatingCost: money(Number(snapshot.labourCost || 0) + Number(snapshot.machineCost || 0)),
          overhead: snapshot.overhead,
          additionalCost: snapshot.additionalCost,
          totalCost: snapshot.actualCost,
          unitCost: snapshot.unitCost,
          costBasis: snapshot.incomplete ? 'Incomplete rates' : 'Actual consumption and Job Cards'
        });
      }
      return { rows, total, limit, offset };
    }
  },

  'cost-breakdown': {
    doctype: 'Cost Breakdown',
    dateBasis: 'Planned start date',
    filterDefs: [
      ...workOrderSummaryFilters(),
      { key: 'workOrderId', label: 'Work Order Id', type: 'text' }
    ],
    columns: [
      { key: 'orderNumber', label: 'Work Order' },
      { key: 'category', label: 'Category' },
      { key: 'planned', label: 'Planned', type: 'currency' },
      { key: 'actual', label: 'Actual', type: 'currency' },
      { key: 'variance', label: 'Variance', type: 'currency' },
      { key: 'quantity', label: 'Quantity/Hours', type: 'number' },
      { key: 'rate', label: 'Rate', type: 'currency' },
      { key: 'formula', label: 'Formula' },
      { key: 'sourceDocument', label: 'Source Document' }
    ],
    async build(companyId, query) {
      const costing = require('./mfgCostingService');
      const workOrder = String(query.workOrder || query.workOrderId || '').trim();
      const orders = await prisma.manufacturingProductionOrder.findMany({
        where: {
          companyId,
          ...(workOrder
            ? { OR: [{ id: workOrder }, { orderNumber: { contains: workOrder, mode: 'insensitive' } }] }
            : {})
        },
        orderBy: { startDate: 'desc' },
        take: workOrder ? 5 : 50
      });
      const rows = [];
      for (const order of orders) {
        const { snapshot } = await costing.buildWorkOrderCosting(prisma, companyId, order.id, { persist: false });
        for (const line of snapshot.breakdown || []) {
          rows.push({
            orderNumber: order.orderNumber,
            ...line
          });
        }
        rows.push({
          orderNumber: order.orderNumber,
          category: 'Total / good unit',
          planned: snapshot.plannedCost,
          actual: snapshot.actualCost,
          variance: snapshot.variance,
          quantity: snapshot.goodQuantity || order.plannedQuantity,
          rate: snapshot.unitCost,
          formula: 'Actual production cost / good finished quantity',
          sourceDocument: order.orderNumber,
          sourcePath: `/manufacturing/manufacturing/work-order/${order.id}`
        });
      }
      return rows;
    }
  },

  forecasting: {
    doctype: 'Exponential Smoothing Forecasting',
    filterDefs: dateFilters(),
    columns: [
      { key: 'productName', label: 'Item' },
      { key: 'period', label: 'Period' },
      { key: 'forecastQty', label: 'Forecast Qty', type: 'number' },
      { key: 'actualQty', label: 'Actual Qty', type: 'number' }
    ],
    async build(companyId) {
      const rows = await prisma.manufacturingSalesForecast.findMany({
        where: { companyId },
        orderBy: { createdAt: 'desc' },
        take: 100
      });
      return rows.flatMap((row) => {
        const items = Array.isArray(row.items) ? row.items : [];
        if (!items.length) {
          return [{ productName: row.name, period: `${row.fromDate || ''} → ${row.toDate || ''}`, forecastQty: 0, actualQty: 0 }];
        }
        return items.map((item) => ({
          productName: item.itemName || item.itemCode || row.name,
          period: `${row.fromDate || ''} → ${row.toDate || ''}`,
          forecastQty: Number(item.forecastQty || item.qty || 0),
          actualQty: Number(item.actualQty || 0)
        }));
      });
    }
  }
};

async function runReport(name, companyId, query = {}) {
  const def = reports[name];
  if (!def) {
    const error = new Error(`Unknown report: ${name}`);
    error.status = 404;
    throw error;
  }
  const built = await def.build(companyId, query);
  if (built && Array.isArray(built.rows)) {
    return pack(name, def.doctype, def.columns, def.filterDefs, query, built.rows, def.dateBasis || '', built);
  }
  return pack(name, def.doctype, def.columns, def.filterDefs, query, built, def.dateBasis || '');
}

function reportNames() {
  return Object.keys(reports);
}

module.exports = { reports, runReport, reportNames };
