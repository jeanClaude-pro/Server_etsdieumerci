const express = require("express");
const router = express.Router();
const Expense = require("../models/Expense");
const Creditor = require("../models/Creditor");
const mongoose = require("mongoose");
const authMiddleware = require("../middleware/auth");
const { requireAction, requireAdmin, requireCashDesk, requirePageAccess } = require("../utils/accessPolicy");
const { limitHistoryToToday, limitRecordToToday } = require("../utils/historyScope");
const { publicError, sendEmail } = require("../utils/emailService");
const { requestKeyOf, withoutRequestKey } = require("../utils/requestKey");
const { RATE_CHANGED, usesCurrentRate } = require("../utils/currentRate");
const { normalizeAmountSnapshot } = require("../utils/salePricing");
const { UNSUPPORTED_PAYMENT_METHOD, expensePaymentFilter, expensePaymentMethod } = require("../utils/paymentMethods");
const { calculateValidationRate } = require("../utils/financialCalculations");
const { EXPENSE_SUMMARY, amountTotals, dailyTotals } = require("../utils/recordTotals");
const { round2 } = require("../utils/profitPipeline");
const { enqueueNotification } = require("../utils/notifications/service");
const { requireAdminApproval } = require("../utils/changeRequests");
const { rateLimit } = require("express-rate-limit");
const receipts = require("../utils/expenseReceipts");
const {
  buildTimeframeFilter: buildBusinessTimeframeFilter,
  paginationMetadata,
  parsePagination,
} = require("../utils/queryHelpers");

// ✅ CREATE EMAIL TRANSPORTER
// Message composition stays with the expense workflow. Transport selection,
// test isolation, timeouts, retries and deduplication are centralized.
const transporter = { sendMail: sendEmail };

