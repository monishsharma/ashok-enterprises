import express from "express";
import { db, client } from "../../db/connection.js";
import { fetchManualPaymentInvoices, fetchPayments, findExistingManualPayments, getClearedSummary, getPaymentMonthFilter, getPdcSummary, prepareManualInvoiceUpdates, prepareManualPaymentDocument, saveManualPayment, updatePaymentStatus } from "../../helper/paymentHelper.js";
import { ObjectId } from "mongodb";

const router = express.Router();

router.get("/", async (req, res) => {
    try {
        const { company, month, year, status, search, customerId } = req.query;

        const searchTerm = typeof search === "string"
            ? search.trim()
            : "";

        const monthFilter = getPaymentMonthFilter({
            company, month, year
        });

        const [payments, clearedSummary, pdcSummary] =
            await Promise.all([
                fetchPayments(db, {
                    company,
                    monthFilter,
                    status,
                    search: searchTerm,
                    customerId
                }),
                getClearedSummary(db, monthFilter),
                getPdcSummary(db, company)
            ]);

        return res.status(200).json({
            payments,
            total: payments.length,
            summary: {
                ...clearedSummary,
                ...pdcSummary
            }
        });

    } catch (error) {
        console.error("Get payments error:", error);

        return res.status(500).json({
            error: error.message
        });
    }
});

router.post("/entry", async (req, res) => {
    try {
        const { company, paymentDate, mode, referenceNo, status, invoices } = req.body;

        //safechecks validate
        if (!Array.isArray(invoices) || !invoices.length) {
            return res.status(400).json({
                error: "At least one invoice is required"
            });
        }

        const matchedInvoices = await fetchManualPaymentInvoices(
            db,
            company,
            invoices
        );

        //safechecks validate
        if (matchedInvoices.length !== invoices.length) {
            return res.status(400).json({
                error: "Invalid or duplicate invoices selected"
            });
        }

        //safechecks validate
        if (matchedInvoices.some(invoice => invoice.paid === true)) {
            return res.status(409).json({
                error: "Selected invoice is already paid"
            });
        }

        const existingPayments = await findExistingManualPayments(
            db,
            company,
            matchedInvoices
        );

        //safechecks validate
        if (existingPayments.length) {
            return res.status(409).json({
                error: "Payment already recorded for selected invoice"
            });
        }

        const paymentDocument = prepareManualPaymentDocument(
            req.body,
            matchedInvoices
        );

        const invoiceBulkOps = prepareManualInvoiceUpdates(paymentDocument);

        const paymentId = await saveManualPayment({
            client,
            db,
            paymentDocument,
            invoiceBulkOps
        });

        return res.status(201).json({
            message: status === "PDC_RECEIVED"
                ? "Cheque recorded successfully"
                : "Payment recorded successfully",
            paymentId,
            status
        });


    } catch (error) {
        console.error("Manual payment error:", error);

        return res.status(500).json({
            error: "Failed to record payment",
        });
    }
});


router.patch("/:paymentId/status", async (req, res) => {
    try {
        const { paymentId } = req.params;
        const { status } = req.body;

        const result = await updatePaymentStatus(db, {
            paymentId,
            status
        });

        return res.status(200).json(result);

    } catch (error) {
        console.error("Update payment status error:", error);

        return res.status(error.statusCode || 500).json({
            error: error.message
        });
    }
});

router.delete("/delete/entry/:invoiceId", async (req, res) => {
    const session = client.startSession();

    try {
        const invoiceId = new ObjectId(req.params.invoiceId);

        await session.withTransaction(async () => {
            await db.collection("invoices").updateOne(
                { _id: invoiceId },
                { $inc: { paymentVersion: 1 } },
                { session }
            );

            const payment = await db.collection("payments").findOne(
                {
                    "invoices.invoiceId": invoiceId,
                    status: req.query.status === "PDC_RECEIVED"
                        ? "PDC_RECEIVED"
                        : { $in: ["CLEARED", "PDC_RECEIVED"] }
                },
                { session }
            );

            if (!payment || payment.invoices.length !== 1) {
                throw new Error("No removable single-invoice payment found");
            }

            await db.collection("payments").deleteOne(
                { _id: payment._id },
                { session }
            );

            await db.collection("invoices").updateOne(
                { _id: invoiceId },
                {
                    $set: {
                        paid: false,
                        paymentAmount: 0,
                        duePayment: 0,
                        bulkUpload: false,
                        paymentStatus: "PENDING",
                    },
                    $unset: {
                        date: "",
                        mode: "",
                        referenceNo: ""
                    }
                },
                { session }
            );
        });

        return res.status(200).json({
            message: "Payment removed successfully"
        });

    } catch (error) {
        console.error("Remove payment error:", error);

        return res.status(500).json({
            error: error.message
        });

    } finally {
        await session.endSession();
    }
});

