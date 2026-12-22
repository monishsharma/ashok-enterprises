import express from "express";
import { getPdcSummary } from "../../helper/paymentHelper.js";
import { db } from "../../db/connection.js";


const router = express.Router();

router.get("/", async (req, res) => {
    try {
        const summary = await getPdcSummary(db, "PADMA");

        const notifications = [];

        const getChequeLabel = (count) =>
            count === 1 ? "cheque" : "cheques";

        // 1. Overdue cheques
        if (summary.overdueChequeCount > 0) {
            const count = summary.overdueChequeCount;

            notifications.push({
                id: "PDC_OVERDUE",
                type: "PDC_CLEARANCE",
                company: "PADMA",
                severity: "error",
                title: "Overdue cheques",
                message: `${count} ${getChequeLabel(count)} pending clearance`,
                count,
                amount: summary.overdueChequeAmount,
                target: "/payment/PADMA?tab=PDC&filter=OVERDUE"
            });
        }

        // 2. Cheques due today
        if (summary.dueTodayCount > 0) {
            const count = summary.dueTodayCount;

            notifications.push({
                id: "PDC_DUE_TODAY",
                type: "PDC_CLEARANCE",
                company: "PADMA",
                severity: "warning",
                title: "Cheques due today",
                message: `${count} ${getChequeLabel(count)} due for clearance today`,
                count,
                amount: summary.dueTodayAmount,
                target: "/payment/PADMA?tab=PDC&filter=TODAY"
            });
        }

        // 3. Upcoming cheques within the next 3 days
        if (summary.upcomingSoonCount > 0) {
            const count = summary.upcomingSoonCount;

            let dueLabel = "within the next 3 days";

            if (summary.dueTomorrowCount === count) {
                dueLabel = "tomorrow";
            } else if (summary.dueInTwoDaysCount === count) {
                dueLabel = "in 2 days";
            } else if (summary.dueInThreeDaysCount === count) {
                dueLabel = "in 3 days";
            }

            notifications.push({
                id: "PDC_UPCOMING",
                type: "PDC_CLEARANCE",
                company: "PADMA",
                severity: "info",
                title: "Upcoming cheques",
                message: `${count} ${getChequeLabel(count)} due ${dueLabel}`,
                count,
                amount: summary.upcomingSoonAmount,
                target: "/payment/PADMA?tab=PDC&filter=UPCOMING"
            });
        }

        return res.status(200).json({
            total: notifications.reduce(
                (sum, item) => sum + item.count,
                0
            ),
            urgentCount: summary.dueChequeCount || 0,
            notifications
        });

    } catch (err) {
        console.error("Failed to fetch notifications:", err);

        return res.status(500).json({
            success: false,
            message: "Failed to fetch notifications"
        });
    }
});

export default router;