import crypto from "crypto";
import xlsx from "xlsx";
import { ObjectId } from "mongodb";

// 1. Decode file and generate hash
export const decodePaymentFile = (file) => {
  const buffer = Buffer.from(file, "base64");

  const fileHash = crypto
    .createHash("sha256")
    .update(buffer)
    .digest("hex");

  return { buffer, fileHash };
};

// 2. Check duplicate file upload
export const checkDuplicateFile = async (db, fileHash) => {
  const existingImport = await db
    .collection("paymentImports")
    .findOne({
      company: "ASHOK",
      fileHash,
    });

  const existingLegacyImport = await db
    .collection("payment")
    .findOne({ fileHash });

  return existingImport || existingLegacyImport;
};

// 3. Parse Excel file
export const parsePaymentFile = (buffer) => {
  const workbook = xlsx.read(buffer, {
    type: "buffer",
  });

  const sheet = workbook.Sheets[workbook.SheetNames[0]];

  return xlsx.utils.sheet_to_json(sheet, {
    defval: "",
  });
};

// 4. Group payments by clearing document and date
export const groupPaymentRows = (rows) => {
  const paymentGroups = {};

  for (const row of rows) {
    const postingKey = String(row["Posting Key Name"] || "")
      .trim()
      .toLowerCase();

    const clearingDocument = String(
      row["Clearing Document"]
    ).trim();

    if (!clearingDocument) continue;

    if (!["invoice", "outgoing payment"].includes(postingKey))
      continue;

    const { y, m, d } = xlsx.SSF.parse_date_code(
      row["Clearing Date"]
    );

    const clearingDate = new Date(Date.UTC(y, m - 1, d));
    const amount = Math.abs(Number(row["Amount"]));

    const key = `${clearingDocument}_${clearingDate}`;

    if (!paymentGroups[key]) {
      paymentGroups[key] = {
        clearingDocument,
        clearingDate,
        paymentAmount: 0,
        invoices: [],
      };
    }

    const group = paymentGroups[key];

    if (postingKey === "outgoing payment") {
      group.paymentAmount += amount;
    }

    if (postingKey === "invoice") {
      group.invoices.push({
        invoiceNo: String(row["Reference Number"]).trim(),
        allocatedAmount: amount,
      });
    }
  }

  return Object.values(paymentGroups);
};

// 5. Validate payment allocation amounts
export const validatePaymentGroups = (payments) => {
  return payments.filter(payment => {
    const allocatedAmount = payment.invoices.reduce(
      (sum, invoice) =>
        sum + Math.round(invoice.allocatedAmount * 100),
      0
    );

    return (
      payment.invoices.length === 0 ||
      payment.paymentAmount <= 0 ||
      allocatedAmount !== Math.round(payment.paymentAmount * 100)
    );
  });
};

// 6. Fetch matching invoices
export const fetchMatchingInvoices = async (
  db,
  collectionName,
  payments
) => {
  const invoiceNos = [
    ...new Set(
      payments.flatMap(payment =>
        payment.invoices.map(invoice => invoice.invoiceNo)
      )
    ),
  ];

  const invoices = await db
    .collection(collectionName)
    .find(
      {
        company: "ASHOK",
        "invoiceDetail.invoiceNO": { $in: invoiceNos },
      },
      {
        projection: {
          _id: 1,
          company: 1,
          "invoiceDetail.invoiceNO": 1,
          "goodsDescription.Total": 1,
          buyerDetail: 1,
          paid: 1,
          paymentAmount: 1,
          duePayment: 1,
        },
      }
    )
    .toArray();

  const invoiceMap = new Map(
    invoices.map(invoice => [
      invoice.invoiceDetail.invoiceNO,
      invoice,
    ])
  );

  return { invoices, invoiceMap };
};

