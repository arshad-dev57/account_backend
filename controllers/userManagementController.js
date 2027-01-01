const prisma = require('../prisma/client');
const bcrypt = require('bcryptjs');
const emailService = require('../services/emailService');
const {
  isLocationAdminRole,
  formatUserLocations,
  replaceUserLocations,
} = require('../utils/locationAccessHelper');
const { getCompanyCapacity, buildUpgradeQuote } = require('../utils/companySubscription');
const { ensureMembershipForUserCompany } = require('../utils/companyAccess');
const { TRIAL_DAYS } = require('../utils/subscriptionPricing');

const USER_LOCATION_SELECT = {
  userLocations: {
    include: {
      location: {
        select: {
          id: true,
          name: true,
          code: true,
          type: true,
          isDefault: true,
          isActive: true,
          isDeleted: true,
        },
      },
    },
  },
};

function withAssignedLocations(user) {
  if (!user) return user;
  const { userLocations, ...rest } = user;
  const assigned = formatUserLocations({ userLocations });
  return {
    ...rest,
    locations: assigned.locations,
    locationIds: assigned.locationIds,
  };
}

function parseLocationIds(body) {
  const raw = body?.locationIds ?? body?.locationIds ?? [];
  if (!Array.isArray(raw)) return [];
  return [...new Set(raw.map((id) => String(id || '').trim()).filter(Boolean))];
}

async function validateAssignedTerminal(companyId, terminalId, locationIds) {
  const id = String(terminalId || '').trim();
  if (!id) return null;
  const terminal = await prisma.pOSTerminal.findFirst({
    where: { id, companyId, isDeleted: false, isActive: true },
    select: { id: true, locationId: true, name: true, code: true },
  });
  if (!terminal) {
    const err = new Error('Terminal not found or inactive');
    err.statusCode = 400;
    throw err;
  }
  const locIds = Array.isArray(locationIds) ? locationIds.map(String) : [];
  if (locIds.length && terminal.locationId && !locIds.includes(String(terminal.locationId))) {
    const err = new Error('Terminal must be at one of the user\'s assigned locations');
    err.statusCode = 400;
    throw err;
  }
  return terminal.id;
}

function formatRoleLabel(role, customName) {
  if (customName && String(customName).trim()) return String(customName).trim();
  const map = {
    user: 'User',
    admin: 'Admin',
    manager: 'Manager',
    staff: 'Staff',
    viewer: 'Viewer',
    employee: 'Employee'
  };
  const key = String(role || 'user').toLowerCase();
  return map[key] || (role ? String(role) : 'User');
}

/**
 * Canonical permission catalog (module + pages).
 * Frontend access screens should mirror these page keys.
 */