const escapeRegex = (value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The author: `requestedBy` is the account; older records only kept a name. */
const isAuthor = (expense, user) => (expense.requestedBy
  ? String(expense.requestedBy) === String(user?.id)
  : [user?.username, user?.id].filter(Boolean).includes(expense.recordedBy));

// ==================== TIME FRAME HELPER FUNCTIONS ====================

/**
 * Build date range filter based on timeframe parameters
 * Follows priority: custom range > specific day > month > year > today
 * @param {Object} query - Request query parameters
 * @returns {Object} MongoDB date filter { createdAt: { $gte, $lte } }
 */
function buildTimeframeFilter(query) {
  return buildBusinessTimeframeFilter(query);
}

/**
 * Get human-readable timeframe description
 */
function getTimeframeDescription(query) {
  const { from, to, date, year, month } = query;
  
  if (from || to) {
    return `Custom range: ${from || 'Beginning'} to ${to || 'Now'}`;
  }
  if (date) {
    return `Day: ${date}`;
  }
  if (year && month) {
    return `Month: ${year}-${String(month).padStart(2, '0')}`;
  }
  if (year) {
    return `Year: ${year}`;
  }
  return 'Today (default)';
}

// ✅ EMAIL FUNCTIONS
async function sendExpenseNotification(expense) {
  try {
    const adminEmails = process.env.ADMIN_EMAILS ? 
      process.env.ADMIN_EMAILS.split(',') : 
      [process.env.DEFAULT_ADMIN_EMAIL || "admin@example.com"];
    
    const formattedAmount = new Intl.NumberFormat('fr-FR', {
      style: 'currency',
      currency: 'USD'
    }).format(expense.amount);
    
    const mailOptions = {
      from: process.env.EMAIL_FROM || "noreply@expenses.com",
      to: adminEmails,
      subject: `[NOUVELLE DÉPENSE] ${expense.expenseId} - ${expense.reason}`,
      html: `
        <!DOCTYPE html>
        <html>
        <head>
          <style>
            body { font-family: Arial, sans-serif; line-height: 1.6; color: #333; }
            .container { max-width: 600px; margin: 0 auto; padding: 20px; }
            .header { background-color: #4a6fa5; color: white; padding: 20px; text-align: center; }
            .content { background-color: #f9f9f9; padding: 20px; border: 1px solid #ddd; }
            .detail { margin-bottom: 10px; }
            .label { font-weight: bold; color: #555; }
            .footer { margin-top: 20px; padding-top: 20px; border-top: 1px solid #ddd; color: #777; font-size: 12px; }
            .action { background-color: #d4edda; border: 1px solid #c3e6cb; padding: 10px; border-radius: 4px; margin: 10px 0; }
          </style>
        </head>
        <body>
          <div class="container">
            <div class="header">
              <h2>Nouvelle Dépense Créée</h2>
              <p>Dépense ID: ${expense.expenseId}</p>
            </div>
            <div class="content">
              <div class="detail"><span class="label">Statut:</span> <strong>EN ATTENTE</strong></div>
              <div class="detail"><span class="label">Raison:</span> ${expense.reason}</div>
              <div class="detail"><span class="label">Bénéficiaire:</span> ${expense.recipientName}</div>
              <div class="detail"><span class="label">Téléphone:</span> ${expense.recipientPhone}</div>
              <div class="detail"><span class="label">Montant:</span> ${formattedAmount}</div>
              <div class="detail"><span class="label">Méthode de paiement:</span> ${expense.paymentMethod}</div>
              <div class="detail"><span class="label">Enregistré par:</span> ${expense.recordedBy}</div>
              <div class="detail"><span class="label">Date:</span> ${new Date(expense.createdAt).toLocaleString('fr-FR')}</div>
              
              <div class="action">
                <strong>Action Requise:</strong> Veuillez valider ou rejeter cette dépense dans le système.
              </div>
              
              <p><a href="${process.env.APP_URL || 'http://localhost:3000'}/expenses">Cliquez ici pour accéder au système</a></p>
            </div>
            <div class="footer">
              <p>Cet email a été envoyé automatiquement par le système de gestion des dépenses.</p>
              <p>Ne pas répondre à cet email.</p>
            </div>
          </div>
        </body>
        </html>
      `
    };
    
    const delivery = await transporter.sendMail(mailOptions);
    if (delivery.status === "sent") console.log(`New expense notification email sent for ${expense.expenseId}`);
    return delivery;
  } catch (error) {
    console.error("Error sending expense notification email:", publicError(error));
    return { status: "failed", error: publicError(error) };
  }
}

async function sendExpenseUpdateNotification(expense, updatedBy, updateReason) {
  try {
    const adminEmails = process.env.ADMIN_EMAILS ? 
      process.env.ADMIN_EMAILS.split(',') : 
      [process.env.DEFAULT_ADMIN_EMAIL || "admin@example.com"];
    
    const formattedAmount = new Intl.NumberFormat('fr-FR', {
      style: 'currency',
      currency: 'USD'
    }).format(expense.amount);
    
    const mailOptions = {
      from: process.env.EMAIL_FROM || "noreply@expenses.com",
      to: adminEmails,
      subject: `[MISE À JOUR] Dépense ${expense.expenseId} mise à jour`,
      html: `
        <!DOCTYPE html>
        <html>
        <head>
          <style>
            body { font-family: Arial, sans-serif; line-height: 1.6; color: #333; }
            .container { max-width: 600px; margin: 0 auto; padding: 20px; }
            .header { background-color: #4a6fa5; color: white; padding: 20px; text-align: center; }
            .content { background-color: #f9f9f9; padding: 20px; border: 1px solid #ddd; }
            .detail { margin-bottom: 10px; }
            .label { font-weight: bold; color: #555; }
            .footer { margin-top: 20px; padding-top: 20px; border-top: 1px solid #ddd; color: #777; font-size: 12px; }
            .warning { background-color: #fff3cd; border: 1px solid #ffc107; padding: 10px; border-radius: 4px; margin: 10px 0; }
          </style>
        </head>
        <body>
          <div class="container">
            <div class="header">
              <h2>Mise à Jour de Dépense</h2>
              <p>Dépense ID: ${expense.expenseId}</p>
            </div>
            <div class="content">
              <div class="detail"><span class="label">Statut:</span> ${expense.status}</div>
              <div class="detail"><span class="label">Raison:</span> ${expense.reason}</div>
              <div class="detail"><span class="label">Bénéficiaire:</span> ${expense.recipientName}</div>
              <div class="detail"><span class="label">Montant:</span> ${formattedAmount}</div>
              <div class="detail"><span class="label">Méthode de paiement:</span> ${expense.paymentMethod}</div>
              <div class="detail"><span class="label">Mis à jour par:</span> ${updatedBy}</div>
              <div class="detail"><span class="label">Raison de la mise à jour:</span> ${updateReason || 'Non spécifiée'}</div>
              <div class="detail"><span class="label">Date de mise à jour:</span> ${new Date().toLocaleString('fr-FR')}</div>
              
              <div class="warning">
                <strong>⚠️ Note:</strong> Cette dépense a été modifiée. Veuillez vérifier les détails mis à jour.
              </div>
            </div>
            <div class="footer">
              <p>Cet email a été envoyé automatiquement par le système de gestion des dépenses.</p>
              <p>Ne pas répondre à cet email.</p>
            </div>
          </div>
        </body>
        </html>
      `
    };
    
    const delivery = await transporter.sendMail(mailOptions);
    if (delivery.status === "sent") console.log(`Update notification email sent for expense ${expense.expenseId}`);
    return delivery;
  } catch (error) {
    console.error("Error sending update notification email:", publicError(error));
    return { status: "failed", error: publicError(error) };
  }
}

async function sendExpenseDeletionNotification(expenseInfo, deletedBy) {
  try {
    const adminEmails = process.env.ADMIN_EMAILS ? 
      process.env.ADMIN_EMAILS.split(',') : 
      [process.env.DEFAULT_ADMIN_EMAIL || "admin@example.com"];
    
    const formattedAmount = new Intl.NumberFormat('fr-FR', {
      style: 'currency',
      currency: 'USD'
    }).format(expenseInfo.amount);
    
    const mailOptions = {
      from: process.env.EMAIL_FROM || "noreply@expenses.com",
      to: adminEmails,
      subject: `[SUPPRESSION] Dépense ${expenseInfo.expenseId} supprimée`,
      html: `
        <!DOCTYPE html>
        <html>
        <head>
          <style>
            body { font-family: Arial, sans-serif; line-height: 1.6; color: #333; }
            .container { max-width: 600px; margin: 0 auto; padding: 20px; }
            .header { background-color: #dc3545; color: white; padding: 20px; text-align: center; }
            .content { background-color: #f9f9f9; padding: 20px; border: 1px solid #ddd; }
            .detail { margin-bottom: 10px; }
            .label { font-weight: bold; color: #555; }
            .footer { margin-top: 20px; padding-top: 20px; border-top: 1px solid #ddd; color: #777; font-size: 12px; }
            .alert { background-color: #f8d7da; border: 1px solid #f5c6cb; padding: 10px; border-radius: 4px; margin: 10px 0; }
          </style>
        </head>
        <body>
          <div class="container">
            <div class="header">
              <h2>Suppression de Dépense</h2>
              <p>Dépense ID: ${expenseInfo.expenseId}</p>
            </div>
            <div class="content">
              <div class="alert">
                <strong>⚠️ ALERTE:</strong> Cette dépense a été supprimée définitivement du système.
              </div>
              
              <div class="detail"><span class="label">Ancien statut:</span> ${expenseInfo.status}</div>
              <div class="detail"><span class="label">Raison:</span> ${expenseInfo.reason}</div>
              <div class="detail"><span class="label">Bénéficiaire:</span> ${expenseInfo.recipientName}</div>
              <div class="detail"><span class="label">Montant:</span> ${formattedAmount}</div>
              <div class="detail"><span class="label">Supprimé par:</span> ${deletedBy}</div>
              <div class="detail"><span class="label">Date de suppression:</span> ${new Date().toLocaleString('fr-FR')}</div>
              
              <p><strong>Note:</strong> Cette action est permanente et ne peut pas être annulée.</p>
            </div>
            <div class="footer">
              <p>Cet email a été envoyé automatiquement par le système de gestion des dépenses.</p>
              <p>Ne pas répondre à cet email.</p>
            </div>
          </div>
        </body>
        </html>
      `
    };
    
    const delivery = await transporter.sendMail(mailOptions);
    if (delivery.status === "sent") console.log(`Deletion notification email sent for expense ${expenseInfo.expenseId}`);
    return delivery;
  } catch (error) {
    console.error("Error sending deletion notification email:", publicError(error));
    return { status: "failed", error: publicError(error) };
  }
}

// Helper function to sanitize input
function sanitizeInput(input) {
  return String(input || "").trim();
}

// Helper to check if user is admin
function isAdminUser(user) {
  return user && (user.role === 'admin' || user.isAdmin === true);
}

// ==================== ADMINISTRATOR APPROVAL ====================
// Every change to an existing cash-out made by a non-administrator (edit,
// deletion, validation, rejection) is held until an administrator approves
// it. These checks mirror the handlers so a request that could never be
// applied is refused at once instead of reaching the queue.
const EXPENSE_PAGES = ["/sortie", "/sortiehistory"];

function expenseSnapshot(expense) {
  if (!expense) return null;
  return {
    reason: expense.reason,
    recipientName: expense.recipientName,
    recipientPhone: expense.recipientPhone,
    amount: expense.enteredAmount ?? expense.amount,
    currency: expense.enteredCurrency || "USD",
    paymentMethod: expense.paymentMethod,
    status: expense.status,
  };
}

async function loadExpenseForRequest(req) {
  const expense = await Expense.findById(req.params.id).lean();
  if (!expense) return { problem: { status: 404, error: "Expense not found" } };
  if (expense.expenseType === "repayment" && expense.repaymentAppliedAt) {
    return { problem: { status: 409, error: "Applied repayments cannot be deleted" } };
  }
  return { expense };
}

const expenseApproval = {
  update: {
    resourceType: "expense",
    pages: EXPENSE_PAGES,
    async prepare(req) {
      const { reason, recipientName, recipientPhone, amount, paymentMethod, updateReason } = req.body || {};
      if (!reason || !recipientName || !recipientPhone || !amount) {
        return { status: 400, error: "Reason, recipientName, recipientPhone, and amount are required" };
      }
      const value = parseFloat(amount);
      if (!Number.isFinite(value) || value <= 0) return { status: 400, error: "Amount must be a positive number" };
      const { expense, problem } = await loadExpenseForRequest(req);
      if (problem) return problem;
      if (expense.expenseType === "repayment") {
        return { status: 409, error: "Repayment expenses are immutable; reject a pending request and create a new one" };
      }
      if (expense.status !== "pending") return { status: 403, error: "Only administrators can edit validated or rejected expenses" };
      if (!isAuthor(expense, req.user)) return { status: 403, error: "You can only edit your own pending expenses" };
      const method = expensePaymentMethod(paymentMethod, expense.paymentMethod);
      if (!method) return { status: 400, ...UNSUPPORTED_PAYMENT_METHOD };
      const sameAmount = Number(expense.enteredAmount ?? expense.amount) === value;
      return {
        resourceId: expense._id,
        reference: expense.expenseId,
        before: expenseSnapshot(expense),
        after: {
          reason: sanitizeInput(reason),
          recipientName: sanitizeInput(recipientName),
          recipientPhone: sanitizeInput(recipientPhone).replace(/\s+/g, ""),
          amount: value,
          currency: req.body.enteredCurrency || (sameAmount ? expense.enteredCurrency || "USD" : "USD"),
          paymentMethod: method,
          status: expense.status,
        },
        reason: updateReason,
      };
    },
  },
  remove: {
    resourceType: "expense",
    pages: EXPENSE_PAGES,
    async prepare(req) {
      const { expense, problem } = await loadExpenseForRequest(req);
      if (problem) return problem;
      if (expense.status !== "pending") {
        return { status: 400, error: `Cannot delete ${expense.status} expense via this route. Only pending expenses can be deleted. Use /admin route for admin deletion.` };
      }
      if (!isAuthor(expense, req.user) && !req.user?.canValidate) {
        return { status: 403, error: "You can only delete your own pending expenses" };
      }
      return { resourceId: expense._id, reference: expense.expenseId, before: expenseSnapshot(expense), after: null };
    },
  },
  validate: {
    resourceType: "expense",
    pages: EXPENSE_PAGES,
    async prepare(req) {
      if (!req.user?.canValidate) return { status: 403, error: "Seul un administrateur peut valider une dépense" };
      const { expense, problem } = await loadExpenseForRequest(req);
      if (problem) return problem;
      if (expense.status === "validated") return { status: 409, error: "Expense is already validated" };
      if (expense.status !== "pending") return { status: 400, error: "Cannot validate a rejected expense" };
      return {
        resourceId: expense._id,
        reference: expense.expenseId,
        before: expenseSnapshot(expense),
        after: { ...expenseSnapshot(expense), status: "validated" },
        reason: req.body?.notes,
      };
    },
  },
  reject: {
    resourceType: "expense",
    pages: EXPENSE_PAGES,
    async prepare(req) {
      if (!req.user?.canValidate) return { status: 403, error: "Seul un administrateur peut rejeter une dépense" };
      if (!req.body?.reason) return { status: 400, error: "Rejection reason is required" };
      const { expense, problem } = await loadExpenseForRequest(req);
      if (problem) return problem;
      if (expense.status === "rejected") return { status: 400, error: "Expense is already rejected" };
      if (expense.status === "validated") return { status: 400, error: "Cannot reject a validated expense" };
      return {
        resourceId: expense._id,
        reference: expense.expenseId,
        before: expenseSnapshot(expense),
        after: { ...expenseSnapshot(expense), status: "rejected" },
        reason: req.body.reason,
      };
    },
  },
};

// ==================== MAIN EXPENSES ENDPOINT (TIME FRAME PAGINATION) ====================

/** 
 * GET /api/expenses
 * Timeframe-based pagination (no numeric pagination)
 * Priority: custom range > specific day > month > year > today (default)
 */
router.get("/", authMiddleware, requirePageAccess("/sortie", "/sortiehistory"), limitHistoryToToday, async (req, res) => {
  try {
    const { 
      status, 
      paymentMethod, 
      search,
      recordedBy
    } = req.query;
    
    // Build the main filter object
    const filter = {};
    
    // 1. Apply timeframe filter (priority order handled in buildTimeframeFilter)
    try {
      const timeframeFilter = buildTimeframeFilter(req.query);
      Object.assign(filter, timeframeFilter);
    } catch (timeframeError) {
      return res.status(400).json({ 
        error: timeframeError.message,
        suggestion: "Use valid date formats: YYYY-MM-DD for dates, YYYY for year, MM for month (01-12)"
      });
    }
    
    // 2. Apply status filter if provided, otherwise use default
    if (status) {
      if (status === 'all') {
        // Include all statuses
        filter.status = { $in: ["pending", "validated", "rejected"] };
      } else if (["pending", "validated", "rejected"].includes(status)) {
        filter.status = status;
      } else {
        return res.status(400).json({ error: "Invalid status. Use 'pending', 'validated', 'rejected', or 'all'" });
      }
    } else {
      // Default: include all statuses
      filter.status = { $in: ["pending", "validated", "rejected"] };
    }
    
    // 3. Apply payment method filter if provided
    const methodFilter = expensePaymentFilter(paymentMethod);
    if (methodFilter) filter.paymentMethod = methodFilter;
    
    // 4. Apply recordedBy filter if provided
    if (recordedBy) {
      filter.recordedBy = { $regex: escapeRegex(recordedBy), $options: "i" };
    }
    
    // 5. Apply search filter if provided
    if (search) {
      const text = { $regex: escapeRegex(String(search).trim().slice(0, 100)), $options: "i" };
      filter.$or = [{ reason: text }, { recipientName: text }, { expenseId: text }, { recipientPhone: text }, { recordedBy: text }];
    }

    const { page, limit, skip } = parsePagination(req.query);
    const [expenses, total, summaryResult] = await Promise.all([
      Expense.find(filter)
        .select("-__v")
        .sort({ createdAt: -1, _id: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      Expense.countDocuments(filter),
      Expense.aggregate([
        { $match: filter },
        EXPENSE_SUMMARY,
      ]),
    ]);

    // Generate timeframe metadata
    const timeframeDescription = getTimeframeDescription(req.query);
    const timeframeFilter = buildTimeframeFilter(req.query);

    const totals = summaryResult[0] || {
      pendingCount: 0,
      pendingAmount: 0,
      validatedCount: 0,
      validatedAmount: 0,
      rejectedCount: 0,
      rejectedAmount: 0,
      averageAmount: 0,
    };

    // Prepare response with timeframe metadata
    const response = {
      success: true,
      data: expenses,
      pagination: paginationMetadata(page, limit, total),
      timeframe: {
        description: timeframeDescription,
        start: timeframeFilter.createdAt.$gte.toISOString(),
        end: timeframeFilter.createdAt.$lte.toISOString(),
        query: {
          from: req.query.from || null,
          to: req.query.to || null,
          date: req.query.date || null,
          year: req.query.year || null,
          month: req.query.month || null
        }
      },
      summary: {
        totalRecords: total,
        // What the cash really spent: a rejected or waiting expense is no expense.
        totalAmount: round2(totals.validatedAmount),
        pending: {
          count: totals.pendingCount,
          amount: round2(totals.pendingAmount)
        },
        validated: {
          count: totals.validatedCount,
          amount: round2(totals.validatedAmount)
        },
        rejected: {
          count: totals.rejectedCount,
          amount: round2(totals.rejectedAmount)
        },
        averageAmount: round2(totals.averageAmount),
        validationRate: calculateValidationRate(totals.validatedCount, total),
      },
      filtersApplied: {
        status: status || 'default (all statuses)',
        paymentMethod: paymentMethod || 'none',
        recordedBy: recordedBy || 'none',
        search: search || 'none'
      },
      // Performance warning for large datasets
      performanceNote: total > 1000 
        ? `Large dataset (${total} records). Consider using a more specific timeframe.`
        : null
    };

    res.json(response);
    
  } catch (error) {
    console.error("Error fetching expenses with timeframe pagination:", error);
    
    // Handle specific error types
    if (error.message.includes("Invalid date format") || 
        error.message.includes("Invalid year") || 
        error.message.includes("Invalid month")) {
      return res.status(400).json({ 
        error: error.message,
        validFormats: {
          date: "YYYY-MM-DD (e.g., 2024-12-25)",
          month: "year=YYYY&month=MM (e.g., year=2024&month=12)",
          year: "year=YYYY (e.g., year=2024)",
          customRange: "from=YYYY-MM-DD&to=YYYY-MM-DD"
        }
      });
    }
    
    res.status(500).json({ 
      error: "Failed to fetch expenses",
      suggestion: "Check your query parameters and try again"
    });
  }
});

// ==================== ALL OTHER ROUTES ====================

/** ---------- CREATE EXPENSE ---------- **/
router.post("/", authMiddleware, requirePageAccess("/sortie"), async (req, res) => {
  try {
    const { reason, recipientName, recipientPhone, amount, paymentMethod, notes, recordedBy } = req.body;

    // Validation
    const isRepayment = req.body.expenseType === "repayment";
    if (!reason || !recipientName || (!isRepayment && !recipientPhone) || !amount || (isRepayment && !req.body.creditorId)) {
      return res.status(400).json({ 
        error: "Reason, recipientName, recipientPhone, and amount are required" 
      });
    }

    let amountSnapshot;
    try {
      amountSnapshot = normalizeAmountSnapshot(req.body);
    } catch (snapshotError) {
      return res.status(400).json({ 
        error: snapshotError.message
      });
    }

    // Sanitize inputs
    const sanitizedReason = sanitizeInput(reason);
    const sanitizedRecipientName = sanitizeInput(recipientName);
    const sanitizedRecipientPhone = sanitizeInput(recipientPhone || (isRepayment ? "N/A" : "")).replace(/\s+/g, "");
    const sanitizedNotes = sanitizeInput(notes);
    // The author is the authenticated user, never a name sent by the client.
    const sanitizedRecordedBy = sanitizeInput(req.user?.username || req.user?.id || "Unknown");
    if (recordedBy && req.user?.username && recordedBy !== req.user.username) {
      res.locals.audit = { identityMismatch: true, summary: { claimedRecordedBy: String(recordedBy).slice(0, 80) } };
    }

    const normalizedPM = expensePaymentMethod(paymentMethod);
    if (!normalizedPM) return res.status(400).json(UNSUPPORTED_PAYMENT_METHOD);

    const requestKey = requestKeyOf(req);
    // An answer lost on the way: the same expense is recorded once.
    const recorded = () => Expense.findOne({ requestedBy: req.user._id, requestKey });
    const previous = requestKey ? await recorded() : null;
    if (previous) return res.status(200).json(previous);

    if (!(await usesCurrentRate(amountSnapshot.exchangeRate))) return res.status(409).json(RATE_CHANGED);

    // Generate unique expense ID
    const expenseId = `EXP-${Date.now()}-${Math.random()
      .toString(36)
      .substr(2, 5)
      .toUpperCase()}`;

    let creditor = null;
    if (isRepayment) {
      creditor = await Creditor.findOne({ _id: req.body.creditorId, isActive: true }).select("name type remainingBalance").lean();
      if (!creditor) return res.status(400).json({ error: "Selected creditor is unavailable" });
      if (creditor.remainingBalance + 1e-9 < amountSnapshot.amountUSD) return res.status(409).json({ error: "Repayment exceeds the available debt" });
    }
    const actorId = req.user?._id || req.user?.id;
    const autoValidate = req.user?.role === "admin";
    const now = new Date();
    const expenseData = {
      expenseId,
      reason: sanitizedReason,
      recipientName: sanitizedRecipientName,
      recipientPhone: sanitizedRecipientPhone,
      ...amountSnapshot,
      paymentMethod: normalizedPM,
      recordedBy: sanitizedRecordedBy,
      notes: sanitizedNotes,
      status: autoValidate ? "validated" : "pending",
      expenseType: isRepayment ? "repayment" : "normal",
      creditorId: creditor?._id || null,
      creditorSnapshot: creditor ? { name: creditor.name, type: creditor.type } : undefined,
      requestedBy: actorId,
      ...(requestKey ? { requestKey } : {}),
      validatedBy: autoValidate ? sanitizeInput(req.user?.username || actorId) : null,
      validatedAt: autoValidate ? now : null,
      ...(autoValidate ? { payout: receipts.newPayout() } : {}),
      repaymentAppliedAt: autoValidate && isRepayment ? now : null,
      repaymentAppliedBy: autoValidate && isRepayment ? actorId : null
    };

    const session = await mongoose.startSession();
    let savedExpense;
    try {
      await session.withTransaction(async () => {
        if (autoValidate && isRepayment) {
          const updated = await Creditor.findOneAndUpdate(
            { _id: creditor._id, isActive: true, remainingBalance: { $gte: amountSnapshot.amountUSD } },
            { $inc: { remainingBalance: -amountSnapshot.amountUSD, totalRepaid: amountSnapshot.amountUSD }, $set: { updatedBy: actorId } },
            { returnDocument: "after", session }
          );
          if (!updated) throw Object.assign(new Error("Repayment exceeds the available debt"), { status: 409 });
        }
        [savedExpense] = await Expense.create([expenseData], { session });
        // Pending (needs approval) or recorded directly by an administrator;
        // an administrator's repayment is applied at once to the debt.
        const notification = !autoValidate
          ? ["expense.approval_requested", { kind: isRepayment ? "repayment" : "expense" }]
          : isRepayment
            ? ["debt.repayment_applied", { creditorName: creditor?.name }]
            : ["expense.recorded", {}];
        await enqueueNotification(notification[0], {
          resourceId: isRepayment && autoValidate ? creditor._id : savedExpense._id,
          occurrence: String(savedExpense._id),
          params: { ...notification[1], expenseId: savedExpense.expenseId, actor: req.user?.username },
          actor: actorId,
        }, { session });
      });
    } catch (saveError) {
      const winner = saveError?.code === 11000 && requestKey ? await recorded() : null;
      if (!winner) throw saveError;
      return res.status(200).json(winner);
    } finally { await session.endSession(); }

    // Send email notification
    if (!autoValidate) await sendExpenseNotification(savedExpense);

    return res.status(201).json(withoutRequestKey(savedExpense));
  } catch (error) {
    console.error("Error creating expense:", error);
    if (error.name === "ValidationError") {
      const errors = Object.values(error.errors).map((e) => e.message);
      return res.status(400).json({ error: errors.join(", ") });
    }
    if (error.code === 11000) {
      return res.status(400).json({ error: "Expense ID already exists" });
    }
    return res.status(error.status || 500).json({ error: error.status ? error.message : "Failed to create expense" });
  }
});

/** ---------- EXPENSE RECEIPT: PRINTED ONCE, SCANNED ONCE ---------- **/
function receiptFailure(res, error) {
  if (error instanceof receipts.ReceiptError) {
    const { resourceId, ...extra } = error.extra;
    res.locals.audit = { ...(resourceId ? { resourceId } : {}), summary: { refused: error.code } };
    return res.status(error.status).json({ code: error.code, error: error.message, message: error.message, ...extra });
  }
  if (error?.name === "CastError") return res.status(400).json({ error: "Invalid expense ID" });
  if (error?.status === 400) return res.status(400).json({ code: "INVALID_KEY", error: error.message, message: error.message });
  console.error("Expense receipt error:", error?.name || "Error");
  return res.status(500).json({ error: "Échec de l'opération sur le reçu", message: "Échec de l'opération sur le reçu" });
}
const receiptAudit = (res, expense, summary = {}) => {
  res.locals.audit = { resourceId: String(expense._id), summary: { expenseId: expense.expenseId, issue: expense.payout?.issue, ...summary } };
};

const payoutScanLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 60,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => String(req.user._id),
  message: { code: "TOO_MANY_ATTEMPTS", message: "Too many requests. Please try again later." },
});

// The person who hands over the money, and nobody else. The paper is the
// proof: a receipt printed yesterday can be scanned today.
// Scanned in "Validation paiement". An administrator validates the expense and
// reopens its receipt: the one who hands the money over is somebody else.
router.post("/payout/scan", authMiddleware, requireAction("/payment-approval", "expenses"), requireCashDesk, payoutScanLimiter, async (req, res) => {
  try {
    const expense = await receipts.confirmPayout({ user: req.user }, req.body?.token, requestKeyOf(req));
    receiptAudit(res, expense);
    res.json({ success: true, expense: receipts.publicExpense(expense), paidAt: expense.payout.paidAt, paidByName: expense.payout.paidByName });
  } catch (error) {
    receiptFailure(res, error);
  }
});

router.post("/:id/receipt", authMiddleware, requireAction("/sortiehistory", "print"), limitRecordToToday(Expense), async (req, res) => {
  try {
    const key = String(req.get("X-Idempotency-Key") || "");
    if (!/^[A-Za-z0-9_-]{16,128}$/.test(key)) throw new receipts.ReceiptError(400, "INVALID_KEY", "Invalid idempotency key");
    const { expense, code, replayed } = await receipts.printReceipt({ user: req.user }, req.params.id, key);
    receiptAudit(res, expense, replayed ? { replayed: true } : {});
    res.json({ success: true, expense, receiptToken: code });
  } catch (error) {
    receiptFailure(res, error);
  }
});

router.post("/:id/receipt/reopen", authMiddleware, requireAdmin, limitRecordToToday(Expense), async (req, res) => {
  try {
    const { expense, previous } = await receipts.reopenReceipt({ user: req.user }, req.params.id, req.body?.reason);
    receiptAudit(res, expense, { previous });
    res.json({ success: true, expense });
  } catch (error) {
    receiptFailure(res, error);
  }
});

/** ---------- GET EXPENSE BY ID ---------- **/
router.get("/:id", authMiddleware, requirePageAccess("/sortie", "/sortiehistory"), limitRecordToToday(Expense), async (req, res) => {
  try {
    const expense = await Expense.findById(req.params.id);
    if (!expense) {
      return res.status(404).json({ error: "Expense not found" });
    }
    res.json(expense);
  } catch (error) {
    console.error("Error fetching expense:", error);
    if (error.name === "CastError") {
      return res.status(400).json({ error: "Invalid expense ID" });
    }
    res.status(500).json({ error: "Failed to fetch expense" });
  }
});

/** ---------- VALIDATE EXPENSE ---------- **/
router.patch("/:id/validate", authMiddleware, requirePageAccess("/sortie", "/sortiehistory"), limitRecordToToday(Expense), ...requireAdminApproval("expense.validate", expenseApproval.validate, async (req, res) => {
  try {
    const { validatedBy, notes } = req.body;
    
    // Check authorization
    if (req.user && !req.user.canValidate) {
      return res.status(403).json({ error: "Seul un administrateur peut valider une dépense" });
    }

    const expense = await Expense.findById(req.params.id);
    if (!expense) {
      return res.status(404).json({ error: "Expense not found" });
    }

    if (expense.status === "validated") {
      return res.json(expense);
    }

    if (expense.status === "rejected") {
      return res.status(400).json({ error: "Cannot validate a rejected expense" });
    }

    const validationNotes = notes ? `Validated: ${notes}` : "Expense validated";
    const updatedNotes = expense.notes ? `${expense.notes}\n${validationNotes}` : validationNotes;

    const now = new Date();
    const actorId = req.user?._id || req.user?.id;
    const session = await mongoose.startSession();
    let updatedExpense;
    try {
      await session.withTransaction(async () => {
        const current = await Expense.findOne({ _id: req.params.id }).session(session);
        if (!current) throw Object.assign(new Error("Expense not found"), { status: 404 });
        if (current.status === "validated") { updatedExpense = current; return; }
        if (current.status !== "pending") throw Object.assign(new Error("Cannot validate a rejected expense"), { status: 409 });
        if (current.expenseType === "repayment") {
          if (current.repaymentAppliedAt) throw Object.assign(new Error("Repayment was already applied"), { status: 409 });
          const creditor = await Creditor.findOneAndUpdate(
            { _id: current.creditorId, isActive: true, remainingBalance: { $gte: current.amountUSD } },
            { $inc: { remainingBalance: -current.amountUSD, totalRepaid: current.amountUSD }, $set: { updatedBy: actorId } },
            { returnDocument: "after", session }
          );
          if (!creditor) throw Object.assign(new Error("Repayment exceeds the available debt or creditor is inactive"), { status: 409 });
          current.repaymentAppliedAt = now;
          current.repaymentAppliedBy = actorId;
          await enqueueNotification("debt.repayment_applied", {
            resourceId: creditor._id,
            occurrence: String(current._id),
            params: { creditorName: creditor.name, expenseId: current.expenseId, actor: req.user?.username },
            actor: actorId,
          }, { session });
        }
        current.status = "validated";
        current.payout = receipts.newPayout();
        // The administrator who decides, also when the request came from someone else.
        current.validatedBy = req.approval?.approvedBy || req.user?.username || String(actorId);
        if (validatedBy && req.user?.username && validatedBy !== req.user.username) {
          res.locals.audit = { identityMismatch: true, summary: { claimedValidatedBy: String(validatedBy).slice(0, 80) } };
        }
        if (current.recordedBy && req.user?.username && current.recordedBy === req.user.username && req.user.role !== "admin") {
          res.locals.audit = { ...(res.locals.audit || {}), selfValidation: true };
        }
        current.validatedAt = now;
        current.notes = updatedNotes;
        updatedExpense = await current.save({ session });
      });
    } finally { await session.endSession(); }

    res.json(updatedExpense);
  } catch (error) {
    console.error("Error validating expense:", error);
    if (error.name === "CastError") {
      return res.status(400).json({ error: "Invalid expense ID" });
    }
    res.status(error.status || 500).json({ error: error.status ? error.message : "Failed to validate expense" });
  }
}));

/** ---------- REJECT EXPENSE ---------- **/
router.patch("/:id/reject", authMiddleware, requirePageAccess("/sortie", "/sortiehistory"), limitRecordToToday(Expense), ...requireAdminApproval("expense.reject", expenseApproval.reject, async (req, res) => {
  try {
    const { reason, notes } = req.body;
    
    // Check authorization
    if (req.user && !req.user.canValidate) {
      return res.status(403).json({ error: "Seul un administrateur peut rejeter une dépense" });
    }

    const expense = await Expense.findById(req.params.id);
    if (!expense) {
      return res.status(404).json({ error: "Expense not found" });
    }

    if (expense.status === "rejected") {
      return res.status(400).json({ error: "Expense is already rejected" });
    }

    if (expense.status === "validated") {
      return res.status(400).json({ error: "Cannot reject a validated expense" });
    }

    if (!reason) {
      return res.status(400).json({ error: "Rejection reason is required" });
    }

    const rejectionNotes = `Rejected: ${reason}${notes ? ` - ${notes}` : ''}`;
    const updatedNotes = expense.notes ? `${expense.notes}\n${rejectionNotes}` : rejectionNotes;

    // Only while it still waits: an expense validated at this very moment stays validated.
    const updatedExpense = await Expense.findOneAndUpdate(
      { _id: req.params.id, status: "pending" },
      {
        status: "rejected",
        validatedBy: req.approval?.approvedBy || req.user?.username || "Admin",
        validatedAt: new Date(),
        notes: updatedNotes
      },
      { returnDocument: "after", runValidators: true }
    );
    if (!updatedExpense) return res.status(409).json({ error: "Cannot reject a validated expense" });
    {
      void enqueueNotification("expense.rejected", {
        resourceId: updatedExpense._id,
        params: { expenseId: updatedExpense.expenseId, actor: req.user?.username },
        actor: req.user?._id,
      });
    }

    res.json(updatedExpense);
  } catch (error) {
    console.error("Error rejecting expense:", error);
    if (error.name === "CastError") {
      return res.status(400).json({ error: "Invalid expense ID" });
    }
    res.status(500).json({ error: "Failed to reject expense" });
  }
}));

/** ---------- UPDATE EXPENSE (ENHANCED FOR ALL STATUSES WITH ADMIN CHECK) ---------- **/
router.put("/:id", authMiddleware, requireAction("/sortiehistory", "edit"), limitRecordToToday(Expense), ...requireAdminApproval("expense.update", expenseApproval.update, async (req, res) => {
  try {
    const { reason, recipientName, recipientPhone, amount, paymentMethod, updateReason } = req.body;

    // Validation
    if (!reason || !recipientName || !recipientPhone || !amount) {
      return res.status(400).json({ 
        error: "Reason, recipientName, recipientPhone, and amount are required" 
      });
    }

    const expenseAmount = parseFloat(amount);
    if (isNaN(expenseAmount) || expenseAmount <= 0) {
      return res.status(400).json({ 
        error: "Amount must be a positive number" 
      });
    }

    // Sanitize inputs
    const sanitizedReason = sanitizeInput(reason);
    const sanitizedRecipientName = sanitizeInput(recipientName);
    const sanitizedRecipientPhone = sanitizeInput(recipientPhone).replace(/\s+/g, "");
    const sanitizedUpdateReason = sanitizeInput(updateReason);

    // Check if expense exists
    const existingExpense = await Expense.findById(req.params.id);
    if (!existingExpense) {
      return res.status(404).json({ error: "Expense not found" });
    }
    if (existingExpense.expenseType === "repayment") return res.status(409).json({ error: "Repayment expenses are immutable; reject a pending request and create a new one" });
    const normalizedPM = expensePaymentMethod(paymentMethod, existingExpense.paymentMethod);
    if (!normalizedPM) return res.status(400).json(UNSUPPORTED_PAYMENT_METHOD);

    // Authorization check for editing validated/rejected expenses
    if (existingExpense.status !== "pending") {
      // Only admins can edit validated or rejected expenses
      if (!isAdminUser(req.user)) {
        return res.status(403).json({ 
          error: "Only administrators can edit validated or rejected expenses" 
        });
      }
      
      // Require update reason for admin edits of validated/rejected expenses
      if (!sanitizedUpdateReason) {
        return res.status(400).json({ 
          error: "Update reason is required when editing validated or rejected expenses" 
        });
      }
    }

    // Check if the current user is the one who recorded it (for pending expenses)
    if (existingExpense.status === "pending" && 
        !isAuthor(existingExpense, req.user) && 
        !isAdminUser(req.user)) {
      return res.status(403).json({ 
        error: "You can only edit your own pending expenses" 
      });
    }

    let amountSnapshot;
    try {
      const hasExplicitSnapshot = Boolean(req.body.enteredCurrency);
      const amountChanged = Number(existingExpense.amount) !== expenseAmount;
      amountSnapshot = hasExplicitSnapshot || amountChanged
        ? normalizeAmountSnapshot(req.body)
        : {
            amount: existingExpense.amount,
            enteredAmount: existingExpense.enteredAmount ?? existingExpense.amount,
            enteredCurrency: existingExpense.enteredCurrency ?? "USD",
            amountUSD: existingExpense.amountUSD ?? existingExpense.amount,
            amountFC: existingExpense.amountFC,
            exchangeRate: existingExpense.exchangeRate,
          };
    } catch (pricingError) {
      return res.status(400).json({ error: pricingError.message });
    }

    // Prepare update data
    const updateData = {
      reason: sanitizedReason,
      recipientName: sanitizedRecipientName,
      recipientPhone: sanitizedRecipientPhone,
      ...amountSnapshot,
      paymentMethod: normalizedPM,
      updatedAt: new Date()
    };

    // Add notes with update history
    const updateNote = sanitizedUpdateReason ? 
      `[${new Date().toISOString()}] Updated by ${req.user?.id || "Unknown"}: ${sanitizedUpdateReason}` : 
      `[${new Date().toISOString()}] Updated by ${req.user?.id || "Unknown"}`;
    
    updateData.notes = existingExpense.notes ? 
      `${existingExpense.notes}\n${updateNote}` : 
      updateNote;

    // If admin is editing a validated expense, keep it validated but update validator info
    if (existingExpense.status === "validated" && isAdminUser(req.user)) {
      updateData.validatedBy = `${existingExpense.validatedBy || "Admin"} (Modified by: ${req.user?.username || "Admin"})`;
      updateData.validatedAt = new Date();
    }

    await receipts.revokeAfterEdit({ user: req.user }, existingExpense, updateData);

    const updatedExpense = await Expense.findByIdAndUpdate(
      req.params.id,
      updateData,
      { returnDocument: "after", runValidators: true }
    );

    // Send update notification
    await sendExpenseUpdateNotification(updatedExpense, req.user?.id || "Unknown", sanitizedUpdateReason);
    if (updatedExpense) {
      void enqueueNotification("expense.updated", {
        resourceId: updatedExpense._id,
        occurrence: String(new Date(updatedExpense.updatedAt || Date.now()).getTime()),
        params: { expenseId: updatedExpense.expenseId, actor: req.user?.username },
        actor: req.user?._id,
      });
    }

    res.json({
      ...updatedExpense.toObject(),
      message: "Expense updated successfully"
    });
  } catch (error) {
    console.error("Error updating expense:", error);
    if (error.name === "CastError") {
      return res.status(400).json({ error: "Invalid expense ID" });
    }
    if (error.name === "ValidationError") {
      const errors = Object.values(error.errors).map((e) => e.message);
      return res.status(400).json({ error: errors.join(", ") });
    }
    res.status(500).json({ error: "Failed to update expense" });
  }
}));

/** ---------- ADMIN DELETE EXPENSE (FOR ANY STATUS) ---------- **/
router.delete("/:id/admin", authMiddleware, requirePageAccess("/sortie", "/sortiehistory"), limitRecordToToday(Expense), async (req, res) => {
  try {
    // Check if user is admin
    if (!isAdminUser(req.user)) {
      return res.status(403).json({ 
        error: "Only administrators can delete expenses of any status" 
      });
    }

    const expense = await Expense.findById(req.params.id);
    if (!expense) {
      return res.status(404).json({ error: "Expense not found" });
    }
    if (expense.expenseType === "repayment" && expense.repaymentAppliedAt) return res.status(409).json({ error: "Applied repayments cannot be deleted" });

    // Store expense info for response before deletion
    const deletedExpenseInfo = {
      id: expense._id,
      expenseId: expense.expenseId,
      reason: expense.reason,
      amount: expense.amount,
      status: expense.status,
      recipientName: expense.recipientName
    };

    await Expense.findByIdAndDelete(req.params.id);

    // Send deletion notification
    await sendExpenseDeletionNotification(deletedExpenseInfo, req.user?.id || "Admin");
    void enqueueNotification("expense.deleted", {
      resourceId: expense._id,
      params: { expenseId: expense.expenseId, actor: req.user?.username },
      actor: req.user?._id,
    });

    res.json({ 
      success: true,
      message: "Expense permanently deleted by administrator",
      deletedExpense: deletedExpenseInfo
    });
  } catch (error) {
    console.error("Error deleting expense (admin):", error);
    if (error.name === "CastError") {
      return res.status(400).json({ error: "Invalid expense ID" });
    }
    res.status(500).json({ error: "Failed to delete expense" });
  }
});

/** ---------- REGULAR DELETE EXPENSE (FOR PENDING ONLY) ---------- **/
router.delete("/:id", authMiddleware, requireAction("/sortiehistory", "delete"), limitRecordToToday(Expense), ...requireAdminApproval("expense.delete", expenseApproval.remove, async (req, res) => {
  try {
    const expense = await Expense.findById(req.params.id);
    if (!expense) {
      return res.status(404).json({ error: "Expense not found" });
    }

    // Prevent deleting validated or rejected expenses via regular route
    if (expense.status !== "pending") {
      return res.status(400).json({ 
        error: `Cannot delete ${expense.status} expense via this route. Only pending expenses can be deleted. Use /admin route for admin deletion.` 
      });
    }

    // The author may withdraw their own pending cash-out; a validator
    // (manager) may reject someone else's. Both wait for an administrator.
    if (!isAuthor(expense, req.user) && !isAdminUser(req.user) && !req.user?.canValidate) {
      return res.status(403).json({ 
        error: "You can only delete your own pending expenses" 
      });
    }

    await Expense.findByIdAndDelete(req.params.id);
    void enqueueNotification("expense.deleted", {
      resourceId: expense._id,
      params: { expenseId: expense.expenseId, actor: req.user?.username },
      actor: req.user?._id,
    });
    res.json({ 
      message: "Expense deleted successfully",
      deletedExpense: {
        id: expense._id,
        expenseId: expense.expenseId,
        reason: expense.reason
      }
    });
  } catch (error) {
    console.error("Error deleting expense:", error);
    if (error.name === "CastError") {
      return res.status(400).json({ error: "Invalid expense ID" });
    }
    res.status(500).json({ error: "Failed to delete expense" });
  }
}));

/** ---------- GET EXPENSE STATISTICS WITH TIMEFRAME FILTERING ---------- **/
router.get("/stats/summary", authMiddleware, requirePageAccess("/sortie", "/sortiehistory"), limitHistoryToToday, async (req, res) => {
  try {
    // Build timeframe filter
    let timeframeFilter;
    try {
      timeframeFilter = buildTimeframeFilter(req.query);
    } catch (timeframeError) {
      return res.status(400).json({ 
        error: timeframeError.message,
        suggestion: "Use valid date formats: YYYY-MM-DD"
      });
    }

    const counted = { ...timeframeFilter, status: "validated" };
    const amounts = { count: { $sum: 1 }, totalAmount: { $sum: "$amount" }, avgAmount: { $avg: "$amount" } };
    const [[facet = {}], dailyBreakdown, topExpenses] = await Promise.all([
      Expense.aggregate([
        { $match: timeframeFilter },
        {
          $facet: {
            statuses: [{ $group: { _id: "$status", count: { $sum: 1 }, totalAmount: { $sum: "$amount" } } }],
            totals: [
              { $match: { status: "validated" } },
              { $group: { _id: null, totalExpenses: { $sum: 1 }, totalAmount: { $sum: "$amount" }, avgAmount: { $avg: "$amount" }, maxAmount: { $max: "$amount" }, minAmount: { $min: "$amount" } } },
            ],
            paymentMethods: [{ $match: { status: "validated" } }, { $group: { _id: "$paymentMethod", ...amounts } }],
            recipients: [
              { $match: { status: "validated" } },
              { $group: { _id: "$recipientName", ...amounts } },
              { $sort: { count: -1, totalAmount: -1 } },
              { $limit: 10 },
            ],
          },
        },
      ]),
      Expense.aggregate(dailyTotals(counted)),
      Expense.find(counted).sort({ amount: -1 }).limit(10).select("expenseId reason amount status recipientName createdAt").lean(),
    ]);

    res.json({
      timeframe: {
        description: getTimeframeDescription(req.query),
        start: timeframeFilter.createdAt.$gte,
        end: timeframeFilter.createdAt.$lte
      },
      statusBreakdown: facet.statuses || [],
      totals: facet.totals?.[0] || { 
        totalExpenses: 0, 
        totalAmount: 0, 
        avgAmount: 0,
        maxAmount: 0,
        minAmount: 0
      },
      paymentMethods: facet.paymentMethods || [],
      dailyBreakdown,
      topExpenses: topExpenses,
      frequentRecipients: facet.recipients || []
    });
  } catch (error) {
    console.error("Error fetching expense statistics:", error);
    res.status(500).json({ error: "Failed to fetch expense statistics" });
  }
});

/** ---------- GET EXPENSE HISTORY/AUDIT LOG ---------- **/
router.get("/:id/history", authMiddleware, requirePageAccess("/sortie", "/sortiehistory"), limitRecordToToday(Expense), async (req, res) => {
  try {
    const expense = await Expense.findById(req.params.id);
    if (!expense) {
      return res.status(404).json({ error: "Expense not found" });
    }

    // Extract history from notes (assuming notes contain history)
    const notes = expense.notes || "";
    const historyLines = notes.split('\n').filter(line => line.trim());
    
    const history = historyLines.map(line => {
      const timestampMatch = line.match(/\[(.*?)\]/);
      const timestamp = timestampMatch ? timestampMatch[1] : new Date().toISOString();
      const action = line.replace(/\[.*?\]/, '').trim();
      
      return {
        timestamp,
        action,
        formattedDate: new Date(timestamp).toLocaleString('fr-FR')
      };
    });

    res.json({
      expenseId: expense.expenseId,
      currentStatus: expense.status,
      history: [...history, ...(expense.payout ? await receipts.receiptHistory(expense._id) : [])]
    });
  } catch (error) {
    console.error("Error fetching expense history:", error);
    if (error.name === "CastError") {
      return res.status(400).json({ error: "Invalid expense ID" });
    }
    res.status(500).json({ error: "Failed to fetch expense history" });
  }
});

/** ---------- GET EXPENSES BY RECIPIENT ---------- **/
router.get("/recipient/:phone", authMiddleware, requirePageAccess("/sortie", "/sortiehistory"), limitHistoryToToday, async (req, res) => {
  try {
    const { phone } = req.params;
    
    // Build timeframe filter
    let timeframeFilter;
    try {
      timeframeFilter = buildTimeframeFilter(req.query);
    } catch (timeframeError) {
      return res.status(400).json({ 
        error: timeframeError.message,
        suggestion: "Use valid date formats: YYYY-MM-DD"
      });
    }

    // Add recipient filter
    timeframeFilter.recipientPhone = { $regex: escapeRegex(phone), $options: "i" };

    const expenses = await Expense.find(timeframeFilter)
      .sort({ createdAt: -1 })
      .lean();

    const validated = await amountTotals(Expense, { ...timeframeFilter, status: "validated" });

    res.json({
      success: true,
      recipientPhone: phone,
      timeframe: getTimeframeDescription(req.query),
      summary: {
        totalExpenses: expenses.length,
        totalAmount: validated.totalAmount,
        validatedExpenses: validated.count,
        validatedAmount: validated.totalAmount
      },
      expenses: expenses
    });
  } catch (error) {
    console.error("Error fetching expenses by recipient:", error);
    res.status(500).json({ error: "Failed to fetch expenses by recipient" });
  }
});

/** ---------- GET EXPENSES BY STATUS WITH TIMEFRAME ---------- **/
router.get("/status/:status", authMiddleware, requirePageAccess("/sortie", "/sortiehistory"), limitHistoryToToday, async (req, res) => {
  try {
    const { status } = req.params;
    
    if (!["pending", "validated", "rejected"].includes(status)) {
      return res.status(400).json({ error: "Invalid status. Use 'pending', 'validated', or 'rejected'" });
    }

    // Build timeframe filter
    let timeframeFilter;
    try {
      timeframeFilter = buildTimeframeFilter(req.query);
    } catch (timeframeError) {
      return res.status(400).json({ 
        error: timeframeError.message,
        suggestion: "Use valid date formats: YYYY-MM-DD"
      });
    }

    // Add status filter
    timeframeFilter.status = status;

    const expenses = await Expense.find(timeframeFilter)
      .sort({ createdAt: -1 })
      .lean();

    const totals = await amountTotals(Expense, timeframeFilter);

    res.json({
      success: true,
      status: status,
      timeframe: getTimeframeDescription(req.query),
      summary: {
        count: expenses.length,
        totalAmount: totals.totalAmount,
        averageAmount: totals.averageAmount
      },
      expenses: expenses
    });
  } catch (error) {
    console.error("Error fetching expenses by status:", error);
    res.status(500).json({ error: "Failed to fetch expenses by status" });
  }
});

/** ---------- GET USER PERMISSIONS ENDPOINT ---------- **/
router.get("/permissions/me", authMiddleware, requirePageAccess("/sortie", "/sortiehistory"), async (req, res) => {
  try {
    const user = req.user || {};
    const permissions = {
      isAdmin: isAdminUser(user),
      canValidate: user.canValidate || false,
      canEditAll: isAdminUser(user),
      canDeleteAll: isAdminUser(user),
      userId: user.id || "unknown",
      userName: user.name || user.email || "Unknown User"
    };
    
    res.json(permissions);
  } catch (error) {
    console.error("Error getting user permissions:", error);
    res.status(500).json({ error: "Failed to get user permissions" });
  }
});

module.exports = router;
