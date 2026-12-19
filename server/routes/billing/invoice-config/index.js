import express from "express";
import { db, client } from "../../../db/connection.js";
import ejs from "ejs";
import path from "path";
import ExcelJS from "exceljs";
// import puppeteer from 'puppeteer';
import { fileURLToPath } from "url";
import { ObjectId } from "mongodb";
const router = express.Router();
import { ToWords } from "to-words";
import fs from "fs";
import { format } from "@fast-csv/format";
import {
  getCsvBody,
  getCSVHeader,
  getFileName,
} from "../../../helper/csv-helper.js";
import {
  calcualteCustomerTotals,
  calculateFYSales,
  calculateGrowth,
  calculateTonsGrowth,
  calculateTotalSales,
  calculateTotalTons,
  calculateYearlyGrowth,
  calculateYearlyPayment,
  getFYCustomerTotals,
  getFYItemBreakdown,
  getFYYearlyTotals,
  getItemBreakdown,
  getQuery,
  getRollerBreakdown,
  getYear,
  getYearlySales,
  getYearlyTons,
  monthlySalesQuery,
} from "../../../helper/growth-api-.js";
import { groupItem, monthNames } from "./constant.js";
import { checkExistingInvoice, createLedger, createTransaction, updateInvoiceNumber } from "./services.js";
import { injectId } from "../../../helper/vendor.js";
import { sealTemplate } from "../../../helper/sealTemplate.js";
import { addB2BSheet, addHsnSheet } from "../../../helper/gst-report-helper.js";

import {
  decodePaymentFile,
  checkDuplicateFile,
  parsePaymentFile,
  groupPaymentRows,
  validatePaymentGroups,
  fetchMatchingInvoices,
  classifyPayments,
  preparePaymentDocuments,
  validatePaymentDocuments,
  prepareInvoiceUpdates,
  validateDuplicateInvoices,
  prepareImportDocument,
  savePaymentImport,
} from "../../../helper/paymentHelper.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Puppeteer config
let browser;
let isProduction = process.env.NODE_ENV === "prod";
const collectionName = "invoices";
// const collectionName = isProduction ? "invoices" : "invoicesCopy";

async function getBrowser() {
  if (browser) return browser;

  if (isProduction) {
    const puppeteer = (await import("puppeteer-core")).default;
    const chromium = (await import("@sparticuz/chromium")).default;

    browser = await puppeteer.launch({
      args: chromium.args,
      defaultViewport: chromium.defaultViewport,
      executablePath: await chromium.executablePath(),
      headless: chromium.headless,
    });
  } else {
    const puppeteer = (await import("puppeteer")).default;
    browser = await puppeteer.launch();
  }

  return browser;
}

const toWords = new ToWords({
  localeCode: "en-IN",
  converterOptions: {
    currency: true,
    ignoreDecimal: false,
    ignoreZeroCurrency: false,
  },
});

const convertAmountToWords = (amount) => {
  return toWords.convert(parseFloat(amount));
};

router.get("/get-invoice-config", async (req, res) => {
  try {
    const billingCollection = db.collection("billing");
    const config = await billingCollection.findOne({});
    if (!config) {
      return res.status(404).json({ error: "Config not found" });
    }

    res.status(200).json(config);
  } catch (error) {
    console.error("❌ Server Error:", error);
    res.status(500).json({ error: "Server error" });
  }
});

router.get("/vendor/list", async (req, res) => {
  try {
    const vendorCollection = db.collection("customers");
    const vendorList = await vendorCollection.find({}).toArray();
    if (!vendorList) {
      return res.status(404).json({ error: "vendor not found" });
    }

    res.status(200).json(vendorList);
  } catch (error) {
    console.error("❌ Server Error:", error);
    res.status(500).json({ error: "Server error" });
  }
});