const AVAILABLE_PERMISSION_MODULES = [
  {
    module: 'accounting',
    displayName: 'Accounting',
    pages: [
      { page: 'accounting-dashboard', displayName: 'Dashboard' },
      { page: 'accounting-credit-notes', displayName: 'Credit Notes' },
      { page: 'accounting-accounts-receivable', displayName: 'Accounts Receivable' },
      { page: 'accounting-bank-accounts', displayName: 'Bank Accounts' },
      { page: 'accounting-bank-reconciliation', displayName: 'Bank Reconciliation' },
    ]
  },
  {
    module: 'sales',
    displayName: 'Sales',
    pages: [
      { page: 'sales-dashboard', displayName: 'Dashboard' },
      { page: 'sales-products', displayName: 'Products' },
      { page: 'sales-orders', displayName: 'Orders' },
      { page: 'sales-quotations', displayName: 'Quotations' },
      { page: 'sales-customers', displayName: 'Customers' },
      { page: 'sales-deliveries', displayName: 'Deliveries' },
      { page: 'sales-invoices', displayName: 'Invoices' },
      { page: 'sales-sales-payments', displayName: 'Sales Payments' },
      { page: 'sales-sales-returns', displayName: 'Sales Returns' },
      { page: 'sales-refunds', displayName: 'Refunds' },
      { page: 'sales-credits', displayName: 'Sales Credits' },
    ]
  },
  {
    module: 'purchases',
    displayName: 'Purchases',
    pages: [
      { page: 'purchases-dashboard', displayName: 'Dashboard' },
      { page: 'purchases-purchase-orders', displayName: 'Purchase Orders' },
      { page: 'purchases-suppliers', displayName: 'Suppliers' },
      { page: 'purchases-goods-receiving', displayName: 'Goods Receiving' },
      { page: 'purchases-purchase-invoices', displayName: 'Purchase Invoices' },
      { page: 'purchases-purchase-payments', displayName: 'Purchase Payments' },
      { page: 'purchases-purchase-returns', displayName: 'Purchase Returns' },
    ]
  },
  {
    module: 'warehouse',
    displayName: 'Warehouse',
    pages: [
      { page: 'warehouse-products', displayName: 'Products' },
      { page: 'warehouse-categories', displayName: 'Categories' },
      { page: 'warehouse-suppliers', displayName: 'Suppliers' },
      { page: 'warehouse-customers', displayName: 'Customers' },
      { page: 'warehouse-stock-movement', displayName: 'Stock Movement' },
      { page: 'warehouse-orders', displayName: 'Orders' },
    ]
  },
  {
    module: 'pos',
    displayName: 'POS',
    pages: [
      { page: 'pos-dashboard', displayName: 'Dashboard' },
      { page: 'pos-sell', displayName: 'New Sale' },
      { page: 'pos-sales', displayName: 'Sales' },
      { page: 'pos-estimates', displayName: 'Quotations / Estimates' },
      { page: 'pos-sales-orders', displayName: 'Sales Orders' },
      { page: 'pos-delivery-notes', displayName: 'Delivery Notes' },
      { page: 'pos-returns', displayName: 'Returns' },
      { page: 'pos-held', displayName: 'Held' },
      { page: 'pos-customers', displayName: 'Customers' },
      { page: 'pos-suppliers', displayName: 'Suppliers' },
      { page: 'pos-purchases', displayName: 'Purchases' },
      { page: 'pos-units', displayName: 'Units' },
      { page: 'pos-categories', displayName: 'Categories' },
      { page: 'pos-products', displayName: 'Items' },
      { page: 'pos-inventory', displayName: 'Inventory / Stock In' },
      { page: 'pos-expiry', displayName: 'Expiry' },
      { page: 'pos-reports', displayName: 'Reports' },
      { page: 'pos-admin', displayName: 'POS Admin' },
      { page: 'pos-accounts', displayName: 'Accounts & Payments' },
      { page: 'pos-restaurant', displayName: 'Restaurant' },
      { page: 'pos-deals', displayName: 'Deals' },
      { page: 'pos-price-list', displayName: 'Prices' },
      { page: 'pos-settings', displayName: 'Settings' },
      { page: 'pos-profile', displayName: 'Profile & Company' },
    ]
  },
  {
    module: 'users',
    displayName: 'Users',
    pages: [
      { page: 'users-user-management', displayName: 'User Management' },
      { page: 'users-roles', displayName: 'Roles' },
      { page: 'users-permissions', displayName: 'Permissions' },
    ]
  },
];

/** Normalize legacy double-prefix keys written by older clients */
function normalizePermissionPage(page) {
  if (!page || typeof page !== 'string') return page;
  const map = {
    'sales-sales-credits': 'sales-credits',
    'sales-credits': 'sales-credits'
  };
  return map[page] || page;
}

const getAllUsers = async (req, res) => {
  try {
    const currentUserId = req.user.id;
    const currentUser = await prisma.user.findUnique({
      where: { id: currentUserId },
      select: { 
        id: true,
        role: true, 
        managerId: true,
        companyId: true
      }
    });

    const hasRoleAccess = currentUser.role === 'admin' || currentUser.role === 'manager';
    
    // Active company from auth middleware (X-Company-Id) — company-scoped team list
    const companyId = req.user.companyId || currentUser.companyId;

    let hasPermissionAccess = false;
    if (!hasRoleAccess) {
      const userPermission = await prisma.userPermission.findFirst({
        where: {
          companyId: companyId || currentUser.companyId,
          page: '/admin/users',
          canView: true
        }
      });
      hasPermissionAccess = !!userPermission;
    }

    if (!hasRoleAccess && !hasPermissionAccess) {
      return res.status(403).json({
        success: false,
        message: 'Not authorized to view users. You need admin/manager role or view permission.'
      });
    }

    if (!companyId) {
      return res.status(200).json({ success: true, data: [] });
    }

    // Company team only — never include the logged-in admin/self
    const companyScope = {
      OR: [
        { companyId },
        { memberships: { some: { companyId, isActive: true } } },
      ],
    };

    let userFilter = {
      id: { not: currentUserId },
      AND: [companyScope],
    };

    if (currentUser.role === 'manager') {
      userFilter = {
        id: { not: currentUserId },
        AND: [
          companyScope,
          { OR: [{ managerId: currentUserId }, { createdBy: currentUserId }] },
        ],
      };
    }

    const users = await prisma.user.findMany({
      where: userFilter,
      select: {
        id: true,
        firstName: true,
        lastName: true,
        email: true,
        phone: true,
        role: true,
        roleId: true,
        isActive: true,
        createdAt: true,
        managerId: true,
        assignedTerminalId: true,
        assignedTerminal: {
          select: { id: true, name: true, code: true, locationId: true },
        },
        manager: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            email: true
          }
        },
        userRole: {
          select: {
            id: true,
            name: true,
            description: true
          }
        },
        hrEmployee: {
          select: {
            id: true,
            employeeCode: true,
            designation: true,
            department: true,
            status: true,
          }
        },
        permissions: {
          select: {
            id: true,
            page: true,
            canView: true,
            canCreate: true,
            canEdit: true,
            canDelete: true
          }
        },
        ...USER_LOCATION_SELECT,
      },
      orderBy: { createdAt: 'desc' }
    });

    res.status(200).json({
      success: true,
      data: users.map(withAssignedLocations)
    });
  } catch (error) {
    console.error('Get all users error:', error);
    res.status(500).json({
      success: false,
      message: 'Server error',
      error: error.message
    });
  }
};

