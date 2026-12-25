let browser = null;
let browserPromise = null;

const isProduction = process.env.NODE_ENV === "prod";

export const getBrowser = async () => {
    if (browser?.connected) {
        return browser;
    }

    if (browserPromise) {
        return browserPromise;
    }

    browserPromise = (async () => {
        if (isProduction) {
            const puppeteer = (await import("puppeteer-core")).default;
            const chromium = (await import("@sparticuz/chromium")).default;

            browser = await puppeteer.launch({
                args: chromium.args,
                defaultViewport: chromium.defaultViewport,
                executablePath: await chromium.executablePath(),
                headless: chromium.headless
            });
        } else {
            const puppeteer = (await import("puppeteer")).default;

            browser = await puppeteer.launch();
        }

        browser.on("disconnected", () => {
            browser = null;
        });

        return browser;
    })();

    try {
        return await browserPromise;
    } finally {
        browserPromise = null;
    }
};

export const generatePdf = async (html, options = {}) => {
    let page;

    try {
        const browser = await getBrowser();

        page = await browser.newPage();

        await page.setContent(html, {
            waitUntil: "networkidle0"
        });

        const pdfBuffer = await page.pdf({
            format: "A4",
            printBackground: true,
            ...options
        });

        return Buffer.from(pdfBuffer);
    } finally {
        if (page && !page.isClosed()) {
            await page.close().catch((error) => {
                console.error("Error closing PDF page:", error);
            });
        }
    }
};

export const sendPdfResponse = (
    res,
    pdfBuffer,
    filename,
    inline = false
) => {
    const sanitizedFilename = filename.replace(
        /[\/\\:*?"<>|\r\n]/g,
        "-"
    );

    const finalFilename = sanitizedFilename.endsWith(".pdf")
        ? sanitizedFilename
        : `${sanitizedFilename}.pdf`;

    res.set({
        "Content-Type": "application/pdf",
        "Content-Disposition": `${
            inline ? "inline" : "attachment"
        }; filename="${finalFilename}"`,
        "Content-Length": pdfBuffer.length
    });

    return res.send(pdfBuffer);
};