// 7. Classify new, skipped and review payments
export const classifyPayments = async (
  db,
  payments,
  invoices,
  invoiceMap
) => {
  const existingPayments = await db
    .collection("payments")
    .find({
      company: "ASHOK",
      "invoices.invoiceId": {
        $in: invoices.map(invoice => invoice._id),
      },
    })
    .toArray();

  const clearedInvoiceIds = new Set(
    existingPayments
      .filter(payment => payment.status === "CLEARED")
      .flatMap(payment =>
        payment.invoices.map(invoice => String(invoice.invoiceId))
      )
  );

  const existingInvoiceIds = new Set(
    existingPayments.flatMap(payment =>
      payment.invoices.map(invoice => String(invoice.invoiceId))
    )
  );

  const newPayments = [];
  const skippedPayments = [];
  const reviewPayments = [];

  for (const payment of payments) {
    const matched = payment.invoices.map(item =>
      invoiceMap.get(item.invoiceNo)
    );

    const allPaid = matched.every(invoice =>
      invoice?.paid === true &&
      clearedInvoiceIds.has(String(invoice._id))
    );

    const allUnpaid = matched.every(invoice =>
      invoice &&
      invoice.paid !== true &&
      !existingInvoiceIds.has(String(invoice._id))
    );

    if (allPaid) {
      skippedPayments.push(payment);
    } else if (allUnpaid) {
      newPayments.push(payment);
    } else {
      reviewPayments.push(payment);
    }
  }

  return {
    newPayments,
    skippedPayments,
    reviewPayments,
  };
};

// 8. Prepare payment documents
export const preparePaymentDocuments = (
  newPayments,
  invoiceMap
) => {
  const now = new Date();

  return newPayments.map(payment => {
    const allocations = payment.invoices.map(item => {
      const invoice = invoiceMap.get(item.invoiceNo);

      const invoiceAmount = Number(invoice.goodsDescription.Total);
      const allocatedAmount = item.allocatedAmount;

      const tdsAmount = Math.round(
        (invoiceAmount - allocatedAmount) * 100
      ) / 100;

      return {
        invoiceId: invoice._id,
        invoiceNo: item.invoiceNo,
        invoiceAmount,
        allocatedAmount,
        tdsAmount,
        settledAmount: invoiceAmount,
      };
    });

    const firstInvoice = invoiceMap.get(
      payment.invoices[0].invoiceNo
    );

    return {
      company: "ASHOK",
      customerId: firstInvoice.buyerDetail.customer,
      branchId: firstInvoice.buyerDetail.branch,
      source: "IMPORT",

      paymentAmount: payment.paymentAmount,

      tdsAmount: Math.round(
        allocations.reduce(
          (sum, item) => sum + item.tdsAmount,
          0
        ) * 100
      ) / 100,

      settledAmount: Math.round(
        allocations.reduce(
          (sum, item) => sum + item.settledAmount,
          0
        ) * 100
      ) / 100,

      paymentDate: payment.clearingDate,
      clearedDate: payment.clearingDate,
      status: "CLEARED",
      mode: null,
      referenceNo: payment.clearingDocument,

      invoices: allocations,

      importDate: now,
      createdAt: now,
      updatedAt: now,
    };
  });
};

// 9. Validate prepared payment documents
export const validatePaymentDocuments = (
  paymentDocuments,
  invoiceMap
) => {
  for (const payment of paymentDocuments) {
    for (const item of payment.invoices) {
      const invoice = invoiceMap.get(item.invoiceNo);

      if (
        invoice.buyerDetail.customer !== payment.customerId ||
        invoice.buyerDetail.branch !== payment.branchId
      ) {
        return {
          error: "Customer or branch mismatch",
          referenceNo: payment.referenceNo,
          invoiceNo: item.invoiceNo,
        };
      }

      if (
        !Number.isFinite(item.invoiceAmount) ||
        !Number.isFinite(item.allocatedAmount) ||
        item.allocatedAmount <= 0 ||
        item.allocatedAmount > item.invoiceAmount
      ) {
        return {
          error: "Invalid payment amount",
          invoiceNo: item.invoiceNo,
        };
      }
    }
  }

  return null;
};