export default router;

router.get("/imports", async (req, res) => {
    try {
        const { financialYear, search } = req.query;

        const searchTerm =
            typeof search === "string" ? search.trim() : "";

        const filter = {
            company: "ASHOK"
        };

        if (financialYear) {
            const year = Number(financialYear);

            if (!Number.isInteger(year) || year < 2000 || year > 2100) {
                return res.status(400).json({
                    error: "Invalid financial year"
                });
            }

            // Apply financial year only when search is inactive
            if (!searchTerm) {
                const startDate = new Date(
                    Date.UTC(year, 3, 1)
                );

                const endDate = new Date(
                    Date.UTC(year + 1, 3, 1)
                );

                // Convert IST boundaries to UTC
                startDate.setUTCMinutes(
                    startDate.getUTCMinutes() - 330
                );

                endDate.setUTCMinutes(
                    endDate.getUTCMinutes() - 330
                );

                filter.importedAt = {
                    $gte: startDate,
                    $lt: endDate
                };
            }
        }

        if (searchTerm) {
            const escapedSearch = searchTerm.replace(
                /[.*+?^${}()|[\]\\]/g,
                "\\$&"
            );

            const isNumeric = /^\d+$/.test(searchTerm);

            const invoiceRegex = isNumeric
                ? `-${escapedSearch}$`
                : escapedSearch;

            // Find uploads containing matching invoices
            const matchingImports = await db
                .collection("payments")
                .aggregate([
                    {
                        $match: {
                            company: "ASHOK",
                            importId: {
                                $exists: true,
                                $ne: null
                            },
                            "invoices.invoiceNo": {
                                $regex: invoiceRegex,
                                $options: "i"
                            }
                        }
                    },
                    {
                        $group: {
                            _id: "$importId"
                        }
                    }
                ])
                .toArray();

            const matchingImportIds = matchingImports.map(
                (item) => item._id
            );

            // Match either filename or associated invoice
            filter.$or = [
                {
                    fileName: {
                        $regex: escapedSearch,
                        $options: "i"
                    }
                },
                {
                    _id: {
                        $in: matchingImportIds
                    }
                }
            ];
        }

        const uploadHistory = await db
            .collection("paymentImports")
            .find(filter, {
                projection: { fileHash: 0 }
            })
            .sort({ importedAt: -1 })
            .toArray();

        return res.status(200).json({
            uploadHistory,
            total: uploadHistory.length
        });

    } catch (error) {
        console.error("Upload history error:", error);

        return res.status(500).json({
            error: "Failed to fetch upload history"
        });
    }
});

router.get("/imports/:importId", async (req, res) => {
    try {
        const { importId } = req.params;

        if (!ObjectId.isValid(importId)) {
            return res.status(400).json({
                error: "Invalid import ID",
            });
        }

        const importObjectId = new ObjectId(importId);

        const importDetails = await db
            .collection("paymentImports")
            .findOne(
                {
                    _id: importObjectId,
                    company: "ASHOK",
                },
                {
                    projection: { fileHash: 0 },
                }
            );

        if (!importDetails) {
            return res.status(404).json({
                error: "Import not found",
            });
        }

        const payments = await db
            .collection("payments")
            .find({
                company: "ASHOK",
                importId: importObjectId,
            })
            .sort({ paymentDate: -1 })
            .toArray();

        return res.status(200).json({
            importDetails,
            payments,
            total: payments.length,
        });

    } catch (error) {
        console.error("Import details error:", error);

        return res.status(500).json({
            error: "Failed to fetch import details",
        });
    }
});

router.get("/invoice/:invoiceId", async (req, res) => {
    try {
        const { invoiceId } = req.params;

        if (!ObjectId.isValid(invoiceId)) {
            return res.status(400).json({
                error: "Invalid invoice ID"
            });
        }

        const payments = await db.collection("payments")
            .find({
                "invoices.invoiceId": new ObjectId(invoiceId)
            })
            .sort({
                paymentDate: -1,
                createdAt: -1
            })
            .toArray();

        return res.status(200).json({
            payments,
            total: payments.length
        });

    } catch (error) {
        console.error("Get invoice payments error:", error);

        return res.status(500).json({
            error: error.message
        });
    }
});