const getUserById = async (req, res) => {
  try {
    const { id } = req.params;
    const currentUserId = req.user.id;

    const currentUser = await prisma.user.findUnique({
      where: { id: currentUserId },
      select: { role: true, managerId: true }
    });

    if (currentUser.role !== 'admin' && currentUser.role !== 'manager') {
      return res.status(403).json({
        success: false,
        message: 'Not authorized to view user details'
      });
    }

    const user = await prisma.user.findUnique({
      where: { id },
      select: {
        id: true,
        firstName: true,
        lastName: true,
        email: true,
        phone: true,
        country: true,
        role: true,
        roleId: true,
        isActive: true,
        managerId: true,
        createdAt: true,
        assignedTerminalId: true,
        assignedTerminal: {
          select: { id: true, name: true, code: true, locationId: true },
        },
        manager: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            email: true
          }
        },
        userRole: {
          select: {
            id: true,
            name: true,
            description: true
          }
        },
        permissions: {
          select: {
            id: true,
            page: true,
            canView: true,
            canCreate: true,
            canEdit: true,
            canDelete: true
          }
        },
        ...USER_LOCATION_SELECT,
      }
    });

    if (!user) {
      return res.status(404).json({
        success: false,
        message: 'User not found'
      });
    }

    res.status(200).json({
      success: true,
      data: withAssignedLocations(user)
    });
  } catch (error) {
    console.error('Get user by ID error:', error);
    res.status(500).json({
      success: false,
      message: 'Server error',
      error: error.message
    });
  }
};