export const prepareInvoiceUpdates = (paymentDocuments) => {
  return paymentDocuments.flatMap(payment =>
    payment.invoices.map(item => ({
      updateOne: {
        filter: {
          _id: item.invoiceId,
          company: "ASHOK",
          paid: { $ne: true },
        },
        update: {
          $set: {
            paid: true,
            paymentStatus: "CLEARED",
            paymentAmount: item.allocatedAmount,
            duePayment: item.tdsAmount,
            bulkUpload: true,
          },
          $inc: {
            paymentVersion: 1,
          },
        },
      },
    }))
  );
};

export const validateDuplicateInvoices = (payments) => {
  const seen = new Set();
  const duplicates = new Set();

  for (const payment of payments) {
    for (const invoice of payment.invoices) {
      if (seen.has(invoice.invoiceNo)) {
        duplicates.add(invoice.invoiceNo);
      }

      seen.add(invoice.invoiceNo);
    }
  }

  return [...duplicates];
};

export const prepareImportDocument = ({
  fileName,
  fileHash,
  payments,
  newPayments,
  skippedPayments,
  reviewPayments,
  paymentDocuments,
}) => {
  return {
    _id: new ObjectId(),
    company: "ASHOK",
    fileName,
    fileHash,
    importedAt: new Date(),

    totalPayments: payments.length,
    newPaymentsCount: newPayments.length,
    skippedPaymentsCount: skippedPayments.length,
    reviewPaymentsCount: reviewPayments.length,

    totalInvoices: paymentDocuments.reduce(
      (sum, payment) => sum + payment.invoices.length,
      0
    ),
  };
};


export const savePaymentImport = async ({
  client,
  db,
  collectionName,
  importDocument,
  paymentDocuments,
  invoiceBulkOps,
}) => {
  const session = client.startSession();

  try {
    await session.withTransaction(async () => {
      await db.collection("paymentImports").insertOne(
        importDocument,
        { session }
      );

      if (paymentDocuments.length > 0) {
        await db.collection("payments").insertMany(
          paymentDocuments,
          { session }
        );
      }

      if (invoiceBulkOps.length > 0) {
        const result = await db.collection(collectionName).bulkWrite(
          invoiceBulkOps,
          { session }
        );

        if (result.matchedCount !== invoiceBulkOps.length) {
          throw new Error("Invoice update count mismatch");
        }
      }
    });
  } finally {
    await session.endSession();
  }
};

export const fetchManualPaymentInvoices = async (
  db,
  company,
  invoices
) => {
  const invoiceIds = invoices.map(
    ({ invoiceId }) => new ObjectId(invoiceId)
  );

  return db.collection("invoices")
    .find({
      _id: { $in: invoiceIds },
      company
    })
    .project({
      _id: 1,
      company: 1,
      "invoiceDetail.invoiceNO": 1,
      "goodsDescription.Total": 1,
      "buyerDetail.customer": 1,
      "buyerDetail.branch": 1,
      paid: 1,
      paymentAmount: 1,
      duePayment: 1
    })
    .toArray();
};