router.get("/get/invoice/report/:company", async (req, res) => {
  const company = req.params.company;
  const { month, year, type } = req.query;

  try {
    const invoiceCollection = db.collection(collectionName);
    const appConfig = await db.collection("config").findOne({})
    const orderTypeOptions = appConfig?.data?.materialType?.values || [];

    const currentMonthQuery = getQuery({
      month,
      year,
      type,
      previous: false,
      company,
    });

    const prevMonthQuery = getQuery({
      month,
      year,
      previous: true,
      company,
      type,
    });

    const financialYearQuery = monthlySalesQuery({
      company,
      year,
      month,
    });

    const [
      currentMonthInvoices,
      prevMonthInvoices,
      fyInvoices,
      fyResult,
      yearlyTons,
      yearlyTonsObj,
      rollerBreakdown,
      yearlyPaid,
      yearlyUnpaid,
      yearlyItemBreakdown,
      yearlyCustomerBreakdown,
    ] = await Promise.all([
      invoiceCollection
        .find(currentMonthQuery)
        .sort({ "invoiceDetail.invoiceNO": -1 })
        .toArray(),

      invoiceCollection
        .find(prevMonthQuery)
        .sort({ "invoiceDetail.invoiceNO": -1 })
        .toArray(),

      invoiceCollection
        .find(financialYearQuery)
        .toArray(),

      getFYYearlyTotals(
        invoiceCollection,
        company,
        year
      ),

      getYearlyTons({
        invoiceCollection,
        company,
        year,
      }),

      getYearlyTons({
        invoiceCollection,
        company,
        needObj: true,
        year,
      }),

      getRollerBreakdown({
        invoiceCollection,
        company,
        month,
        year,
        orderTypeOptions
      }),

      calculateYearlyPayment({
        invoiceCollection,
        company,
        paid: true,
        year,
      }),

      calculateYearlyPayment({
        invoiceCollection,
        company,
        paid: false,
        year,
      }),

      getFYItemBreakdown({
        invoiceCollection,
        company,
        year,
        orderTypeOptions
      }),

      getFYCustomerTotals({
        invoiceCollection,
        company,
        year,
      }),
    ]);

    const currentMonthSales =
      calculateTotalSales(currentMonthInvoices);

    const prevMonthSales =
      calculateTotalSales(prevMonthInvoices);

    const monthlyTotals =
      calculateFYSales(fyInvoices);

    res.status(200).json({
      sales: {
        monthly: currentMonthSales.total,
        yearly: getYearlySales({
          yearlyTotals: fyResult,
          year,
        }),
      },

      tons: {
        monthly: calculateTotalTons(currentMonthInvoices),
        yearly: yearlyTons,
      },

      growth: {
        sales: {
          monthly: calculateGrowth(
            currentMonthSales,
            prevMonthSales
          ),

          yearly: calculateYearlyGrowth({
            yearlyTotals: fyResult,
            year,
          }),
        },

        tons: {
          monthly: calculateTonsGrowth({
            currentMonthInvoices,
            prevMonthInvoices,
          }),

          yearly: calculateYearlyGrowth({
            yearlyTotals: yearlyTonsObj,
            year,
          }),
        },
      },

      payment: {
        monthly: {
          paid: currentMonthSales.paid,
          unpaid: currentMonthSales.unpaid,
        },

        yearly: {
          paid: yearlyPaid,
          unpaid: yearlyUnpaid,
        },
      },

      itemBreakdown: {
        monthly: getItemBreakdown(currentMonthInvoices, orderTypeOptions),
        yearly: yearlyItemBreakdown,
      },

      customerBreakdown: {
        monthly: calcualteCustomerTotals(
          currentMonthInvoices
        ),
        yearly: yearlyCustomerBreakdown,
      },

      monthlyTotals,
      fyResult,
      rollerBreakdown,
    });
  } catch (error) {
    console.error("❌ Server Error:", error);
    res.status(500).json({
      error: "Server error",
    });
  }
});

router.get("/invoice/list/unpaid", async (req, res) => {
  const { month, year, company } = req.query;

  if (!year) {
    return res.status(400).json({ error: "Year is required." });
  }

  try {
    const invoiceCollection = db.collection(collectionName);

    const selectedYear = Number(year);
    const yearForMonth = Number(year);

    let monthly = [];
    let yearly = [];
    const unpaidFilter = {
      company,
      paid: false,
      paymentStatus: {
        $nin: ["CLEARED", "PDC_RECEIVED"]
      }
    };
    // ----------------------------------------------------
    // ✅ 1. MONTHLY UNPAID (only if month is passed)
    // ----------------------------------------------------
    if (month) {
      const m = parseInt(month);

      const startDateMonth = new Date(yearForMonth, m - 1, 1); // first day
      const endDateMonth = new Date(yearForMonth, m, 1); // next month start

      monthly = await invoiceCollection
        .find({
          ...unpaidFilter,
          invoiceDate: { $gte: startDateMonth, $lt: endDateMonth },
        })
        .toArray();
    }

    // ----------------------------------------------------
    // ✅ 2. YEARLY UNPAID (financial year)
    // FY 2025 = 01-Apr-2025 → 31-Mar-2026
    // ----------------------------------------------------
    const fyStart = new Date(selectedYear, 3, 1); // Apr 1st
    const fyEnd = new Date(selectedYear + 1, 2, 31, 23, 59, 59); // Mar 31 next year
    yearly = await invoiceCollection
      .find({
        ...unpaidFilter,
        invoiceDate: { $gte: fyStart, $lte: fyEnd },
      })
      .toArray();

    // ----------------------------------------------------
    // SEND RESPONSE
    // ----------------------------------------------------
    res.status(200).json({
      month: month || null,
      financialYear: `${selectedYear}-${selectedYear + 1}`,
      monthly,
      yearly,
    });
  } catch (error) {
    console.error("❌ Server Error:", error);
    res.status(500).json({ error: "Server error" });
  }
});