const createUser = async (req, res) => {
  try {
    console.log('═══════════════════════════════════════════════════');
    console.log('🔵 [createUser] Called');
    console.log('👤 [createUser] Current User ID:', req.user?.id);
    console.log('📦 [createUser] Request Body:', JSON.stringify(req.body, null, 2));
    console.log('═══════════════════════════════════════════════════');

    const currentUserId = req.user.id;
    const {
      firstName,
      lastName,
      email,
      password,
      phone,
      country,
      role,
      roleId,
      managerId,
      permissions
    } = req.body;
    const locationIds = parseLocationIds(req.body);

    // ─── Validation ──────────────────────────────────────────────
    console.log('🔍 [createUser] Validating required fields...');
    
    if (!firstName || !lastName || !email || !password) {
      console.log('❌ [createUser] Missing required fields');
      console.log('   - firstName:', firstName ? '✅' : '❌');
      console.log('   - lastName:', lastName ? '✅' : '❌');
      console.log('   - email:', email ? '✅' : '❌');
      console.log('   - password:', password ? '✅' : '❌');
      return res.status(400).json({
        success: false,
        message: 'Please provide all required fields: firstName, lastName, email, password'
      });
    }

    if (password.length < 6) {
      console.log('❌ [createUser] Password too short:', password.length, 'characters');
      return res.status(400).json({
        success: false,
        message: 'Password must be at least 6 characters'
      });
    }

    // ─── Check Current User Authorization ────────────────────────
    console.log('🔍 [createUser] Checking authorization for user:', currentUserId);
    
    const currentUser = await prisma.user.findUnique({
      where: { id: currentUserId },
      select: { 
        id: true,
        role: true,
        email: true,
        firstName: true,
        lastName: true,
        companyId: true
      }
    });

    if (!currentUser) {
      console.log('❌ [createUser] Current user not found:', currentUserId);
      return res.status(404).json({
        success: false,
        message: 'Current user not found'
      });
    }

    console.log('✅ [createUser] Current user found:');
    console.log('   - ID:', currentUser.id);
    console.log('   - Name:', currentUser.firstName, currentUser.lastName);
    console.log('   - Email:', currentUser.email);
    console.log('   - Role:', currentUser.role);

    console.log('🔍 [createUser] Checking authorization...');
    
    const hasRoleAccess = currentUser.role === 'admin' || currentUser.role === 'manager';
    
    let hasPermissionAccess = false;
    if (!hasRoleAccess) {
      console.log('🔍 [createUser] User does not have admin/manager role, checking permissions...');
      const userPermission = await prisma.userPermission.findFirst({
        where: {
          companyId: currentUser.companyId,
          page: '/admin/users',
          canCreate: true
        }
      });
      hasPermissionAccess = !!userPermission;
      if (hasPermissionAccess) {
        console.log('✅ [createUser] User has canCreate permission for /admin/users');
      }
    }

    if (!hasRoleAccess && !hasPermissionAccess) {
      console.log('❌ [createUser] Unauthorized');
      console.log('   - Role:', currentUser.role);
      console.log('   - Required: admin, manager, or canCreate permission for /admin/users');
      return res.status(403).json({
        success: false,
        message: 'Not authorized to create users. You need admin/manager role or create permission.'
      });
    }

    console.log('✅ [createUser] Authorization passed');

    // Scope new users to the currently selected company (X-Company-Id)
    const targetCompanyId = req.user.companyId || currentUser.companyId;
    if (!targetCompanyId) {
      return res.status(400).json({
        success: false,
        message: 'Select a company before creating users.',
      });
    }

    const capacity = await getCompanyCapacity(prisma, targetCompanyId);
    if (!capacity.canAddUser) {
      const upgrade = buildUpgradeQuote(capacity, { addUsers: 1 });
      return res.status(402).json({
        success: false,
        code: 'SUBSCRIPTION_UPGRADE_REQUIRED',
        reason: 'user_seat',
        message: `User seat limit reached (${capacity.usedUsers}/${capacity.licensedUsers}). Upgrade your subscription to add another user.`,
        data: { capacity, upgrade },
      });
    }

    // Users are company-scoped. Warehouse/location assignment is optional.

    const normalizedEmail = String(email).trim().toLowerCase();
    const normalizedPhone = phone != null ? String(phone).trim() : '';

    console.log('🔍 [createUser] Checking if email exists:', normalizedEmail);
    
    const existingUser = await prisma.user.findFirst({
      where: {
        email: { equals: normalizedEmail, mode: 'insensitive' }
      },
      select: {
        id: true,
        email: true,
        firstName: true,
        lastName: true
      }
    });

    if (existingUser) {
      console.log('❌ [createUser] Email already exists:');
      console.log('   - User ID:', existingUser.id);
      console.log('   - Name:', existingUser.firstName, existingUser.lastName);
      console.log('   - Email:', existingUser.email);
      return res.status(400).json({
        success: false,
        code: 'EMAIL_EXISTS',
        message: `A user already exists with this email (${normalizedEmail}).`
      });
    }

    if (normalizedPhone) {
      const existingPhone = await prisma.user.findFirst({
        where: {
          companyId: targetCompanyId,
          phone: normalizedPhone
        },
        select: { id: true, email: true, phone: true }
      });
      if (existingPhone) {
        return res.status(400).json({
          success: false,
          code: 'PHONE_EXISTS',
          message: `A user already exists with this phone number (${normalizedPhone}).`
        });
      }
    }

    console.log('✅ [createUser] Email is available:', email);

    console.log('🔐 [createUser] Hashing password...');
    const hashedPassword = await bcrypt.hash(password, 10);
    console.log('✅ [createUser] Password hashed successfully');

    let finalManagerId = managerId || null;
    
    if (currentUser.role === 'manager' && !managerId) {
      finalManagerId = currentUserId;
      console.log('📌 [createUser] Manager creating user, setting managerId to:', finalManagerId);
    } else if (currentUser.role === 'admin' && managerId) {
      console.log('📌 [createUser] Admin creating user with specified managerId:', managerId);
    } else if (currentUser.role === 'admin' && !managerId) {
      console.log('📌 [createUser] Admin creating user without managerId');
    }

    console.log('🔄 [createUser] Creating user in database...');
    console.log('   - First Name:', firstName);
    console.log('   - Last Name:', lastName);
    console.log('   - Email:', email);
    console.log('   - Phone:', phone || 'Not provided');
    console.log('   - Country:', country || 'Pakistan');
    console.log('   - Role:', role || 'user');
    console.log('   - Role ID:', roleId || 'Not provided');
    console.log('   - Manager ID:', finalManagerId || 'Not provided');
    console.log('   - Company ID:', targetCompanyId);

    const companySub = await prisma.company.findUnique({
      where: { id: targetCompanyId },
      select: {
        subscriptionPlan: true,
        subscriptionStatus: true,
        trialStartDate: true,
        trialEndDate: true,
        subscriptionStartDate: true,
        subscriptionEndDate: true,
      },
    });

    const subPlan = companySub?.subscriptionPlan || 'trial';
    const subStatus = companySub?.subscriptionStatus || 'active';
    const trialEnd = companySub?.trialEndDate || new Date(Date.now() + TRIAL_DAYS * 24 * 60 * 60 * 1000);

    const newUser = await prisma.user.create({
      data: {
        firstName,
        lastName,
        email: normalizedEmail,
        password: hashedPassword,
        phone: normalizedPhone,
        country: country || 'Pakistan',
        role: role || 'user',
        roleId: roleId || null,
        managerId: finalManagerId,
        createdBy: currentUserId,
        companyId: targetCompanyId,
        subscriptionPlan: subPlan,
        subscriptionStatus: subStatus,
        subscriptionStartDate: companySub?.subscriptionStartDate || new Date(),
        subscriptionEndDate: companySub?.subscriptionEndDate || null,
        trialStartDate: subPlan === 'trial' ? (companySub?.trialStartDate || new Date()) : null,
        trialEndDate: subPlan === 'trial' ? trialEnd : null,
        isActive: true
      },
      select: {
        id: true,
        firstName: true,
        lastName: true,
        email: true,
        phone: true,
        role: true,
        roleId: true,
        managerId: true,
        isActive: true,
        createdAt: true,
        subscriptionPlan: true,
        subscriptionStatus: true
      }
    });

    console.log('✅ [createUser] User created successfully:');
    console.log('   - User ID:', newUser.id);
    console.log('   - Name:', newUser.firstName, newUser.lastName);
    console.log('   - Email:', newUser.email);
    console.log('   - Role:', newUser.role);

    // ─── Create Permissions ────────────────────────────────────
    if (permissions && Array.isArray(permissions) && permissions.length > 0) {
      console.log('🔄 [createUser] Creating permissions for user...');
      console.log(`   - ${permissions.length} permissions to create`);
      console.log('   - Permissions:', JSON.stringify(permissions, null, 2));

      try {
        const seen = new Set();
        const permissionData = [];
        for (const p of permissions) {
          const page = normalizePermissionPage(p.page);
          if (!page || seen.has(page)) continue;
          seen.add(page);
          permissionData.push({
            userId: newUser.id,
            page,
            canView: p.canView ?? true,
            canCreate: p.canCreate ?? false,
            canEdit: p.canEdit ?? false,
            canDelete: p.canDelete ?? false
          });
        }

        await prisma.userPermission.createMany({
          data: permissionData,
          skipDuplicates: true
        });

        console.log('✅ [createUser] Permissions created successfully');
      } catch (permError) {
        console.error('⚠️ [createUser] Failed to create permissions:', permError.message);
        console.log('⚠️ [createUser] User was created but permissions failed');
        // Don't throw, user is already created
      }
    } else {
      console.log('📌 [createUser] No permissions provided, skipping');
    }

    try {
      await ensureMembershipForUserCompany(newUser.id, targetCompanyId, {
        role: role || 'user',
        isOwner: false,
        forceRole: true,
      });
    } catch (memError) {
      console.error('⚠️ [createUser] Failed to create company membership:', memError.message);
    }

    try {
      await replaceUserLocations(newUser.id, targetCompanyId, locationIds);
    } catch (locError) {
      console.error('⚠️ [createUser] Failed to assign locations:', locError.message);
      return res.status(locError.statusCode || 400).json({
        success: false,
        message: locError.message || 'Failed to assign locations',
      });
    }

    if (Object.prototype.hasOwnProperty.call(req.body, 'assignedTerminalId')) {
      try {
        const terminalId = await validateAssignedTerminal(
          targetCompanyId,
          req.body.assignedTerminalId,
          locationIds
        );
        await prisma.user.update({
          where: { id: newUser.id },
          data: { assignedTerminalId: terminalId },
        });
      } catch (termError) {
        return res.status(termError.statusCode || 400).json({
          success: false,
          message: termError.message || 'Invalid terminal assignment',
        });
      }
    }

    let emailSent = false;
    try {
      let companyName = 'BisonsTechs';
      const company = await prisma.company.findUnique({
        where: { id: targetCompanyId },
        select: { name: true }
      });
      if (company?.name) companyName = company.name;

      let customRoleName = '';
      if (roleId) {
        const namedRole = await prisma.role.findUnique({
          where: { id: roleId },
          select: { name: true }
        });
        if (namedRole?.name) customRoleName = namedRole.name;
      }

      const invitedBy = [currentUser.firstName, currentUser.lastName]
        .filter(Boolean)
        .join(' ')
        .trim() || currentUser.email;

      console.log('📧 [createUser] Sending invite email to:', email);
      await emailService.sendTeamInviteEmail({
        to: email,
        firstName,
        lastName,
        loginEmail: email,
        password,
        roleLabel: formatRoleLabel(role || newUser.role, customRoleName),
        companyName,
        invitedBy
      });
      emailSent = true;
      console.log('✅ [createUser] Invite email sent successfully');
    } catch (emailError) {
      console.error('⚠️ [createUser] Failed to send invite email:', emailError.message);
    }

    console.log('✅ [createUser] Operation completed successfully');
    console.log('📤 [createUser] Sending response...');
    console.log('═══════════════════════════════════════════════════');

    res.status(201).json({
      success: true,
      emailSent,
      message: emailSent
        ? 'User created. Login details sent to their email.'
        : 'User created, but the invite email could not be sent.',
      data: withAssignedLocations(
        await prisma.user.findUnique({
          where: { id: newUser.id },
          select: {
            id: true,
            firstName: true,
            lastName: true,
            email: true,
            phone: true,
            role: true,
            roleId: true,
            managerId: true,
            isActive: true,
            createdAt: true,
            subscriptionPlan: true,
            subscriptionStatus: true,
            assignedTerminalId: true,
            assignedTerminal: {
              select: { id: true, name: true, code: true, locationId: true },
            },
            ...USER_LOCATION_SELECT,
          },
        })
      )
    });

  } catch (error) {
    console.error('❌ [createUser] Error:', error);
    console.error('❌ [createUser] Error Stack:', error.stack);
    console.error('❌ [createUser] Error Name:', error.name);
    console.log('═══════════════════════════════════════════════════');

    if (error.code === 'P2002') {
      const fields = Array.isArray(error.meta?.target) ? error.meta.target : [];
      const field = fields.includes('email')
        ? 'email'
        : fields.includes('phone')
          ? 'phone number'
          : (fields[0] || 'value');
      return res.status(400).json({
        success: false,
        code: 'DUPLICATE',
        message: `A user already exists with this ${field}.`
      });
    }
    
    res.status(500).json({
      success: false,
      message: 'Server error',
      error: error.message
    });
  }
};
const updateUser = async (req, res) => {
  try {
    const { id } = req.params;
    const currentUserId = req.user.id;
    const {
      firstName,
      lastName,
      email,
      phone,
      country,
      role,
      roleId,
      managerId,
      isActive,
      permissions
    } = req.body;

    const currentUser = await prisma.user.findUnique({
      where: { id: currentUserId },
      select: { 
        id: true,
        role: true,
        email: true,
        firstName: true,
        lastName: true,
        companyId: true
      }
    });

    // ─── Check Authorization (Role or Permission) ───────────────
    const hasRoleAccess = currentUser.role === 'admin' || currentUser.role === 'manager';
    
    let hasPermissionAccess = false;
    if (!hasRoleAccess) {
      const userPermission = await prisma.userPermission.findFirst({
        where: {
          companyId: currentUser.companyId,
          page: '/admin/users',
          canEdit: true
        }
      });
      hasPermissionAccess = !!userPermission;
    }

    if (!hasRoleAccess && !hasPermissionAccess) {
      return res.status(403).json({
        success: false,
        message: 'Not authorized to update users. You need admin/manager role or edit permission.'
      });
    }

    // Check if user exists
    const existingUser = await prisma.user.findUnique({
      where: { id }
    });

    if (!existingUser) {
      return res.status(404).json({
        success: false,
        message: 'User not found'
      });
    }

    // Check if email is being changed and if it already exists
    if (email && email.trim().toLowerCase() !== String(existingUser.email || '').toLowerCase()) {
      const normalizedEmail = email.trim().toLowerCase();
      const emailExists = await prisma.user.findFirst({
        where: {
          email: { equals: normalizedEmail, mode: 'insensitive' },
          NOT: { id }
        }
      });

      if (emailExists) {
        return res.status(400).json({
          success: false,
          code: 'EMAIL_EXISTS',
          message: `A user already exists with this email (${normalizedEmail}).`
        });
      }
    }

    // Update user
    const updatedUser = await prisma.user.update({
      where: { id },
      data: {
        ...(firstName && { firstName }),
        ...(lastName && { lastName }),
        ...(email && { email }),
        ...(phone !== undefined && { phone }),
        ...(country && { country }),
        ...(role && { role }),
        ...(roleId !== undefined && { roleId }),
        ...(managerId !== undefined && { managerId }),
        ...(isActive !== undefined && { isActive })
      },
      select: {
        id: true,
        firstName: true,
        lastName: true,
        email: true,
        phone: true,
        role: true,
        roleId: true,
        isActive: true,
        createdAt: true
      }
    });

    if (Object.prototype.hasOwnProperty.call(req.body, 'locationIds')) {
      // Optional — empty list means company-wide user (no warehouse restriction)
      const nextLocationIds = parseLocationIds(req.body);
      await replaceUserLocations(id, currentUser.companyId, nextLocationIds);
    }

    if (Object.prototype.hasOwnProperty.call(req.body, 'assignedTerminalId')) {
      try {
        let nextLocationIds = parseLocationIds(req.body);
        if (!Object.prototype.hasOwnProperty.call(req.body, 'locationIds')) {
          const rows = await prisma.userLocation.findMany({
            where: { userId: id },
            select: { locationId: true },
          });
          nextLocationIds = rows.map((r) => r.locationId);
        }
        const terminalId = await validateAssignedTerminal(
          currentUser.companyId,
          req.body.assignedTerminalId,
          nextLocationIds
        );
        await prisma.user.update({
          where: { id },
          data: { assignedTerminalId: terminalId },
        });
      } catch (termError) {
        return res.status(termError.statusCode || 400).json({
          success: false,
          message: termError.message || 'Invalid terminal assignment',
        });
      }
    }

    // Update permissions if provided
    if (permissions && Array.isArray(permissions)) {
      // Delete existing permissions
      await prisma.userPermission.deleteMany({
        where: { userId: id }
      });

      // Create new permissions
      await prisma.userPermission.createMany({
        data: permissions.map(p => ({
          userId: id,
          page: p.page,
          canView: p.canView ?? true,
          canCreate: p.canCreate ?? false,
          canEdit: p.canEdit ?? false,
          canDelete: p.canDelete ?? false
        })),
        skipDuplicates: true
      });
    }

    res.status(200).json({
      success: true,
      message: 'User updated successfully',
      data: withAssignedLocations(
        await prisma.user.findUnique({
          where: { id },
          select: {
            id: true,
            firstName: true,
            lastName: true,
            email: true,
            phone: true,
            role: true,
            roleId: true,
            isActive: true,
            createdAt: true,
            assignedTerminalId: true,
            assignedTerminal: {
              select: { id: true, name: true, code: true, locationId: true },
            },
            ...USER_LOCATION_SELECT,
          },
        })
      ),
    });
  } catch (error) {
    console.error('Update user error:', error);
    res.status(500).json({
      success: false,
      message: 'Server error',
      error: error.message
    });
  }
};