export const findExistingManualPayments = async (
  db,
  company,
  matchedInvoices
) => {
  return db.collection("payments")
    .find({
      company,
      "invoices.invoiceId": {
        $in: matchedInvoices.map(invoice => invoice._id)
      },
      status: {
        $in: ["CLEARED", "PDC_RECEIVED"]
      }
    })
    .project({
      _id: 1,
      status: 1,
      referenceNo: 1,
      invoices: 1
    })
    .toArray();
};
export const prepareManualPaymentDocument = (
  payload,
  matchedInvoices
) => {
  const {
    company,
    paymentDate,
    mode,
    referenceNo,
    status,
    invoices
  } = payload;

  const round = (amount) => Math.round(amount * 100) / 100;

  const invoiceMap = new Map(
    matchedInvoices.map(invoice => [
      invoice._id.toString(),
      invoice
    ])
  );

  const customerId = matchedInvoices[0].buyerDetail.customer;
  const branchId = matchedInvoices[0].buyerDetail.branch;

  const allocations = invoices.map(item => {
    const invoice = invoiceMap.get(
      new ObjectId(item.invoiceId).toString()
    );

    if (
      invoice.buyerDetail.customer !== customerId ||
      invoice.buyerDetail.branch !== branchId
    ) {
      throw new Error("Invoices must belong to the same customer and branch");
    }

    const invoiceAmount = Number(invoice.goodsDescription.Total);
    const allocatedAmount = Number(item.allocatedAmount);
    const tdsAmount = round(invoiceAmount - allocatedAmount);

    if (
      !Number.isFinite(invoiceAmount) ||
      !Number.isFinite(allocatedAmount) ||
      allocatedAmount <= 0 ||
      allocatedAmount > invoiceAmount
    ) {
      throw new Error("Invalid payment amount");
    }

    return {
      invoiceId: invoice._id,
      invoiceNo: invoice.invoiceDetail.invoiceNO,
      invoiceAmount,
      allocatedAmount,
      tdsAmount,
      settledAmount: invoiceAmount
    };
  });

  const now = new Date();

  return {
    company,
    customerId,
    branchId,
    source: "MANUAL",

    paymentAmount: round(
      allocations.reduce((sum, item) => sum + item.allocatedAmount, 0)
    ),

    tdsAmount: round(
      allocations.reduce((sum, item) => sum + item.tdsAmount, 0)
    ),

    settledAmount: round(
      allocations.reduce((sum, item) => sum + item.settledAmount, 0)
    ),

    paymentDate: new Date(paymentDate),
    clearedDate: status === "CLEARED" ? new Date(paymentDate) : null,
    status,
    mode,
    referenceNo: referenceNo || null,
    invoices: allocations,
    createdAt: now,
    updatedAt: now
  };
};

export const prepareManualInvoiceUpdates = (paymentDocument) => {
  const isCleared = paymentDocument.status === "CLEARED";

  return paymentDocument.invoices.map(invoice => ({
    updateOne: {
      filter: {
        _id: invoice.invoiceId,
        company: paymentDocument.company,
        paid: { $ne: true }
      },
      update: {
        $set: {
          paymentStatus: paymentDocument.status,
          ...(isCleared && {
            paid: true,
            paymentAmount: invoice.allocatedAmount,
            duePayment: invoice.tdsAmount,
            bulkUpload: false
          })
        }
      }
    }
  }));
};

export const saveManualPayment = async ({
  client,
  db,
  paymentDocument,
  invoiceBulkOps
}) => {
  const session = client.startSession();

  try {
    return await session.withTransaction(async () => {
      const invoiceIds = paymentDocument.invoices.map(
        invoice => invoice.invoiceId
      );

      // Lock invoices to prevent concurrent payments
      const lockResult = await db.collection("invoices").updateMany(
        {
          _id: { $in: invoiceIds },
          company: paymentDocument.company,
          paid: { $ne: true }
        },
        {
          $inc: { paymentVersion: 1 }
        },
        { session }
      );

      if (lockResult.matchedCount !== invoiceIds.length) {
        throw new Error("Invoice already paid or unavailable");
      }

      // Recheck existing payments inside transaction
      const existingPayment = await db.collection("payments").findOne(
        {
          company: paymentDocument.company,
          "invoices.invoiceId": { $in: invoiceIds },
          status: { $in: ["CLEARED", "PDC_RECEIVED"] }
        },
        { session }
      );

      if (existingPayment) {
        throw new Error("Payment already recorded");
      }

      const result = await db.collection("payments").insertOne(
        paymentDocument,
        { session }
      );

      if (invoiceBulkOps.length) {
        const updateResult = await db.collection("invoices").bulkWrite(
          invoiceBulkOps,
          { session }
        );

        if (updateResult.matchedCount !== invoiceBulkOps.length) {
          throw new Error("Invoice update count mismatch");
        }
      }

      return result.insertedId;
    });

  } finally {
    await session.endSession();
  }
};

