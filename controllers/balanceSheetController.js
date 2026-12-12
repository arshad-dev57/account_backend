// controllers/balanceSheetController.js

const prisma = require('../prisma/client');
const { buildBalanceSheetFromLedger } = require('../utils/balanceSheetHelper');
function priorYearCutoff(asOf) {
  const cutoff = new Date(asOf);
  const day = cutoff.getUTCDate();
  cutoff.setUTCDate(1);
  cutoff.setUTCFullYear(cutoff.getUTCFullYear() - 1);
  const lastDay = new Date(Date.UTC(cutoff.getUTCFullYear(), cutoff.getUTCMonth() + 1, 0)).getUTCDate();
  cutoff.setUTCDate(Math.min(day, lastDay));
  return cutoff;
}

exports.getBalanceSheet = async (req, res) => {
  try {
    const { period, asOfDate, fiscalYearId, startDate, endDate, locationId, includeComparison } = req.query;
    const userId = req.user.id;
    const companyId = req.companyIdFilter ?? req.user.companyId;

    if (!companyId) {
      return res.status(400).json({
        success: false,
        message: 'Company context is required'
      });
    }
    const data = await buildBalanceSheetFromLedger(
      userId,
      companyId,
      period || 'All Time',
      asOfDate || null,
      fiscalYearId || null,
      startDate || null,
      endDate || null,
      locationId || null
    );

    if (includeComparison === 'true') {
      const cutoff = priorYearCutoff(data.asOfDate);
      const cutoffDay = new Date(cutoff);
      cutoffDay.setUTCHours(0, 0, 0, 0);
      const priorFiscalYear = typeof companyId === 'string'
        ? await prisma.fiscalYear.findFirst({
            where: { companyId, startDate: { lte: cutoff }, endDate: { gte: cutoffDay } },
            orderBy: { startDate: 'desc' },
            select: { id: true }
          })
        : null;

      data.comparisonDate = cutoff;
      data.comparison = priorFiscalYear
        ? await buildBalanceSheetFromLedger(
            userId, companyId, period || 'All Time', cutoff, priorFiscalYear.id,
            null, null, locationId || null, { historicalComparison: true }
          )
        : null;
    }

    res.status(200).json({
      success: true,
      data
    });
  } catch (error) {
    console.error('Error generating balance sheet:', error);
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
};

exports.getSummary = async (req, res) => {
  try {
    const { fiscalYearId, startDate, endDate, asOfDate, locationId } = req.query;
    const userId = req.user.id;
    const companyId = req.companyIdFilter ?? req.user.companyId;

    if (!companyId) {
      return res.status(400).json({
        success: false,
        message: 'Company context is required'
      });
    }

    const data = await buildBalanceSheetFromLedger(
      userId,
      companyId,
      'All Time',
      asOfDate || null,
      fiscalYearId || null,
      startDate || null,
      endDate || null,
      locationId || null
    );

    const summaryData = {
      asOfDate: data.asOfDate,
      totalAssets: data.totals.totalAssets,
      totalLiabilities: data.totals.totalLiabilities,
      totalEquity: data.totals.totalEquity,
      isBalanced: data.isBalanced,
      difference: data.difference
    };

    res.status(200).json({
      success: true,
      data: summaryData
    });
  } catch (error) {
    console.error('Error generating balance sheet summary:', error);
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
};

exports.getBalanceSheetByDate = async (req, res) => {
  try {
    const { date } = req.params;
    const { fiscalYearId, startDate, endDate, locationId } = req.query;
    const userId = req.user.id;
    const companyId = req.companyIdFilter ?? req.user.companyId;

    if (!companyId) {
      return res.status(400).json({
        success: false,
        message: 'Company context is required'
      });
    }

    const data = await buildBalanceSheetFromLedger(
      userId,
      companyId,
      'All Time',
      date,
      fiscalYearId || null,
      startDate || null,
      endDate || null,
      locationId || null
    );

    const assets = [];
    const liabilities = [];
    const equity = [];

    Object.entries(data.assets).forEach(([category, items]) => {
      items.forEach((item) => {
        assets.push({
          code: item.code,
          name: `${category} - ${item.name}`,
          balance: item.balance
        });
      });
    });

    Object.entries(data.liabilities).forEach(([category, items]) => {
      items.forEach((item) => {
        liabilities.push({
          code: item.code,
          name: `${category} - ${item.name}`,
          balance: item.balance
        });
      });
    });

    (data.equity.owners || []).forEach((item) => {
      equity.push({
        code: item.code,
        name: item.name,
        balance: item.balance
      });
    });

    const responseData = {
      asOfDate: data.asOfDate,
      assets: { total: data.totals.totalAssets, items: assets },
      liabilities: { total: data.totals.totalLiabilities, items: liabilities },
      equity: { total: data.totals.totalEquity, items: equity },
      isBalanced: data.isBalanced,
      difference: data.difference
    };

    res.status(200).json({
      success: true,
      data: responseData
    });
  } catch (error) {
    console.error('Error generating balance sheet by date:', error);
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
};

exports.getAssetsBreakdown = async (req, res) => {
  try {
    const { asOfDate, fiscalYearId, startDate, endDate, locationId } = req.query;
    const userId = req.user.id;
    const companyId = req.companyIdFilter ?? req.user.companyId;

    if (!companyId) {
      return res.status(400).json({
        success: false,
        message: 'Company context is required'
      });
    }

    const data = await buildBalanceSheetFromLedger(
      userId,
      companyId,
      'All Time',
      asOfDate || null,
      fiscalYearId || null,
      startDate || null,
      endDate || null,
      locationId || null
    );

    let currentAssets = 0;
    let fixedAssets = 0;
    let otherAssets = 0;
    const assetDetails = [];

    Object.entries(data.assets).forEach(([category, items]) => {
      items.forEach((item) => {
        assetDetails.push({
          code: item.code,
          name: item.name,
          parentAccount: item.parent || category,
          balance: item.balance
        });
        if (category === 'current') currentAssets += item.balance;
        else if (category === 'fixed') fixedAssets += item.balance;
        else otherAssets += item.balance;
      });
    });

    const responseData = {
      asOfDate: data.asOfDate,
      currentAssets,
      fixedAssets,
      otherAssets,
      totalAssets: data.totals.totalAssets,
      details: assetDetails
    };

    res.status(200).json({
      success: true,
      data: responseData
    });
  } catch (error) {
    console.error('Error generating assets breakdown:', error);
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
};

exports.getLiabilitiesBreakdown = async (req, res) => {
  try {
    const { asOfDate, fiscalYearId, startDate, endDate, locationId } = req.query;
    const userId = req.user.id;
    const companyId = req.companyIdFilter ?? req.user.companyId;

    if (!companyId) {
      return res.status(400).json({
        success: false,
        message: 'Company context is required'
      });
    }

    const data = await buildBalanceSheetFromLedger(
      userId,
      companyId,
      'All Time',
      asOfDate || null,
      fiscalYearId || null,
      startDate || null,
      endDate || null,
      locationId || null
    );

    let currentLiabilities = 0;
    let longTermLiabilities = 0;
    const liabilityDetails = [];

    Object.entries(data.liabilities).forEach(([category, items]) => {
      items.forEach((item) => {
        liabilityDetails.push({
          code: item.code,
          name: item.name,
          parentAccount: item.parent || category,
          balance: item.balance
        });
        if (category === 'current') currentLiabilities += item.balance;
        else if (category === 'longTerm') longTermLiabilities += item.balance;
      });
    });

    const responseData = {
      asOfDate: data.asOfDate,
      currentLiabilities,
      longTermLiabilities,
      equity: data.totals.totalEquity,
      totalLiabilities: data.totals.totalLiabilities,
      totalEquityAndLiabilities: data.totals.totalLiabilitiesAndEquity,
      details: liabilityDetails
    };

    res.status(200).json({
      success: true,
      data: responseData
    });
  } catch (error) {
    console.error('Error generating liabilities breakdown:', error);
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
};