const deleteUser = async (req, res) => {
  try {
    const { id } = req.params;
    const currentUserId = req.user.id;

    const currentUser = await prisma.user.findUnique({
      where: { id: currentUserId },
      select: { 
        id: true,
        role: true,
        email: true,
        firstName: true,
        lastName: true,
        companyId: true
      }
    });

    // ─── Check Authorization (Role or Permission) ───────────────
    const hasRoleAccess = currentUser.role === 'admin';
    
    let hasPermissionAccess = false;
    if (!hasRoleAccess) {
      const userPermission = await prisma.userPermission.findFirst({
        where: {
          companyId: currentUser.companyId,
          page: '/admin/users',
          canDelete: true
        }
      });
      hasPermissionAccess = !!userPermission;
    }

    if (!hasRoleAccess && !hasPermissionAccess) {
      return res.status(403).json({
        success: false,
        message: 'Not authorized to delete users. You need admin role or delete permission.'
      });
    }

    // Prevent deleting yourself
    if (id === currentUserId) {
      return res.status(400).json({
        success: false,
        message: 'Cannot delete your own account'
      });
    }

    await prisma.user.delete({
      where: { id }
    });

    res.status(200).json({
      success: true,
      message: 'User deleted successfully'
    });
  } catch (error) {
    console.error('Delete user error:', error);
    res.status(500).json({
      success: false,
      message: 'Server error',
      error: error.message
    });
  }
};