export const getPaymentMonthFilter = ({
  company,
  month,
  year,
  financialYear
}) => {
  const filter = { company };

  let dateRange = null;

  // Monthly filter
  if (month && year) {
    dateRange = {
      $gte: new Date(
        Date.UTC(Number(year), Number(month) - 1, 1)
      ),
      $lt: new Date(
        Date.UTC(Number(year), Number(month), 1)
      )
    };
  }

  // Financial year filter (April to March)
  else if (financialYear) {
    const fy = Number(financialYear);

    dateRange = {
      $gte: new Date(Date.UTC(fy, 3, 1)),
      $lt: new Date(Date.UTC(fy + 1, 3, 1))
    };
  }

  if (dateRange) {
    filter.$or = [
      {
        paymentDate: dateRange
      },
      {
        paymentDate: null,
        legacyRecordedAt: dateRange
      }
    ];
  }

  return filter;
};

export const fetchPayments = async (
  db,
  { company, monthFilter, status, search = "", customerId }
) => {

  const searchTerm = search.trim();

  const filter =
    status === "PDC_RECEIVED" || searchTerm
      ? {
        company,
        ...(status && { status })
      }
      : {
        ...monthFilter,
        ...(status && { status })
      };

  if (searchTerm) {
    const escapedSearch = searchTerm.replace(
      /[.*+?^${}()|[\]\\]/g,
      "\\$&"
    );

    const regex = {
      $regex: escapedSearch,
      $options: "i"
    };

    filter.$or = [
      { "invoices.invoiceNo": regex },
      { referenceNo: regex }
    ];
  }

  if (customerId) {
    filter.customerId = customerId;
  }

  return db.collection("payments")
    .find(filter)
    .sort({ paymentDate: -1, createdAt: -1 })
    .toArray();
};

export const getClearedSummary = async (db, monthFilter) => {

  const [summary] = await db.collection("payments")
    .aggregate([
      {
        $match: {
          ...monthFilter,
          status: "CLEARED"
        }
      },
      {
        $group: {
          _id: null,
          totalReceived: { $sum: "$paymentAmount" },
          totalTds: { $sum: "$tdsAmount" },
          totalSettled: { $sum: "$settledAmount" }
        }
      },
      {
        $project: { _id: 0 }
      }
    ])
    .toArray();

  return summary || {
    totalReceived: 0,
    totalTds: 0,
    totalSettled: 0
  };
};

