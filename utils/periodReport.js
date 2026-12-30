// Figures of a period, as shown under "Rapports". THE calculation: the reports
// page (routes/analytics.js) and the cash closing (routes/cashClosings.js) both
// read it here, so the same day always shows the same amounts.
const Entry = require("../models/Entry");
const Expense = require("../models/Expense");
const Sale = require("../models/Sale");
const { EXTERNAL_ENTRY_MATCH, openingMatch } = require("./entryClassification");
const { calculateNetCash } = require("./financialCalculations");
const { VALID_SALE_MATCH, lineAccumulators, saleLineStages } = require("./profitPipeline");
const { businessDateOf } = require("./queryHelpers");

async function aggregatePeriod(createdAt) {
  const saleMatch = { ...VALID_SALE_MATCH, createdAt };
  const [salesResult, entryResult, openingResult, expenseResult] = await Promise.all([
    Sale.aggregate([
      { $match: saleMatch },
      {
        $facet: {
          metrics: [{
            $group: {
              _id: null,
              totalSales: { $sum: 1 },
              totalRevenue: { $sum: "$total" },
              reservations: { $sum: { $cond: [{ $eq: ["$type", "reservation"] }, 1, 0] } },
            },
          }],
          customerCount: [
            {
              $match: {
                $or: [
                  { customerId: { $ne: null } },
                  { "customer.phone": { $nin: [null, ""] } },
                ],
              },
            },
            {
              $group: {
                _id: { $ifNull: ["$customerId", "$customer.phone"] },
              },
            },
            { $count: "total" },
          ],
          products: [
            ...saleLineStages(),
            {
              $group: {
                _id: { productId: "$items.productId", name: "$items.name" },
                quantity: { $sum: "$items.quantity" },
                revenue: { $sum: "$_line.revenue" },
              },
            },
            { $sort: { quantity: -1, revenue: -1 } },
          ],
          units: [
            ...saleLineStages(),
            { $group: { _id: null, ...lineAccumulators() } },
          ],
          productCount: [
            { $unwind: "$items" },
            { $group: { _id: "$items.productId" } },
            { $count: "total" },
          ],
          customers: [
            { $match: { isWalkIn: { $ne: true }, customerId: { $ne: null } } },
            {
              $group: {
                _id: "$customerId",
                name: { $last: "$customer.name" },
                purchases: { $sum: 1 },
                totalSpent: { $sum: "$total" },
              },
            },
            { $sort: { totalSpent: -1 } },
            { $limit: 5 },
          ],
          paymentMethods: [
            { $group: { _id: "$paymentMethod", count: { $sum: 1 }, amount: { $sum: "$total" } } },
            { $sort: { amount: -1 } },
          ],
        },
      },
    ]).allowDiskUse(true),
    Entry.aggregate([
      // The starting cash has its own line: never in this total.
      { $match: { createdAt, status: "active", ...EXTERNAL_ENTRY_MATCH } },
      { $group: { _id: null, count: { $sum: 1 }, amount: { $sum: "$amount" } } },
    ]),
    Entry.aggregate([
      { $match: { createdAt, status: "active", ...openingMatch(businessDateOf(createdAt.$gte)) } },
      { $group: { _id: null, opening: { $sum: "$amount" } } },
    ]),
    Expense.aggregate([
      { $match: { createdAt } },
      {
        $facet: {
          validated: [
            { $match: { status: "validated" } },
            { $group: { _id: null, count: { $sum: 1 }, amount: { $sum: "$amount" } } },
          ],
          statuses: [
            { $group: { _id: "$status", count: { $sum: 1 }, amount: { $sum: "$amount" } } },
          ],
        },
      },
    ]),
  ]);

  const salesFacet = salesResult[0] || {};
  const sales = salesFacet.metrics?.[0] || {
    totalSales: 0,
    totalRevenue: 0,
    reservations: 0,
  };
  const entries = entryResult[0] || { count: 0, amount: 0 };
  const openingCash = openingResult[0]?.opening || 0;
  const expenseFacet = expenseResult[0] || {};
  const validatedExpenses = expenseFacet.validated?.[0] || { count: 0, amount: 0 };

  return {
    totalSales: sales.totalSales,
    totalRevenue: sales.totalRevenue,
    reservationCount: sales.reservations,
    totalCustomers: salesFacet.customerCount?.[0]?.total || 0,
    totalProducts: salesFacet.productCount?.[0]?.total || 0,
    totalEntries: entries.amount,
    entryCount: entries.count,
    openingCash,
    totalValidatedExpenses: validatedExpenses.amount,
    validatedExpenseCount: validatedExpenses.count,
    netCash: calculateNetCash(
      sales.totalRevenue,
      entries.amount,
      validatedExpenses.amount,
      openingCash
    ),
    unitsSold: Number(salesFacet.units?.[0]?.unitsSold) || 0,
    averageTicket: sales.totalSales > 0 ? sales.totalRevenue / sales.totalSales : 0,
    topProducts: (salesFacet.products || []).map((item) => ({
      productId: item._id.productId || null,
      name: item._id.name || "Article inconnu",
      quantity: item.quantity,
      revenue: item.revenue,
    })),
    topCustomers: (salesFacet.customers || []).map((item) => ({
      name: item.name || "Client inconnu",
      purchases: item.purchases,
      totalSpent: item.totalSpent,
    })),
    paymentMethods: salesFacet.paymentMethods || [],
    expenseStatuses: expenseFacet.statuses || [],
  };
}

module.exports = { aggregatePeriod };