router.get("/invoice/list/:company", async (req, res) => {
  const { company } = req.params;

  const page = parseInt(req.query.page) || 1;
  const limit = parseInt(req.query.limit) || 10;

  const {
    month,
    year,
    customerId,
    branchId,
    eligibleForPayment
  } = req.query;

  const query = { company };

  // Month and year filter
  if (month && year) {
    const startDate = new Date(`${year}-${month}-01`);
    const endDate = new Date(startDate);

    endDate.setMonth(endDate.getMonth() + 1);

    query.invoiceDate = {
      $gte: startDate,
      $lt: endDate
    };
  }

  // Customer filter
  if (customerId) {
    query["buyerDetail.customer"] = customerId;
  }

  // Branch filter
  if (branchId) {
    query["buyerDetail.branch"] = branchId;
  }

  // Eligible invoices for payment
  if (eligibleForPayment === "true") {
    query.paid = { $ne: true };

    query.paymentStatus = {
      $nin: ["PDC_RECEIVED", "CLEARED"]
    };
  }

  try {
    const invoiceCollection = db.collection(collectionName);

    const totalCount = await invoiceCollection.countDocuments(query);

    const invoiceList = await invoiceCollection
      .find(query)
      .toArray();

    if (!invoiceList.length && eligibleForPayment !== "true") {
      return res.status(404).json({
        error: "No invoices found"
      });
    }

    const sortedInvoices = invoiceList.sort((a, b) => {
      const aNum =
        parseInt(a.invoiceDetail.invoiceNO.split("-").pop()) || 0;

      const bNum =
        parseInt(b.invoiceDetail.invoiceNO.split("-").pop()) || 0;

      return bNum - aNum;
    });

    return res.status(200).json({
      data: sortedInvoices,
      currentPage: page,
      totalPages: Math.ceil(totalCount / limit),
      totalItems: totalCount
    });

  } catch (error) {
    console.error("❌ Server Error:", error);

    return res.status(500).json({
      error: "Server error"
    });
  }
});

router.get("/invoice/:id", async (req, res) => {
  const id = new ObjectId(req.params.id);
  try {
    const invoiceCollection = await db
      .collection(collectionName)
      .findOne({ _id: id });
    if (!invoiceCollection) {
      return res.status(404).json({ error: "invoice not found" });
    }

    res.status(200).json(invoiceCollection);
  } catch (error) {
    console.error("❌ Server Error:", error);
    res.status(500).json({ error: "Server error" });
  }
});