const updateUserPermissions = async (req, res) => {
  try {
    const { id } = req.params;
    const currentUserId = req.user.id;
    const { permissions } = req.body;

    const currentUser = await prisma.user.findUnique({
      where: { id: currentUserId },
      select: { 
        id: true,
        role: true,
        email: true,
        firstName: true,
        lastName: true,
        companyId: true
      }
    });

    // ─── Check Authorization (Role or Permission) ───────────────
    const hasRoleAccess = currentUser.role === 'admin' || currentUser.role === 'manager';
    
    let hasPermissionAccess = false;
    if (!hasRoleAccess) {
      const userPermission = await prisma.userPermission.findFirst({
        where: {
          companyId: currentUser.companyId,
          page: '/admin/users',
          canEdit: true
        }
      });
      hasPermissionAccess = !!userPermission;
    }

    if (!hasRoleAccess && !hasPermissionAccess) {
      return res.status(403).json({
        success: false,
        message: 'Not authorized to update permissions. You need admin/manager role or edit permission.'
      });
    }

    // Delete existing permissions
    await prisma.userPermission.deleteMany({
      where: { userId: id }
    });

    // Create new permissions (normalize Sales Credits key)
    if (permissions && Array.isArray(permissions)) {
      const seen = new Set();
      const rows = [];
      for (const p of permissions) {
        const page = normalizePermissionPage(p.page);
        if (!page || seen.has(page)) continue;
        seen.add(page);
        rows.push({
          userId: id,
          page,
          canView: p.canView ?? true,
          canCreate: p.canCreate ?? false,
          canEdit: p.canEdit ?? false,
          canDelete: p.canDelete ?? false
        });
      }
      if (rows.length > 0) {
        await prisma.userPermission.createMany({
          data: rows,
          skipDuplicates: true
        });
      }
    }

    // Return updated permissions
    const updatedPermissions = await prisma.userPermission.findMany({
      where: { userId: id }
    });

    res.status(200).json({
      success: true,
      message: 'Permissions updated successfully',
      data: updatedPermissions
    });
  } catch (error) {
    console.error('Update permissions error:', error);
    res.status(500).json({
      success: false,
      message: 'Server error',
      error: error.message
    });
  }
};

