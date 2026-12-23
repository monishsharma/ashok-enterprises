import { db } from "./db/connection.js";
import { fetchEtimeAttendance } from "./helper/eTimeOffice.js";
import moment from "moment";

/* =====================================================
   CONFIGURATION
===================================================== */

const collectionName =
  process.env.NODE_ENV === "dev"
    ? "attendance"
    : "employeeDetails";

const SHIFT_START = "09:00";
const CHECKIN_GRACE = "09:11";

const SHIFT_END = "17:30";
const OT_START_TIME = "18:00";
const OT_CUTOFF = "19:30";

const MAX_OT_MIN = 120;
const LUNCH_BREAK_MIN = 30;

/* ---------- SUNDAY CONFIG ---------- */

const SUNDAY_SHIFT_START = "06:00";
const SUNDAY_CHECKIN_GRACE = "06:10";
const SUNDAY_SHIFT_END = "14:00";

const SPECIAL_SHFIT_END = "14:30";

/* =====================================================
   BIOMETRIC CRON
===================================================== */

export const fetchETimeOfficeDataCron = async () => {
  const today = moment().utcOffset("+05:30");

  const fromDate = today.format("DD/MM/YYYY");
  const toDate = fromDate;

  const isoDate = today.format("YYYY-MM-DD");
  const month = today.format("MMMM");
  const year = today.year();

  const isSpecialShift = false;

  const isActualSunday = today.day() === 0;
  const isSunday = isActualSunday || isSpecialShift;

  let skipped = 0;

  try {
    /* ---------- FETCH BIOMETRIC DATA ---------- */

    const biometricData = await fetchEtimeAttendance({
      fromDate,
      toDate,
    });

    if (!Array.isArray(biometricData)) {
      throw new Error("Invalid biometric response");
    }

    const employeeCollection = db.collection(collectionName);

    /* ---------- FETCH EMPLOYEES ---------- */

    const empCodes = biometricData.map((d) => d.Empcode);

    const employees = await employeeCollection
      .find(
        {
          empCode: { $in: empCodes },
        },
        {
          projection: {
            _id: 1,
            empCode: 1,
          },
        }
      )
      .toArray();

    const employeeMap = new Map(
      employees.map((employee) => [
        employee.empCode,
        employee,
      ])
    );

    const bulkOps = [];

    /* =====================================================
       PROCESS ATTENDANCE
    ===================================================== */

    for (const d of biometricData) {
      const employee = employeeMap.get(d.Empcode);

      if (!employee) {
        skipped++;
        continue;
      }

      if (d.DateString !== fromDate) {
        skipped++;
        continue;
      }

      const baseAttendance = {
        date: isoDate,
        month,
        year,
        isSpecialShift,
        isSunday,
        source: "BIOMETRIC",
      };

      let attendanceObj;

      /* =====================================================
         ABSENT USERS
      ===================================================== */

      if (d.Status === "A") {
        attendanceObj = {
          ...baseAttendance,

          isSunday: isActualSunday,

          status: false,
          isAbsent: true,
          isOverTime: false,

          checkinTime: null,
          checkoutTime: null,

          totalWorkingHours: {
            hours: 0,
            min: 0,
          },

          overTimeHours: {
            hours: 0,
            min: 0,
          },

          remark: "Absent (from eTime)",
        };
      } else {
        /* =====================================================
           PRESENT USERS
        ===================================================== */

        const parseTime = (time) =>
          moment.parseZone(
            `${d.DateString} ${time} +05:30`,
            "DD/MM/YYYY HH:mm Z",
            true
          );

        /* ---------- RAW TIMES ---------- */

        const actualCheckin = parseTime(d.INTime);
        const actualCheckout = parseTime(d.OUTTime);

        if (!actualCheckin.isValid()) {
          skipped++;
          continue;
        }

        /* ---------- SHIFT CONFIGURATION ---------- */

        const shiftStart = parseTime(
          isSunday ? SUNDAY_SHIFT_START : SHIFT_START
        );

        const graceEnd = parseTime(
          isSunday ? SUNDAY_CHECKIN_GRACE : CHECKIN_GRACE
        );

        const shiftEnd = parseTime(
          isSpecialShift
            ? SPECIAL_SHFIT_END
            : isSunday
              ? SUNDAY_SHIFT_END
              : SHIFT_END
        );

        const otStart = parseTime(OT_START_TIME);
        const cutoffCheckout = parseTime(OT_CUTOFF);

        /* ---------- CHECK-IN NORMALIZATION ---------- */

        const finalCheckin = actualCheckin.isBefore(graceEnd)
          ? shiftStart
          : actualCheckin;

        let finalCheckout = null;
        let totalMinutes = 0;
        let otMinutes = 0;
        let remark = "";

        /* ---------- VALID CHECKOUT ---------- */

        if (actualCheckout.isValid()) {
          /* ---------- CHECKOUT NORMALIZATION ---------- */

          if (isSunday) {
            finalCheckout = moment.min(
              actualCheckout,
              shiftEnd
            );
          } else {
            if (actualCheckout.isBefore(shiftEnd)) {
              finalCheckout = actualCheckout;
            } else if (actualCheckout.isBefore(otStart)) {
              finalCheckout = shiftEnd;
            } else if (
              actualCheckout.isAfter(cutoffCheckout)
            ) {
              finalCheckout = cutoffCheckout;
            } else {
              finalCheckout = actualCheckout;
            }
          }

          /* ---------- WORKING HOURS ---------- */

          const workingCheckout = moment.min(
            finalCheckout,
            shiftEnd
          );

          totalMinutes = workingCheckout.diff(
            finalCheckin,
            "minutes"
          );

          if (!isSunday || isSpecialShift) {
            totalMinutes -= LUNCH_BREAK_MIN;
          }

          totalMinutes = Math.max(0, totalMinutes);

          /* ---------- OVERTIME ---------- */

          if (!isSunday) {
            otMinutes = finalCheckout.diff(
              shiftEnd,
              "minutes"
            );

            otMinutes = Math.max(
              0,
              Math.min(otMinutes, MAX_OT_MIN)
            );
          }

          /* ---------- REMARK ---------- */

          if (isSpecialShift) {
            remark = "Special shift (06:00–14:30)";
          } else if (isSunday) {
            remark = "Sunday shift (06:00–14:00)";
          } else if (
            actualCheckout.isAfter(cutoffCheckout)
          ) {
            remark = "OT capped at 19:30";
          } else if (
            actualCheckout.isSameOrAfter(shiftEnd) &&
            actualCheckout.isBefore(otStart)
          ) {
            remark = "Checkout capped to 17:30 (no OT)";
          }
        } else {
          remark = "Checkout missing (from eTime)";
        }

        /* ---------- ATTENDANCE OBJECT ---------- */

        attendanceObj = {
          ...baseAttendance,

          status: true,
          isAbsent: false,
          isOverTime: otMinutes > 0,

          checkinTime: finalCheckin.valueOf(),

          checkoutTime: finalCheckout
            ? finalCheckout.valueOf()
            : null,

          totalWorkingHours: {
            hours: Math.floor(totalMinutes / 60),
            min: totalMinutes,
          },

          overTimeHours: {
            hours: Math.floor(otMinutes / 60),
            min: otMinutes,
          },

          remark,
        };
      }

      /* =====================================================
         UPDATE EXISTING ATTENDANCE
      ===================================================== */

      bulkOps.push({
        updateOne: {
          filter: {
            _id: employee._id,
            "attendance.date": isoDate,
          },
          update: {
            $set: {
              "attendance.$": attendanceObj,
            },
          },
        },
      });
    }

    /* =====================================================
       BULK SAVE
    ===================================================== */

    let synced = 0;
    let modified = 0;

    if (bulkOps.length > 0) {
      const result = await employeeCollection.bulkWrite(
        bulkOps,
        {
          ordered: false,
        }
      );

      synced = result.matchedCount;
      modified = result.modifiedCount;
    }

    const summary = {
      success: true,
      date: isoDate,
      total: biometricData.length,
      synced,
      modified,
      skipped,
      unmatched: bulkOps.length - synced,
    };

    console.log("Biometric attendance sync:", summary);

    return summary;
  } catch (err) {
    console.error("Biometric attendance cron failed:", err);
    throw err;
  }
};