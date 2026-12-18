'use strict';

/**
 * HR workspace navigation — simplified for daily use.
 *
 * Pages and DocTypes stay registered and reachable by URL / forms / search.
 * This file only controls what appears in the sidebar and top nav.
 *
 * target:
 *   { kind: 'document', resource }  served by /api/hr/docs/:resource
 *   { kind: 'page', href }          an existing Bisonstechs screen
 *   { kind: 'report' | 'tool' | 'settings' | 'dashboard' }
 *   available: false                listed but not yet implemented
 */

const workspaces = [
  {
    slug: 'hr-setup',
    label: 'HR Setup',
    module: 'HR Setup',
    icon: 'settings',
    dashboard: 'Human Resource',
    items: [
      { kind: 'document', label: 'Employee', resource: 'employee' },
      { kind: 'page', label: 'Organizational Chart', href: '/hr/org-chart', doctype: 'Organizational Chart' },
      {
        section: 'Organization Settings',
        items: [
          { kind: 'page', label: 'Company', href: '/companies', doctype: 'Company' },
          { kind: 'document', label: 'Branch', resource: 'branch' },
          { kind: 'document', label: 'Department', resource: 'department' },
          { kind: 'document', label: 'Designation', resource: 'designation' },
          { kind: 'document', label: 'Employee Group', resource: 'employee-group' },
          { kind: 'document', label: 'Employee Grade', resource: 'employee-grade' },
          { kind: 'document', label: 'Employment Type', resource: 'employment-type' },
          { kind: 'document', label: 'Gender', resource: 'gender' },
          { kind: 'document', label: 'Salutation', resource: 'salutation' },
          { kind: 'document', label: 'HR Settings', resource: 'hr-settings', doctype: 'HR Settings' }
        ]
      }
    ]
  },
  {
    slug: 'tenure',
    label: 'Tenure',
    module: 'Tenure',
    icon: 'user-round-cog',
    dashboard: 'Employee Lifecycle',
    items: [
      {
        section: 'Lifecycle',
        items: [
          { kind: 'document', label: 'Employee Onboarding', resource: 'employee-onboarding' },
          { kind: 'document', label: 'Employee Transfer', resource: 'employee-transfer' },
          { kind: 'document', label: 'Employee Separation', resource: 'employee-separation' },
          { kind: 'document', label: 'Exit Interview', resource: 'exit-interview' },
          { kind: 'document', label: 'Full and Final Statement', resource: 'full-and-final-statement' }
        ]
      },
      {
        section: 'Grievance',
        items: [
          { kind: 'document', label: 'Employee Grievance', resource: 'employee-grievance' },
          { kind: 'document', label: 'Grievance Type', resource: 'grievance-type' }
        ]
      },
      {
        section: 'Reports',
        items: [
          { kind: 'report', label: 'Employee Exits', report: 'employee-exits' },
          { kind: 'report', label: 'Employee Birthday', report: 'employee-birthday' },
          { kind: 'report', label: 'Employee Information', report: 'employee-information' },
          { kind: 'report', label: 'Employee Analytics', report: 'employee-analytics' }
        ]
      }
    ]
  },
  {
    slug: 'recruitment',
    label: 'Recruitment',
    module: 'Recruitment',
    icon: 'user-round-search',
    dashboard: 'Recruitment',
    items: [
      { kind: 'tool', label: 'Hiring Pipeline', href: '/hr/recruitment/pipeline', doctype: 'Hiring Pipeline' },
      { kind: 'document', label: 'Job Opening', resource: 'job-opening' },
      { kind: 'document', label: 'Job Applicant', resource: 'job-applicant' },
      { kind: 'document', label: 'Interview', resource: 'interview' },
      { kind: 'document', label: 'Job Offer', resource: 'job-offer' },
      { kind: 'document', label: 'Appointment Letter', resource: 'appointment-letter' },
      {
        section: 'Setup',
        items: [
          { kind: 'document', label: 'Skill', resource: 'skill' },
          { kind: 'document', label: 'Interview Type', resource: 'interview-type' },
          { kind: 'tool', label: 'Job Portal', href: '/hr/recruitment/jobs', doctype: 'Job Opening' },
          { kind: 'document', label: 'Job Opening Template', resource: 'job-opening-template' },
          { kind: 'document', label: 'Job Offer Term Template', resource: 'job-offer-term-template' },
          { kind: 'document', label: 'Appointment Letter Template', resource: 'appointment-letter-template' },
          { kind: 'document', label: 'Job Requisition', resource: 'job-requisition' },
          { kind: 'document', label: 'Staffing Plan', resource: 'staffing-plan' },
          { kind: 'document', label: 'Employee Referral', resource: 'employee-referral' }
        ]
      },
      {
        section: 'Reports',
        items: [{ kind: 'report', label: 'Recruitment Analytics', report: 'recruitment-analytics' }]
      }
    ]
  },
  {
    slug: 'shift-and-attendance',
    label: 'Attendance & Shifts',
    module: 'Shift and Attendance',
    icon: 'fingerprint',
    dashboard: 'Attendance',
    items: [
      {
        section: 'Attendance',
        items: [
          { kind: 'document', label: 'Attendance', resource: 'attendance' },
          { kind: 'document', label: 'Employee Checkin', resource: 'employee-checkin' },
          { kind: 'tool', label: 'Attendance Tool', href: '/hr/attendance/mark', doctype: 'Employee Attendance Tool' },
          { kind: 'page', label: 'Live Tracking', href: '/hr/live-tracking', doctype: 'Live Tracking' }
        ]
      },
      {
        section: 'Shifts / Roster',
        items: [
          { kind: 'document', label: 'Roster', resource: 'shift-assignment', doctype: 'Roster' },
          { kind: 'document', label: 'Shift Schedule Assignment', resource: 'shift-schedule-assignment' },
          { kind: 'tool', label: 'Shift Assignment Tool', href: '/hr/shifts/assignment-tool', doctype: 'Shift Assignment Tool' }
        ]
      },
      {
        section: 'Requests',
        items: [
          { kind: 'document', label: 'Attendance Request', resource: 'attendance-request' },
          { kind: 'document', label: 'Shift Request', resource: 'shift-request' }
        ]
      },
      {
        section: 'Shift Setup',
        items: [
          { kind: 'document', label: 'Shift Location', resource: 'shift-location' },
          { kind: 'document', label: 'Shift Type', resource: 'shift-type' },
          { kind: 'document', label: 'Shift Schedule', resource: 'shift-schedule' }
        ]
      },
      {
        section: 'Reports',
        items: [
          { kind: 'report', label: 'Monthly Attendance Sheet', report: 'monthly-attendance-sheet' },
          { kind: 'report', label: 'Shift Attendance', report: 'shift-attendance' },
          { kind: 'report', label: 'Employee Hours Utilization Based On Timesheet', report: 'employee-hours-utilization' },
          { kind: 'report', label: 'Project Profitability', report: 'project-profitability' }
        ]
      }
    ]
  },
  {
    slug: 'leaves',
    label: 'Leave',
    module: 'Leaves',
    icon: 'tree-palm',
    dashboard: 'Leaves',
    items: [
      { kind: 'document', label: 'Leave Application', resource: 'leave-application' },
      { kind: 'document', label: 'Leave Encashment', resource: 'leave-encashment' },
      {
        section: 'Balances',
        items: [
          { kind: 'report', label: 'Leave Balance', report: 'employee-leave-balance' },
          { kind: 'report', label: 'Leave Balance Summary', report: 'employee-leave-balance-summary' },
          { kind: 'report', label: 'Employees Working on a Holiday', report: 'employees-working-on-holiday' }
        ]
      },
      {
        section: 'Leave Settings',
        items: [
          { kind: 'document', label: 'Leave Allocation', resource: 'leave-allocation' },
          { kind: 'document', label: 'Leave Policy Assignment', resource: 'leave-policy-assignment' },
          { kind: 'tool', label: 'Leave Control Panel', href: '/hr/leaves/control-panel', doctype: 'Leave Control Panel' },
          { kind: 'document', label: 'Holiday List', resource: 'holiday-list' },
          { kind: 'document', label: 'Holiday List Assignment', resource: 'holiday-list-assignment' },
          { kind: 'document', label: 'Leave Type', resource: 'leave-type' },
          { kind: 'document', label: 'Leave Policy', resource: 'leave-policy' },
          { kind: 'document', label: 'Leave Period', resource: 'leave-period' },
          { kind: 'document', label: 'Leave Block List', resource: 'leave-block-list' }
        ]
      }
    ]
  },
  {
    slug: 'expenses',
    label: 'Expenses',
    module: 'Expenses',
    icon: 'receipt',
    dashboard: 'Expense Claims',
    items: [
      { kind: 'document', label: 'Expense Claim', resource: 'expense-claim' },
      { kind: 'document', label: 'Employee Advance', resource: 'employee-advance' },
      {
        section: 'Reports',
        items: [
          { kind: 'report', label: 'Unpaid Expense Claim', report: 'unpaid-expense-claim' },
          { kind: 'report', label: 'Vehicle Expenses', report: 'vehicle-expenses' }
        ]
      },
      {
        section: 'Expense Settings',
        items: [{ kind: 'document', label: 'Expense Claim Type', resource: 'expense-claim-type' }]
      }
    ]
  },
  {
    slug: 'performance',
    label: 'Performance',
    module: 'Performance',
    icon: 'target',
    dashboard: 'Performance',
    items: [
      { kind: 'document', label: 'Goal', resource: 'goal' },
      { kind: 'document', label: 'Appraisal Cycle', resource: 'appraisal-cycle' },
      { kind: 'document', label: 'Appraisal', resource: 'appraisal' },
      { kind: 'document', label: 'Employee Performance Feedback', resource: 'performance-feedback' },
      { kind: 'document', label: 'Employee Promotion', resource: 'employee-promotion' },
      {
        section: 'Reports',
        items: [{ kind: 'report', label: 'Appraisal Overview', report: 'appraisal-overview' }]
      },
      {
        section: 'Setup',
        items: [
          { kind: 'document', label: 'Appraisal Template', resource: 'appraisal-template' },
          { kind: 'document', label: 'KRA', resource: 'kra' },
          { kind: 'document', label: 'Employee Feedback Criteria', resource: 'employee-feedback-criteria' }
        ]
      }
    ]
  },
  {
    slug: 'tax-and-benefits',
    label: 'Tax & Benefits',
    module: 'Tax and Benefits',
    icon: 'landmark',
    dashboard: 'Tax and Benefits',
    items: [
      {
        section: 'Income Tax',
        items: [
          { kind: 'document', label: 'Exemption Declaration', resource: 'exemption-declaration' },
          { kind: 'document', label: 'Exemption Submission Proof', resource: 'exemption-proof-submission' }
        ]
      },
      {
        section: 'Reports',
        items: [
          { kind: 'report', label: 'Income Tax Computation', report: 'income-tax-computation' },
          { kind: 'report', label: 'Income Tax Deductions', report: 'income-tax-deductions' },
          { kind: 'report', label: 'Accrued Earnings Report', report: 'accrued-earnings' }
        ]
      },
      {
        section: 'Tax & Benefits Setup',
        items: [
          { kind: 'document', label: 'Income Tax Slab', resource: 'income-tax-slab' },
          { kind: 'document', label: 'Exemption Category', resource: 'exemption-category' },
          { kind: 'document', label: 'Employee Benefit', resource: 'employee-benefit' }
        ]
      }
    ]
  },
  {
    slug: 'payroll',
    label: 'Payroll',
    module: 'Payroll',
    icon: 'wallet',
    dashboard: 'Payroll',
    items: [
      { kind: 'document', label: 'Payroll Entry', resource: 'payroll-entry' },
      { kind: 'document', label: 'Salary Slip', resource: 'salary-slip' },
      { kind: 'document', label: 'Additional Salary', resource: 'additional-salary' },
      { kind: 'document', label: 'Salary Withholding', resource: 'salary-withholding' },
      {
        section: 'Reports',
        items: [
          { kind: 'report', label: 'Employee CTC Break-up', report: 'employee-ctc-breakup' },
          { kind: 'report', label: 'Salary Register', report: 'salary-register' }
        ]
      },
      {
        section: 'Payroll Settings',
        items: [
          { kind: 'document', label: 'Salary Structure Assignment', resource: 'salary-structure-assignment' },
          { kind: 'document', label: 'Salary Component', resource: 'salary-component' },
          { kind: 'document', label: 'Salary Structure', resource: 'salary-structure' },
          { kind: 'document', label: 'Payroll Settings', resource: 'payroll-settings', doctype: 'Payroll Settings' }
        ]
      }
    ]
  }
];