// ============================================================
// @desc    Get available permission modules/pages (incl. Sales Credits)
// @route   GET /api/admin/users/permissions/catalog
// @access  Private
// ============================================================
const getPermissionCatalog = async (req, res) => {
  try {
    res.status(200).json({
      success: true,
      data: AVAILABLE_PERMISSION_MODULES
    });
  } catch (error) {
    console.error('Get permission catalog error:', error);
    res.status(500).json({
      success: false,
      message: 'Server error',
      error: error.message
    });
  }
};

// ============================================================
// @desc    Get available roles
// @route   GET /api/users/roles
// @access  Private
// ============================================================
const getRoles = async (req, res) => {
  try {
    const roles = await prisma.role.findMany({
      where: { isActive: true },
      select: {
        id: true,
        name: true,
        description: true
      }
    });

    res.status(200).json({
      success: true,
      data: roles
    });
  } catch (error) {
    console.error('Get roles error:', error);
    res.status(500).json({
      success: false,
      message: 'Server error',
      error: error.message
    });
  }
};

const PLATFORM_OWNER_EMAILS = [
  'mfaisalakhan@gmail.com',
  'kashif@gmail.com',
];

function isPlatformOwnerEmail(email) {
  return PLATFORM_OWNER_EMAILS.includes(String(email || '').trim().toLowerCase());
}

const getAllRegisteredUsers = async (req, res) => {
  try {
    const current = await prisma.user.findUnique({
      where: { id: req.user.id },
      select: { email: true },
    });

    if (!isPlatformOwnerEmail(current?.email)) {
      return res.status(403).json({
        success: false,
        message: 'Not authorized to view registered users',
      });
    }

    const users = await prisma.user.findMany({
      select: {
        id: true,
        firstName: true,
        lastName: true,
        email: true,
        phone: true,
        role: true,
        isActive: true,
        organizationName: true,
        country: true,
        createdAt: true,
      },
      orderBy: { createdAt: 'desc' },
    });

    return res.status(200).json({
      success: true,
      data: users,
    });
  } catch (error) {
    console.error('Get registered users error:', error);
    return res.status(500).json({
      success: false,
      message: 'Server error',
      error: error.message,
    });
  }
};

module.exports = {
  getAllUsers,
  getUserById,
  createUser,
  updateUser,
  deleteUser,
  updateUserPermissions,
  getPermissionCatalog,
  getRoles,
  getAllRegisteredUsers,
  AVAILABLE_PERMISSION_MODULES
};