router.get("/vendor/:id", async (req, res) => {
  try {
    const vendorId = new ObjectId(req.params.id);

    const result = await db.collection("customers").findOne({
      _id: vendorId,
    });

    if (!result) {
      return res.status(404).json({ error: "Vendor not found" });
    }

    res.json(result);
  } catch (err) {
    console.error("Error fetching vendor:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

router.post("/update/vendor/list", async (req, res) => {
  const payload = req.body;
  injectId(payload);
  try {
    const vendorCollection = db.collection("customers");
    const result = await vendorCollection.insertOne(payload);
    res.status(200).json(result);
  } catch (error) {
    console.error("❌ Server Error:", error);
    res.status(500).json({ error: "Server error" });
  }
});


router.patch("/update/vendor/:id", async (req, res) => {
  try {
    const { id } = req.params;

    if (!ObjectId.isValid(id)) {
      return res.status(400).json({ error: "Invalid vendor ID" });
    }

    const vendorId = new ObjectId(id);
    const payload = req.body;
    injectId(payload);
    const vendorCollection = db.collection("customers");

    const result = await vendorCollection.updateOne(
      { _id: vendorId },
      { $set: payload }
    );

    if (result.matchedCount === 0) {
      return res.status(404).json({ error: "Vendor not found" });
    }

    res.status(200).json(result);
  } catch (error) {
    console.error("❌ Server Error:", error);
    res.status(500).json({ error: "Server error" });
  }
});

router.post("/invoice", async (req, res) => {
  const data = req.body;
  const company = data.invoiceDetail.company || "ASHOK";

  try {
    // Check for duplicate invoice number
    const isInvoiceExist = await checkExistingInvoice({ invoiceData: data, collectionName });

    if (isInvoiceExist) {
      return res.status(400).json({
        error: "Invoice number already exists.",
      });
    }

    // Add metadata
    data._id = new ObjectId();
    data.company = company;
    data.invoiceDate = new Date(data.invoiceDetail.invoiceDate);

    await db.collection(collectionName).insertOne(data);

    // update Invoice Number

    await updateInvoiceNumber({ invoiceData: data });

    // create ledger entry if customer doesn't exist

    const ledger = await createLedger({ invoiceData: data });

    // CREATE TRANSACTION

    await createTransaction({ invoiceData: data, ledgerId: ledger._id });

    res.status(201).json({ message: "Invoice saved", id: data._id });
  } catch (error) {
    console.error("Error saving invoice:", error);
    res.status(500).send("Internal server error");
  }
});

router.patch("/update/invoice/:id", async (req, res) => {
  try {
    if (!ObjectId.isValid(req.params.id)) {
      return res.status(400).json({
        error: "Invalid invoice id",
      });
    }

    const id = new ObjectId(req.params.id);
    const payload = { ...req.body };

    delete payload._id;

    if (payload.invoiceDetail?.invoiceDate) {
      payload.invoiceDate = new Date(
        payload.invoiceDetail.invoiceDate
      );
    }

    const invoicesCol = db.collection(collectionName);

    const result = await invoicesCol.updateOne(
      { _id: id },
      { $set: payload }
    );

    if (!result.matchedCount) {
      return res.status(404).json({
        error: "Invoice not found",
      });
    }

    const updatedInvoice = await invoicesCol.findOne({
      _id: id,
    });

    return res.status(200).json({
      message: "Invoice saved",
      invoice: updatedInvoice,
    });

  } catch (err) {
    console.error("❌ Server Error:", err);

    return res.status(500).json({
      error: "Server error",
    });
  }
});

router.get("/generate-pdf/:id/:downloadOriginal", async (req, res) => {
  const browser = await getBrowser();
  const page = await browser.newPage();
  const downloadOriginal = req.params.downloadOriginal === "true";
  const { id } = req.params;


  try {
    const data = await db
      .collection(collectionName)
      .findOne({ _id: new ObjectId(id) });
    const appConfig = await db.collection("config").findOne({})
    if (!data) return res.status(404).send("Invoice not found");
    const companyType = data.company || "ASHOK";
    const img = companyType === "ASHOK" ? "ashok.png" : "padma1.png";
    const bankDetail =
      companyType === "PADMA"
        ? `
        <ul style="margin: 0; text-align: left; padding-left: 20px; list-style-type: decimal; line-height: 1.5;">
        <li>HDFC Bank (Kanti Nagar Gwalior, MP, 474002)<br />A/C NO: 50200047766504 <br/> IFSC CODE: HDFC0009437</li>
        <li>Goods once sold will not be back</li>
        <li>Subject to Gwalior jurisdiction only</li>
        </ul>`
        : `
        <ul style="margin: 0; text-align: left; padding-left: 20px; list-style-type: decimal; line-height: 1.5;">
        <li>STATE BANK OF INDIA (SME BRANCH PATANKAR BAZAR LASHKAR)<br />A/C NO: 63008044566 <br/> IFSC CODE: SBIN0030119</li>
        <li>Goods once sold will not be back</li>
        <li>Subject to Gwalior jurisdiction only</li>
        </ul>`;

    const logoPath = path.join(__dirname, img);
    const imageBuffer = fs.readFileSync(logoPath);
    const base64Image = imageBuffer.toString("base64");
    const mimeType = "image/png"; // or jpg if it's jpeg
    const logoDataURI = `data:${mimeType};base64,${base64Image}`;
    const amountInWords = `Indian Rupees  ${convertAmountToWords(
      data.goodsDescription.Total,
    )}`;
    const invoiceHeightData = appConfig.data.pdfConfig.values;
    const ashokInvoiceHeight = invoiceHeightData[0];
    const padmaInvoiceHeight = invoiceHeightData[1];
    const date = new Date(data.invoiceDetail.invoiceDate);
    const formattedDate = `${String(date.getDate()).padStart(2, "0")}-${String(
      date.getMonth() + 1,
    ).padStart(2, "0")}-${date.getFullYear()}`;
    const returnHeight = () => {
      if (data.company === "ASHOK") {
        if (req.params.downloadOriginal) return `${ashokInvoiceHeight.originalHeight}px`;
        return `${ashokInvoiceHeight.duplicateHeight}px`;
      }
      if (data.company === "PADMA") {
        if (req.params.downloadOriginal) return `${padmaInvoiceHeight.originalHeight}px`;
        return `${padmaInvoiceHeight.duplicateHeight}px`;
      }
    };
    const getSealLogoTopValue = () => {
      if (data.company === "ASHOK") {
        if (downloadOriginal) return "22.5%";
        return "20%";
      }
      if (data.company === "PADMA") {
        if (downloadOriginal) return "20%";
        return "20%";
      }
    };

    const sealHtml = sealTemplate({
      sealText: companyType === "ASHOK" ? "ASHOK ENTERPRISES" : "PADMA ENGG WORKS",
      city: "GWALIOR"
    });
    // if (companyType === "PADMA") {
    //     const { finalItems } = groupItem({ selectedItem: data.goodsDescription.items, selectedCompany: data.company});
    //     data.goodsDescription.items = finalItems;
    // }
    // data.goodsDescription.poDisplay = poDisplay;
    // data.goodsDescription.poArray = poArray;

    const fileDir = companyType === "ASHOK" ? "./templates/ashokInvoice.ejs" : "./templates/padmaInvoice.ejs";

    const html = await ejs.renderFile(
      path.join(__dirname, fileDir),
      {
        data,
        formattedDate,
        amountInWords,
        logoBase64: logoDataURI,
        bankDetail,
        sealHtml,
        sealText: companyType === "ASHOK" ? "ASHOK ENTERPRISES" : "PADMA ENGG WORKS",
        showLogo: req.params.downloadOriginal === "true",
        height: returnHeight(),
        isUniqueVendor: data.buyerDetail.customer == "67ff5f24083de5839961ea7b",
      },
    );


    await page.setContent(html, { waitUntil: "networkidle0" });

    const pdfBuffer = await page.pdf({
      format: "LEGAL",
      margin: {
        top: req.params.downloadOriginal ? "6px" : "15px",
        bottom: 0,
        left: "10px",
        right: "10px",
      },
      printBackground: true,
      scale: 0.9,
    });

    await page.close(); // don't close browser, just the page
    const sanitizeFilename = (name) => name.replace(/[\/\\:*?"<>|]/g, "-");
    const invoiceNo = data.invoiceDetail.invoiceNO || "invoice";
    res.set({
      "Content-Type": "application/pdf",
      "Content-Disposition": `attachment; filename=${sanitizeFilename(
        invoiceNo,
      )}.pdf`,
      "Content-Length": pdfBuffer.length,
    });

    res.send(Buffer.from(pdfBuffer));
  } catch (error) {
    console.error("Error generating PDF:", error);
    res.status(500).send("Internal server error");
  }
});

router.post("/generate-csv", async (req, res) => {
  const { month, year, company, GST, forUnpaid: unpaid } = req.query;
  let unpaidInvoicesList;
  let unpaidInvoicestartDate; let unpaidInvoiceEndDate;
  const forGST = GST === "true";
  const forUnpaid = unpaid === "true";
  if (!year) {
    return res.status(400).json({ error: "Month and year are required." });
  }

  if (forUnpaid) {

    if (month !== "undefined") {
      unpaidInvoicestartDate = new Date(`${year}-${month}-01`);
      unpaidInvoiceEndDate = new Date(unpaidInvoicestartDate);
      unpaidInvoiceEndDate.setMonth(unpaidInvoiceEndDate.getMonth() + 1);
    } else {
      unpaidInvoicestartDate = new Date(year, 3, 1); // Apr 1st
      unpaidInvoiceEndDate = new Date(year + 1, 2, 31, 23, 59, 59);
    }
    try {
      unpaidInvoicesList = await db.collection(collectionName)
        .find({
          company,
          paid: false,
          paymentStatus: {
            $nin: ["CLEARED", "PDC_RECEIVED"]
        },
          invoiceDate: { $gte: unpaidInvoicestartDate, $lte: unpaidInvoiceEndDate },
        })
        .toArray();
    } catch (error) {

    }
  }

  const startDate = new Date(`${year}-${month}-01`);
  const endDate = new Date(startDate);
  endDate.setMonth(endDate.getMonth() + 1);

  try {
    const invoices = await db
      .collection(collectionName)
      .find({
        company: company,
        invoiceDate: { $gte: startDate, $lt: endDate },
      })
      .toArray();
    const monthNames = [
      "JAN",
      "FEB",
      "MAR",
      "APR",
      "MAY",
      "JUN",
      "JUL",
      "AUG",
      "SEP",
      "OCT",
      "NOV",
      "DEC",
    ];
    const monthLabel = monthNames[parseInt(month, 10) - 1];
    res.setHeader(
      "Content-Disposition",
      `attachment; filename=${company.toUpperCase()} ${getFileName({
        forGST,
        forUnpaid,
      })} ${monthLabel || ""} ${year}.csv`,
    );
    res.setHeader("Content-Type", "text/csv");

    const csvStream = format({
      headers: getCSVHeader({ forGST, forUnpaid, company }),
    });
    csvStream.pipe(res);
    const rows = getCsvBody({
      forGST,
      forUnpaid,
      data: forUnpaid ? unpaidInvoicesList : invoices,
      company,
    });

    rows.forEach((row) => {
      csvStream.write(row);
    });

    csvStream.end();
  } catch (err) {
    console.error("Error:", err);
    res.status(500).json({ error: "Server error" });
  }
});

router.get("/generate-gst-report", async (req, res) => {
  const { month, year, company } = req.query;
  if (!month || !year) {
    return res.status(400).json({ error: "Month and year are required." });
  }
  const startDate = new Date(`${year}-${month}-01`);
  const endDate = new Date(startDate);
  endDate.setMonth(endDate.getMonth() + 1);
  try {

    const invoices = await db.collection(collectionName).find({
      company: company,
      invoiceDate: { $gte: startDate, $lt: endDate },
    }).toArray();

    const appConfig = await db.collection("config").findOne({})

    const workbook = new ExcelJS.Workbook();


    addB2BSheet({
      workbook,
      invoices,
      company,
      appConfig
    });

    addHsnSheet({
      workbook,
      invoices,
      appConfig
    });


    const monthLabel = monthNames[Number(month) - 1];

    const fileName = `${company.toUpperCase()} GST ${monthLabel} ${year}.xlsx`;

    res.setHeader(
      "Content-Disposition",
      `attachment; filename="${fileName}"`
    );

    res.setHeader(
      "Content-Type",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
    );

    const buffer = await workbook.xlsx.writeBuffer();

    res.setHeader("Content-Length", buffer.length);

    return res.send(Buffer.from(buffer));

  } catch (err) {
    console.error("GST Excel Error:", err);

    res.status(500).json({
      error: "Server error",
    })
  }


});

router.get("/hsn-codes", async (req, res) => {
  try {
    const hsnCollection = db.collection("hsnCodes");
    const hsnCodes = await hsnCollection.find({}).toArray();
    res.status(200).json(hsnCodes);
  } catch (error) {
    console.error("❌ Server Error:", error);
    res.status(500).json({ error: "Server error" });
  }
});

router.get("/bakelite-rates", async (req, res) => {
  try {
    const bakeliteRateCollection = db.collection("bakeliteRates");
    const bakeliteRates = await bakeliteRateCollection.find({}).toArray();
    res.status(200).json(bakeliteRates);
  } catch (error) {
    console.error("❌ Server Error:", error);
    res.status(500).json({ error: "Server error" });
  }
});

router.post("/bakelite-rates", async (req, res) => {
  try {
    const bakeliteRateCollection = db.collection("bakeliteRates");
    let result = await bakeliteRateCollection.insertOne(req.body);
    res.status(201).send(result);
  } catch (error) {
    console.error("❌ Server Error:", error);
    res.status(500).json({ error: "Server error" });
  }
});

router.patch("/bakelite-rates/:id", async (req, res) => {
  try {
    const { id } = req.params;
    const { _id, ...updateData } = req.body;

    const bakeliteRateCollection = db.collection("bakeliteRates");

    const result = await bakeliteRateCollection.findOneAndUpdate(
      { _id: new ObjectId(id) },
      { $set: updateData },
      { returnDocument: "after" }
    );

    res.status(200).json(result.value);
  } catch (error) {
    console.error("❌ Server Error:", error);
    res.status(500).json({ error: "Server error" });
  }
});


router.delete("/bakelite-rates/:id", async (req, res) => {
  try {
    const { id } = req.params;
    const result = await db.collection("bakeliteRates").findOneAndDelete({
      _id: new ObjectId(id),
    });
    res.status(201).send(result);
  } catch (error) {
    console.error("❌ Server Error:", error);
    res.status(500).json({ error: "Server error" });
  }
});

router.post("/hsn-codes", async (req, res) => {
  try {
    const hsnCollection = db.collection("hsnCodes");
    let result = await hsnCollection.insertOne(req.body);
    res.status(201).send(result);
  } catch (error) {
    console.error("❌ Server Error:", error);
    res.status(500).json({ error: "Server error" });
  }
});

router.patch("/hsn-codes/:id", async (req, res) => {
  try {
    const { id } = req.params;
    const { _id, ...updateData } = req.body;

    const hsnCollection = db.collection("hsnCodes");

    const result = await hsnCollection.findOneAndUpdate(
      { _id: new ObjectId(id) },
      { $set: updateData },
      { returnDocument: "after" }
    );

    res.status(200).json(result.value);
  } catch (error) {
    console.error("❌ Server Error:", error);
    res.status(500).json({ error: "Server error" });
  }
});

router.delete("/hsn-codes/:id", async (req, res) => {
  try {
    const { id } = req.params;
    const result = await db.collection("hsnCodes").findOneAndDelete({
      _id: new ObjectId(id),
    });
    res.status(201).send(result);
  } catch (error) {
    console.error("❌ Server Error:", error);
    res.status(500).json({ error: "Server error" });
  }
});

router.get("/search/invoice", async (req, res) => {
  try {
    const {
      searchTerm,
      startDate,
      endDate,
      company,
      page = 1,
      limit = 10,
    } = req.query;

    // Build query object
    const query = {};

    // Add company filter if provided
    if (company) {
      query.company = company;
    }

    // Add search term across multiple fields if provided
    if (searchTerm) {
      query.$or = [
        // Search in invoice number
        { "invoiceDetail.invoiceNO": { $regex: searchTerm, $options: "i" } },
        // Search in customer name
        { "buyerDetail.customer": { $regex: searchTerm, $options: "i" } },
        { "buyerDetail.customerName": { $regex: searchTerm, $options: "i" } },
        { "goodsDescription.po": { $regex: searchTerm, $options: "i" } },
        // Search in items array descriptions
        {
          "goodsDescription.items": {
            $elemMatch: {
              description: { $regex: searchTerm, $options: "i" },
            },
          },
        },
        {
          "goodsDescription.items": {
            $elemMatch: {
              wo: { $regex: searchTerm, $options: "i" },
            },
          },
        },
      ];
    }

    // Add date range if provided
    if (startDate || endDate) {
      query.invoiceDate = {};
      if (startDate) {
        query.invoiceDate.$gte = new Date(startDate);
      }
      if (endDate) {
        query.invoiceDate.$lte = new Date(endDate);
      }
    }

    // Calculate pagination
    // const skip = (parseInt(page) - 1) * parseInt(limit);

    // Execute search with pagination
    let [invoices, totalCount] = await Promise.all([
      db
        .collection(collectionName)
        .find(query)
        // .sort({ "invoiceDetail.invoiceNO": -1 })
        .sort({ invoiceDate: -1 })
        // .skip(skip)
        // .limit(parseInt(limit))
        .toArray(),
      db.collection(collectionName).countDocuments(query),
    ]);

    const sortedInvoices = invoices.sort((a, b) => {
      const aInv = a.invoiceDetail.invoiceNO;
      const bInv = b.invoiceDetail.invoiceNO;

      const aExact = aInv.endsWith(searchTerm);
      const bExact = bInv.endsWith(searchTerm);

      if (aExact && !bExact) return -1;
      if (!aExact && bExact) return 1;

      const aNum = parseInt(aInv.split("-").pop()) || 0;
      const bNum = parseInt(bInv.split("-").pop()) || 0;

      return bNum - aNum;
    });

    res.status(200).json({
      data: sortedInvoices,
      currentPage: parseInt(page),
      totalPages: Math.ceil(totalCount / parseInt(limit)),
      totalItems: totalCount,
    });
  } catch (error) {
    console.error("❌ Server Error:", error);
    res.status(500).json({ error: "Server error" });
  }
});

router.post("/update/payment", async (req, res) => {
  try {
    const { file, fileName } = req.body;

    if (!file) {
      return res.status(400).json({
        error: "File is required",
      });
    }

    // 1. Decode file and generate hash
    const { buffer, fileHash } = decodePaymentFile(file);

    // 2. Check duplicate upload
    const existingFile = await checkDuplicateFile(db, fileHash);

    if (existingFile) {
      return res.status(409).json({
        error: "File already uploaded (same file contents)",
        fileName: existingFile.fileName || null,
      });
    }

    // 3. Parse Excel and group payments
    const rows = parsePaymentFile(buffer);
    const payments = groupPaymentRows(rows);

    const duplicateInvoices = validateDuplicateInvoices(payments);

    if (duplicateInvoices.length > 0) {
      return res.status(400).json({
        error: "Duplicate invoices found in payment file",
        duplicateInvoices,
      });
    }

    // 4. Validate payment allocations
    const invalidPayments = validatePaymentGroups(payments);

    if (invalidPayments.length > 0) {
      return res.status(400).json({
        error: "Payment allocation mismatch",
        invalidPayments,
      });
    }

    // 5. Fetch matching invoices
    const { invoices, invoiceMap } = await fetchMatchingInvoices(
      db,
      collectionName,
      payments
    );

    // 6. Classify payments
    const {
      newPayments,
      skippedPayments,
      reviewPayments,
    } = await classifyPayments(
      db,
      payments,
      invoices,
      invoiceMap
    );

    // 7. Prepare payment documents
    const paymentDocuments = preparePaymentDocuments(
      newPayments,
      invoiceMap
    );

    // 8. Validate payment documents
    const validationError = validatePaymentDocuments(
      paymentDocuments,
      invoiceMap
    );

    if (validationError) {
      return res.status(400).json(validationError);
    }
    // 9. Update DB
    const invoiceBulkOps = prepareInvoiceUpdates(paymentDocuments);
    const importDocument = prepareImportDocument({
      fileName,
      fileHash,
      payments,
      newPayments,
      skippedPayments,
      reviewPayments,
      paymentDocuments,
    });

    paymentDocuments.forEach(payment => {
      payment.importId = importDocument._id;
    });

    if (reviewPayments.length > 0) {
      return res.status(409).json({
        error: "Some payments require manual review",
        reviewPayments,
      });
    }

    await savePaymentImport({
      client,
      db,
      collectionName,
      importDocument,
      paymentDocuments,
      invoiceBulkOps,
    });

    return res.status(200).json({
      message: "Payment uploaded successfully",

      totalUpdated: invoiceBulkOps.length,

      alreadyPaidCount: skippedPayments.reduce(
        (sum, payment) => sum + payment.invoices.length,
        0
      ),

      totalPayments: payments.length,
      newPaymentsCount: newPayments.length,
      skippedPaymentsCount: skippedPayments.length,

      importId: importDocument._id,
    });

  } catch (error) {
    console.error("Payment upload error:", error);

    return res.status(500).json({
      error: "Failed to process payment file",
    });
  }
});

router.get("/payment-details", async (req, res) => {
  let query = {};
  const { month, year } = req.query;

  if (month && year) {
    const startDate = new Date(`${year}-${month}-01`);
    const endDate = new Date(startDate);
    endDate.setMonth(endDate.getMonth() + 1);
    query.date = { $gte: startDate, $lt: endDate };
    // query.company = "ASHOK";
  }
  const invoiceCollectionQuery = { ...query, company: "ASHOK" };

  try {
    const paymentCollection = db.collection("payment");
    const invoiceCollection = db.collection(collectionName);
    const payments = await paymentCollection
      .find(query)
      .sort({ date: -1 })
      .toArray();

    const invoices = await invoiceCollection
      .find(invoiceCollectionQuery)
      .toArray();

    const totalInvoiceAmount = invoices.reduce((sum, inv) => {
      const amt = Number(inv.goodsDescription?.Total || 0);
      return sum + (Number.isFinite(amt) ? amt : 0);
    }, 0);
    const totalPaidAmount = payments.reduce((sum, inv) => {
      const amt = Number(inv.paidAmount || 0);
      return sum + (Number.isFinite(amt) ? amt : 0);
    }, 0);

    // 🔑 Group by only the date (yyyy-mm-dd), not time
    const merged = Object.values(
      payments.reduce((acc, doc) => {
        const day = new Date(doc.date).toISOString().split("T")[0];
        if (!acc[day]) {
          acc[day] = {
            ...doc,
            updates: [...doc.updates],
            date: doc.date,
          };
        } else {
          acc[day].updates.push(...doc.updates);
        }
        return acc;
      }, {}),
    );

    // 🔑 Sort updates inside each day by invoice number (descending)
    merged.forEach((dayDoc) => {
      dayDoc.updates.sort((a, b) => {
        // Extract the number from referenceNumber, e.g. "AE/25-26-203" → 203
        const numA = parseInt(a.referenceNumber?.split("-").pop(), 10);
        const numB = parseInt(b.referenceNumber?.split("-").pop(), 10);
        return numB - numA; // bigger first
      });
    });

    if (merged.length === 0) {
      return res.status(404).json({ error: "No payment records found" });
    }

    res.status(200).json(merged);
  } catch (error) {
    console.error("❌ Server Error:", error);
    res.status(500).json({ error: "Server error" });
  }
});

router.get("/get-payment-details", async (req, res) => {
  try {
    const { company } = req.query;
    console.log(company)
    if (!company) {
      return res.status(400).json({
        error: "Company is required"
      });
    }

    const invoiceCollection = db.collection("invoices");

    const payments = await invoiceCollection.aggregate([
      {
        $match: {
          company,
          paymentAmount: { $gt: 0 }
        }
      },
      {
        $project: {
          _id: 0,
          invoiceId: { $toString: "$_id" },
          referenceNo: "$invoiceDetail.invoiceNO",
          invoiceDate: "$invoiceDetail.invoiceDate",
          customerId: "$buyerDetail.customer",
          customerName: "$buyerDetail.name",
          branch: "$buyerDetail.branch",
          branchLabel: "$buyerDetail.label",
          invoiceAmount: {
            $convert: {
              input: "$goodsDescription.Total",
              to: "double",
              onError: null,
              onNull: null
            }
          },
          paymentDate: "$date",
          paymentAmount: 1,
          duePayment: 1,
          mode: 1,
          transactionRef: {
            $ifNull: ["$referenceNo", null]
          },
          paid: 1
        }
      },
      {
        $sort: { paymentDate: -1 }
      }
    ]).toArray();

    res.status(200).json(payments);
  } catch (error) {
    console.error("❌ Server Error:", error);
    res.status(500).json({ error: "Server error" });
  }
});


router.post("/duplicate/all", async (req, res) => {
  const TARGET_DB = "AEDB_dev";
  const results = [];

  try {
    // Prevent accidental copying from the wrong database
    if (db.databaseName !== "AEDB") {
      throw new Error("Source database must be AEDB");
    }

    const collections = await db.listCollections({
      type: "collection"
    }).toArray();

    for (const collection of collections) {
      const collectionName = collection.name;

      // Skip system collections
      if (collectionName.startsWith("system.")) {
        continue;
      }


      await db.collection(collectionName).aggregate([
        { $match: {} },
        {
          $out: {
            db: TARGET_DB,
            coll: collectionName
          }
        }
      ]).toArray();

      results.push({
        collection: collectionName,
        status: "success"
      });

      console.log(`Copied ${collectionName}`);
    }

    res.status(200).json({
      success: true,
      message: "All collections copied successfully",
      source: db.databaseName,
      destination: TARGET_DB,
      totalCollections: results.length,
      collections: results
    });

  } catch (err) {
    console.error(err);

    res.status(500).json({
      success: false,
      message: err.message,
      completedCollections: results
    });
  }
});

export default router;