// Live Tracking lives under Attendance & Shifts only — not repeated on every workspace.
const trackingLinks = [];

// One landing per workspace (label Dashboard). The separate /dashboard charts route
// stays available by URL but is no longer a second sidebar entry.
for (const ws of workspaces) {
  const items = [
    { kind: 'home', label: 'Dashboard', href: `/hr/${ws.slug}` },
    ...ws.items
  ];
  for (const item of items) {
    if (item.section && !item.kind) {
      item.kind = 'section';
      item.label = item.section;
    }
  }
  ws.items = items;
}

// Specialist / rarely used DocTypes — kept reachable for resources() and direct
// URLs, but not shown as "Linked masters" in the daily sidebar (see frontend).
const extraDocuments = {
  tenure: [
    { label: 'Employee Onboarding Template', resource: 'employee-onboarding-template' },
    { label: 'Employee Separation Template', resource: 'employee-separation-template' },
    { label: 'Employee Skill Map', resource: 'employee-skill-map' },
    { label: 'Training Program', resource: 'training-program' },
    { label: 'Training Event', resource: 'training-event' },
    { label: 'Training Feedback', resource: 'training-feedback' },
    { label: 'Training Result', resource: 'training-result' },
    { label: 'Daily Work Summary Group', resource: 'daily-work-summary-group' },
    { label: 'Daily Work Summary', resource: 'daily-work-summary' }
  ],
  recruitment: [{ label: 'Offer Term', resource: 'offer-term' }],
  'shift-and-attendance': [
    { label: 'Activity Type', resource: 'activity-type' },
    { label: 'Timesheet', resource: 'timesheet' },
    { label: 'Overtime Type', resource: 'overtime-type' },
    { label: 'Overtime Slip', resource: 'overtime-slip' }
  ],
  leaves: [
    { label: 'Compensatory Leave Request', resource: 'compensatory-leave-request' },
    { label: 'Leave Adjustment', resource: 'leave-adjustment' }
  ],
  expenses: [
    { label: 'Purpose of Travel', resource: 'purpose-of-travel' },
    { label: 'Travel Request', resource: 'travel-request' },
    { label: 'Vehicle Log', resource: 'vehicle-log' },
    { label: 'Driver', resource: 'driver' },
    { label: 'Vehicle', resource: 'vehicle' }
  ],
  'tax-and-benefits': [
    { label: 'Benefit Claim', resource: 'benefit-claim' },
    { label: 'Benefit Application', resource: 'benefit-application' },
    { label: 'Benefit Ledger', resource: 'employee-benefit-ledger' },
    { label: 'Gratuity Rule', resource: 'gratuity-rule' },
    { label: 'Gratuity', resource: 'gratuity' }
  ]
};

function resources() {
  const out = [];
  for (const ws of workspaces) {
    for (const item of ws.items) {
      if (item.section) {
        for (const child of item.items) if (child.resource && child.available !== false) out.push(child.resource);
      } else if (item.resource && item.available !== false) out.push(item.resource);
    }
  }
  for (const extra of Object.values(extraDocuments)) out.push(...extra.map((d) => d.resource));
  return [...new Set(out)];
}

module.exports = { workspaces, trackingLinks, extraDocuments, resources };
