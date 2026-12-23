'use strict';

/**
 * Manufacturing workspace sidebar — customer-facing navigation only.
 * Keep screens that operators/managers actually use; hide unused shells.
 *
 * Naming:
 *   Work Order  = ManufacturingProductionOrder
 *   Job Card    = ManufacturingWorkOrder
 *   Workstation = ManufacturingWorkCenter
 */

const workspaces = [
  {
    slug: 'manufacturing',
    label: 'Manufacturing',
    module: 'Manufacturing',
    icon: 'factory',
    dashboard: 'Manufacturing',
    items: [
      { kind: 'dashboard', label: 'Dashboard', href: '/manufacturing/manufacturing/dashboard' },
      { kind: 'document', label: 'BOM', resource: 'bom' },
      { kind: 'document', label: 'Work Order', resource: 'work-order' },
      { kind: 'document', label: 'Job Card', resource: 'job-card' },
      { kind: 'document', label: 'Quality Inspection', resource: 'quality-inspection' },
      { kind: 'page', label: 'Shop Floor', href: '/manufacturing/manufacturing/shop-floor' },
      { kind: 'page', label: 'Production Capacity', href: '/manufacturing/manufacturing/production-capacity' },
      {
        section: 'Tools',
        items: [{ kind: 'document', label: 'Downtime Entry', resource: 'downtime-entry' }]
      },
      {
        section: 'Reports',
        items: [
          { kind: 'report', label: 'Work Order Summary', report: 'work-order-summary' },
          { kind: 'report', label: 'Job Card Summary', report: 'job-card-summary' },
          { kind: 'report', label: 'Job Costing', report: 'job-costing' },
          { kind: 'report', label: 'Cost Breakdown', report: 'cost-breakdown' },
          { kind: 'report', label: 'BOM Operations Time', report: 'bom-operations-time' },
          { kind: 'report', label: 'Production Analytics', report: 'production-analytics' },
          { kind: 'report', label: 'Work Order Consumed Materials', report: 'work-order-consumed-materials' },
          { kind: 'report', label: 'Work Order Material Damage', report: 'work-order-material-damage' },
          { kind: 'report', label: 'Downtime Analysis', report: 'downtime-analysis' },
          { kind: 'report', label: 'Sales Order Production Status', report: 'sales-order-production-status' }
        ]
      },
      {
        section: 'Setup',
        items: [
          { kind: 'page', label: 'Item', href: '/warehouse/products' },
          { kind: 'page', label: 'Warehouse', href: '/warehouse/locations' },
          { kind: 'document', label: 'Operation', resource: 'operation' },
          { kind: 'document', label: 'Workstation', resource: 'workstation' },
          { kind: 'document', label: 'Workstation Type', resource: 'workstation-type' },
          { kind: 'document', label: 'Routing', resource: 'routing' }
        ]
      },
      { kind: 'document', label: 'Settings', resource: 'manufacturing-settings' }
    ]
  }
];

module.exports = { workspaces };