export const getPdcSummary = async (db, company) => {
    const IST_OFFSET = 330 * 60 * 1000;
    const DAY_MS = 24 * 60 * 60 * 1000;

    const now = new Date(Date.now() + IST_OFFSET);

    const today = new Date(
        Date.UTC(
            now.getUTCFullYear(),
            now.getUTCMonth(),
            now.getUTCDate()
        ) - IST_OFFSET
    );

    const tomorrow = new Date(today.getTime() + DAY_MS);

    const dayAfterTomorrow = new Date(
        today.getTime() + 2 * DAY_MS
    );

    const thirdDay = new Date(
        today.getTime() + 3 * DAY_MS
    );

    const upcomingEndDate = new Date(
        today.getTime() + 4 * DAY_MS
    );

    const hasPaymentDate = {
        $eq: [{ $type: "$paymentDate" }, "date"]
    };

    const isDueToday = {
        $and: [
            hasPaymentDate,
            { $gte: ["$paymentDate", today] },
            { $lt: ["$paymentDate", tomorrow] }
        ]
    };

    const isOverdue = {
        $and: [
            hasPaymentDate,
            { $lt: ["$paymentDate", today] }
        ]
    };

    const isDueForClearance = {
        $and: [
            hasPaymentDate,
            { $lt: ["$paymentDate", tomorrow] }
        ]
    };

    const isUpcoming = {
        $and: [
            hasPaymentDate,
            { $gte: ["$paymentDate", tomorrow] }
        ]
    };

    const isUpcomingSoon = {
        $and: [
            hasPaymentDate,
            { $gte: ["$paymentDate", tomorrow] },
            { $lt: ["$paymentDate", upcomingEndDate] }
        ]
    };

    const isDueTomorrow = {
        $and: [
            hasPaymentDate,
            { $gte: ["$paymentDate", tomorrow] },
            { $lt: ["$paymentDate", dayAfterTomorrow] }
        ]
    };

    const isDueInTwoDays = {
        $and: [
            hasPaymentDate,
            { $gte: ["$paymentDate", dayAfterTomorrow] },
            { $lt: ["$paymentDate", thirdDay] }
        ]
    };

    const isDueInThreeDays = {
        $and: [
            hasPaymentDate,
            { $gte: ["$paymentDate", thirdDay] },
            { $lt: ["$paymentDate", upcomingEndDate] }
        ]
    };

    const [summary] = await db.collection("payments")
        .aggregate([
            {
                $match: {
                    company,
                    status: "PDC_RECEIVED"
                }
            },
            {
                $group: {
                    _id: null,

                    totalPdc: {
                        $sum: "$paymentAmount"
                    },

                    pendingChequeCount: {
                        $sum: 1
                    },

                    totalDueForClearance: {
                        $sum: {
                            $cond: [
                                isDueForClearance,
                                "$paymentAmount",
                                0
                            ]
                        }
                    },

                    dueChequeCount: {
                        $sum: {
                            $cond: [isDueForClearance, 1, 0]
                        }
                    },

                    dueTodayCount: {
                        $sum: {
                            $cond: [isDueToday, 1, 0]
                        }
                    },

                    dueTodayAmount: {
                        $sum: {
                            $cond: [
                                isDueToday,
                                "$paymentAmount",
                                0
                            ]
                        }
                    },

                    overdueChequeCount: {
                        $sum: {
                            $cond: [isOverdue, 1, 0]
                        }
                    },

                    overdueChequeAmount: {
                        $sum: {
                            $cond: [
                                isOverdue,
                                "$paymentAmount",
                                0
                            ]
                        }
                    },

                    upcomingChequeCount: {
                        $sum: {
                            $cond: [isUpcoming, 1, 0]
                        }
                    },

                    upcomingChequeAmount: {
                        $sum: {
                            $cond: [
                                isUpcoming,
                                "$paymentAmount",
                                0
                            ]
                        }
                    },

                    // Cheques due within the next 3 days
                    upcomingSoonCount: {
                        $sum: {
                            $cond: [isUpcomingSoon, 1, 0]
                        }
                    },

                    upcomingSoonAmount: {
                        $sum: {
                            $cond: [
                                isUpcomingSoon,
                                "$paymentAmount",
                                0
                            ]
                        }
                    },

                    // Day-wise upcoming cheque counts
                    dueTomorrowCount: {
                        $sum: {
                            $cond: [isDueTomorrow, 1, 0]
                        }
                    },

                    dueInTwoDaysCount: {
                        $sum: {
                            $cond: [isDueInTwoDays, 1, 0]
                        }
                    },

                    dueInThreeDaysCount: {
                        $sum: {
                            $cond: [isDueInThreeDays, 1, 0]
                        }
                    }
                }
            },
            {
                $project: {
                    _id: 0
                }
            }
        ])
        .toArray();

    return summary || {
        totalPdc: 0,
        pendingChequeCount: 0,
        totalDueForClearance: 0,
        dueChequeCount: 0,
        dueTodayCount: 0,
        dueTodayAmount: 0,
        overdueChequeCount: 0,
        overdueChequeAmount: 0,
        upcomingChequeCount: 0,
        upcomingChequeAmount: 0,
        upcomingSoonCount: 0,
        upcomingSoonAmount: 0,
        dueTomorrowCount: 0,
        dueInTwoDaysCount: 0,
        dueInThreeDaysCount: 0
    };
};

export const validatePaymentStatusUpdate = async (
  db,
  { paymentId, status, session }
) => {
  const payment = await db.collection("payments").findOne(
    { _id: new ObjectId(paymentId) },
    { session }
  );

  if (!payment) {
    throw new Error("Payment not found");
  }

  if (payment.company !== "PADMA" || payment.mode !== "cheque") {
    throw new Error("Only PADMA cheque payments can be updated");
  }

  if (status === "CLEARED") {
    if (payment.status !== "PDC_RECEIVED") {
      throw new Error("Only pending PDC cheques can be cleared");
    }

    const today = new Date(Date.now() + 330 * 60 * 1000)
      .toISOString()
      .slice(0, 10);

    const chequeDate = payment.paymentDate
      ?.toISOString()
      .slice(0, 10);

    if (!chequeDate || chequeDate > today) {
      throw new Error("Cheque is not due for clearance");
    }

  } else if (status === "PDC_RECEIVED") {
    if (
      payment.status !== "CLEARED" ||
      !payment.clearedFromPdc
    ) {
      throw new Error("This payment cannot be reverted to PDC");
    }

  } else {
    throw new Error("Invalid payment status");
  }

  return payment;
};

export const preparePaymentStatusInvoiceUpdates = ({
  payment,
  status
}) => {
  const isCleared = status === "CLEARED";

  return payment.invoices.map((invoice) => ({
    updateOne: {
      filter: {
        _id: new ObjectId(invoice.invoiceId),
        company: payment.company,
        paymentStatus: payment.status
      },
      update: {
        $set: {
          paid: isCleared,
          paymentStatus: status,
          paymentAmount: isCleared
            ? invoice.allocatedAmount
            : 0,
          duePayment: isCleared
            ? invoice.tdsAmount || 0
            : 0,
          bulkUpload: false
        },
        $inc: {
          paymentVersion: 1
        }
      }
    }
  }));
};

export const updatePaymentStatus = async (
  db,
  { paymentId, status }
) => {
  const session = db.client.startSession();

  try {
    await session.withTransaction(async () => {

      // 1. Fetch and validate payment
      const payment = await validatePaymentStatusUpdate(db, {
        paymentId,
        status,
        session
      });

      // 2. Prepare invoice updates
      const invoiceUpdates = preparePaymentStatusInvoiceUpdates({
        payment,
        status
      });

      if (!invoiceUpdates.length) {
        throw new Error("No associated invoices found");
      }

      // 3. Update associated invoices
      const invoiceResult = await db
        .collection("invoices")
        .bulkWrite(invoiceUpdates, { session });

      if (invoiceResult.matchedCount !== invoiceUpdates.length) {
        throw new Error("Failed to update all associated invoices");
      }

      // 4. Update payment status
      const paymentResult = await db
        .collection("payments")
        .updateOne(
          {
            _id: payment._id,
            status: payment.status
          },
          {
            $set: {
              status,
              clearedFromPdc: true,
              updatedAt: new Date()
            }
          },
          { session }
        );

      if (paymentResult.modifiedCount !== 1) {
        throw new Error("Failed to update payment status");
      }
    });

    return {
      success: true,
      message: status === "CLEARED"
        ? "Payment cleared successfully"
        : "Payment reverted to PDC successfully"
    };

  } finally {
    await session.endSession();
  }
};

export const getDueSummary = async (db, company) => {
  const [result] = await db.collection("invoices").aggregate([
    {
      $match: {
        company,
        paid: { $ne: true },
        paymentStatus: {
          $nin: ["CLEARED", "PDC_RECEIVED"]
        }
      }
    },
    {
      $group: {
        _id: null,
        totalDue: {
          $sum: {
            $convert: {
              input: "$goodsDescription.Total",
              to: "double",
              onError: 0,
              onNull: 0
            }
          }
        },
        unpaidInvoiceCount: {
          $sum: 1
        }
      }
    }
  ]).toArray();

  return {
    totalDue: Math.round((result?.totalDue || 0) * 100) / 100,
    unpaidInvoiceCount: result?.unpaidInvoiceCount || 0
  };
};