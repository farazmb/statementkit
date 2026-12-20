import type { PDFDocumentProxy } from "pdfjs-dist";
import pdfWorker from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import { recognizePdfPages } from "./pdf-ocr";

interface Transaction {
  Date: string;
  Description: string;
  "Withdrawals ($)": number | null;
  "Deposits ($)": number | null;
  "Balance ($)": number | null;
}

interface PdfTextItem {
  str?: string;
  transform: number[];
}

interface PdfLine {
  y: number;
  items: PdfTextItem[];
}

interface LedgerEntry {
  date: string;
  description: string;
  amount: number;
}

const app = document.querySelector<HTMLElement>("#statementTool");

if (app) {
  const mode = app.dataset.toolMode ?? "all";
  const pdfInput = app.querySelector<HTMLInputElement>("#statementPdf")!;
  const statementPicker = app.querySelector<HTMLButtonElement>("#statementPicker");
  const statementDropZone = app.querySelector<HTMLElement>("#statementDropZone");
  const statementFileName = app.querySelector<HTMLElement>("#statementFileName");
  const ledgerInput = app.querySelector<HTMLInputElement>("#ledgerFile");
  const ledgerPicker = app.querySelector<HTMLButtonElement>("#ledgerPicker");
  const ledgerFileName = app.querySelector<HTMLElement>("#ledgerFileName");
  const extractButton = app.querySelector<HTMLButtonElement>("#extractStatement")!;
  const ocrButton = app.querySelector<HTMLButtonElement>("#runOcr")!;
  const statusBox = app.querySelector<HTMLElement>("#toolStatus")!;
  const resultsPanel = app.querySelector<HTMLElement>("#toolResults")!;
  const previewBody = app.querySelector<HTMLElement>("#previewBody")!;
  const transactionCount = app.querySelector<HTMLElement>("#transactionCount")!;
  const analysisPanel = app.querySelector<HTMLElement>("#analysisPanel")!;
  const analysisSummary = app.querySelector<HTMLElement>("#analysisSummary")!;
  const categoryBody = app.querySelector<HTMLElement>("#categoryBody")!;
  const reconciliationPanel = app.querySelector<HTMLElement>("#reconciliationPanel")!;
  const reconciliationSummary = app.querySelector<HTMLElement>("#reconciliationSummary")!;
  const reconciliationBody = app.querySelector<HTMLElement>("#reconciliationBody")!;
  const bankIdInput = app.querySelector<HTMLInputElement>("#bankId");
  const accountIdInput = app.querySelector<HTMLInputElement>("#accountId");
  const tallyCompanyInput = app.querySelector<HTMLInputElement>("#tallyCompany");
  const tallyBankLedgerInput = app.querySelector<HTMLInputElement>("#tallyBankLedger");
  const tallyOffsetLedgerInput = app.querySelector<HTMLInputElement>("#tallyOffsetLedger");
  const exportButtons = Array.from(
    app.querySelectorAll<HTMLButtonElement>("[data-export]")
  );
  const resetButton = app.querySelector<HTMLButtonElement>("#resetStatementTool");

  let transactions: Transaction[] = [];
  let ledgerEntries: LedgerEntry[] = [];
  let sourceName = "bank-statement";
  let statementStart: Date | null = null;
  let statementEnd: Date | null = null;
  let currentPdf: PDFDocumentProxy | null = null;
  let selectedPdf: File | null = null;
  let processingRun = 0;

  const exportForMode: Record<string, string> = {
    csv: "csv",
    excel: "excel",
    qif: "qif",
    qbo: "qbo",
    ofx: "ofx",
    tally: "tally"
  };

  for (const button of exportButtons) {
    button.hidden =
      button.dataset.export !== "csv" &&
      button.dataset.export !== "excel" &&
      button.dataset.export !== exportForMode[mode];
    button.addEventListener("click", () => {
      const format = button.dataset.export;
      if (format) void exportTransactions(format);
    });
  }

  function setStatus(message: string, type = "") {
    statusBox.textContent = message;
    statusBox.className = `converter-status visible ${type}`;
  }

  function sanitizeSpreadsheetCell(value: unknown): unknown {
    if (typeof value !== "string") return value;
    return /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  }

  function buildSafeRows(rows: Transaction[]): Record<string, unknown>[] {
    return rows.map((row) => {
      const safe: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(row)) {
        safe[key] = sanitizeSpreadsheetCell(value);
      }
      return safe;
    });
  }

  function parseAmount(value: string) {
    const cleaned = value
      .replace(/[$£€₹,\s]/g, "")
      .replace(/^\((.*)\)$/, "-$1");
    return Number(cleaned);
  }

  function findDate(text: string) {
    const patterns = [
      /\b\d{1,2}[/-]\d{1,2}[/-]\d{2,4}\b/,
      /\b\d{4}[/-]\d{1,2}[/-]\d{1,2}\b/,
      /\b\d{1,2}\s+(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\b/i
    ];

    for (const pattern of patterns) {
      const match = text.match(pattern);
      if (match) return match[0];
    }

    return null;
  }

  function extractAmounts(text: string) {
    const matches =
      text.match(
        /(?:[$£€₹]\s*)?-?\(?\d{1,3}(?:,\d{3})*(?:\.\d{2})\)?|(?:[$£€₹]\s*)?-?\(?\d+(?:\.\d{2})\)?/g
      ) ?? [];

    return matches
      .map((raw) => ({ raw: raw.trim(), value: parseAmount(raw) }))
      .filter((amount) => Number.isFinite(amount.value));
  }

  function groupItemsByLine(items: PdfTextItem[]) {
    const lines: PdfLine[] = [];

    for (const item of items) {
      if (!item.str?.trim()) continue;
      const y = Math.round(item.transform[5]);
      let line = lines.find((entry) => Math.abs(entry.y - y) <= 3);

      if (!line) {
        line = { y, items: [] };
        lines.push(line);
      }

      line.items.push(item);
    }

    return lines
      .sort((a, b) => b.y - a.y)
      .map((line) =>
        line.items
          .sort((a, b) => a.transform[4] - b.transform[4])
          .map((item) => item.str)
          .join(" ")
          .replace(/\s+/g, " ")
          .trim()
      )
      .filter(Boolean);
  }

  function parseTransactionLines(lines: string[]) {
    const result: Transaction[] = [];
    let currentDate: string | null = null;
    let pendingDescription = "";
    let previousBalance: number | null = null;

    const periodLine = lines.find((line) => /\bfrom\b.+\bto\b/i.test(line));
    const periodMatch = periodLine?.match(
      /from\s+([A-Za-z]+\s+\d{1,2},?\s+\d{4})\s+to\s+([A-Za-z]+\s+\d{1,2},?\s+\d{4})/i
    );
    statementStart = periodMatch?.[1] ? new Date(periodMatch[1]) : null;
    statementEnd = periodMatch?.[2] ? new Date(periodMatch[2]) : null;

    const openingBalance = lines
      .map((line) =>
        line.match(/opening balance(?: on)?[^\d$]*[$£€₹]?([\d,]+\.\d{2})/i)
      )
      .find((match) => match);
    if (openingBalance?.[1]) previousBalance = parseAmount(openingBalance[1]);

    for (const line of lines) {
      const date = findDate(line);
      if (date) {
        currentDate = date;
        pendingDescription = "";
      }
      if (!currentDate) continue;

      const dateIndex = date ? line.indexOf(date) : -1;
      let descriptionText = date
        ? line.slice(dateIndex + date.length).trim()
        : line.trim();

      const transactionStart = descriptionText.search(
        /(?:EI CANADA|Overdraft|Monthly fee|Opening Balance|Closing Balance|Contactless|e-Transfer|Visa|Online|ATM|Payroll|Interac|Interest|Transfer)/i
      );
      if (
        /^(?:RBPDA|RBC|Royal Bank|P\.O\. Box|Toronto ON|account statement|[0-9]+ of [0-9]+|\*[^*]+\*)/i.test(
          descriptionText
        ) &&
        transactionStart > 0
      ) {
        descriptionText = descriptionText.slice(transactionStart).trim();
      }

      if (
        /^(RBPDA|[0-9]{4}$|[0-9]+ of [0-9]+|Royal Bank|P\.O\. Box|Toronto ON|account statement|Details of your account)/i.test(
          descriptionText
        )
      ) {
        pendingDescription = "";
        continue;
      }

      if (
        !descriptionText ||
        /^(details of your account|date\s+description|withdrawals|opening balance|summary of|important information|page \d)/i.test(
          descriptionText
        )
      ) {
        continue;
      }

      const amounts = extractAmounts(descriptionText);
      if (!amounts.length) {
        if (
          descriptionText.length >= 2 &&
          !/^(from |royal bank|account statement|rbc|[0-9]+ of \d+)/i.test(
            descriptionText
          )
        ) {
          pendingDescription = pendingDescription
            ? `${pendingDescription} ${descriptionText}`
            : descriptionText;
        }
        continue;
      }

      const isClosingBalance = /^closing balance\b/i.test(descriptionText);
      for (const amount of amounts) {
        descriptionText = descriptionText.replace(amount.raw, " ");
      }
      descriptionText = descriptionText
        .replace(/^[\s\-:|;]+/, "")
        .replace(/[|:;]+/g, " ")
        .replace(/\s+/g, " ")
        .trim();
      const combinedDescription = pendingDescription
        ? `${pendingDescription} ${descriptionText}`
        : descriptionText;
      pendingDescription = "";

      const candidate = amounts[0].value;
      let reportedBalance: number | null = null;
      if (amounts.length >= 2) {
        reportedBalance = amounts[amounts.length - 1].value;
      }

      let signedAmount = inferTransactionSign(combinedDescription, candidate);
      if (
        reportedBalance !== null &&
        previousBalance !== null &&
        !hasExplicitTransactionDirection(combinedDescription)
      ) {
        const difference = reportedBalance - previousBalance;
        if (Math.abs(difference - candidate) < 0.02) {
          signedAmount = Math.abs(candidate);
        } else if (Math.abs(difference + candidate) < 0.02) {
          signedAmount = -Math.abs(candidate);
        }
        previousBalance = reportedBalance;
      } else if (reportedBalance !== null) {
        previousBalance = reportedBalance;
      }

      if (isClosingBalance) {
        result.push({
          Date: currentDate,
          Description: "Closing Balance",
          "Withdrawals ($)": null,
          "Deposits ($)": null,
          "Balance ($)": amounts[amounts.length - 1].value
        });
        pendingDescription = "";
        continue;
      }

      const description = combinedDescription
        .replace(/[^\p{L}\p{N}.,&'()\/ -]/gu, " ")
        .replace(/\s+/g, " ")
        .trim();

      if (!description || description.length < 2) continue;
      result.push({
        Date: currentDate,
        Description: description,
        "Withdrawals ($)": signedAmount < 0 ? Math.abs(signedAmount) : null,
        "Deposits ($)": signedAmount >= 0 ? signedAmount : null,
        "Balance ($)": reportedBalance
      });
    }

    return result;
  }

  function inferTransactionSign(description: string, amount: number) {
    const text = description.toLowerCase();
    if (/\btransfer to deposit account\b/.test(text)) return -Math.abs(amount);
    if (
      /\b(autodeposit|payroll|ei canada|reversal|correction|refund|cash back|credit|salary|interest paid)\b/.test(
        text
      )
    ) {
      return Math.abs(amount);
    }
    if (/\bdeposit\b/.test(text)) return Math.abs(amount);
    if (
      /\b(withdrawal|purchase|transit|transfer sent|e-transfer sent|request fulfilled|fee|interest|payment|atm|debit|cheque|visa)\b/.test(
        text
      )
    ) {
      return -Math.abs(amount);
    }
    if (/\bonline banking transfer\b/.test(text)) return Math.abs(amount);
    return -Math.abs(amount);
  }

  function hasExplicitTransactionDirection(description: string) {
    return /\b(transfer to deposit account|online banking transfer|withdrawal|purchase|transit|transfer sent|e-transfer sent|request fulfilled|fee|interest|payment|atm|debit|cheque|visa|autodeposit|deposit|payroll|ei canada|reversal|refund|credit|salary)\b/i.test(
      description
    );
  }

  function renderTransactions(rows: Transaction[]) {
    previewBody.replaceChildren();

    for (const row of rows) {
      const tr = document.createElement("tr");
      const values = [
        row.Date,
        row.Description,
        row["Withdrawals ($)"],
        row["Deposits ($)"],
        row["Balance ($)"]
      ];
      values.forEach((value, index) => {
        const td = document.createElement("td");
        td.textContent =
          typeof value === "number" ? value.toFixed(2) : value ?? "";
        if (index >= 2) td.className = "amount";
        tr.appendChild(td);
      });
      previewBody.appendChild(tr);
    }

    transactionCount.textContent = `${rows.length} extracted rows`;
  }

  function summarizeTransactions(rows: Transaction[]) {
    const categories = new Map<string, { count: number; total: number }>();
    let deposits = 0;
    let withdrawals = 0;

    for (const row of rows) {
      const debit = row["Withdrawals ($)"] ?? 0;
      const credit = row["Deposits ($)"] ?? 0;
      withdrawals += debit;
      deposits += credit;
      if (debit <= 0) continue;
      const category = categorize(row.Description);
      const entry = categories.get(category) ?? { count: 0, total: 0 };
      entry.count++;
      entry.total += debit;
      categories.set(category, entry);
    }

    analysisSummary.textContent =
      `${rows.length} rows · Deposits ${money(deposits)} · ` +
      `Withdrawals ${money(withdrawals)} · Net ${money(deposits - withdrawals)}`;
    categoryBody.replaceChildren();
    for (const [category, totals] of [...categories].sort(
      (a, b) => b[1].total - a[1].total
    )) {
      const tr = document.createElement("tr");
      for (const value of [
        category,
        String(totals.count),
        money(totals.total)
      ]) {
        const td = document.createElement("td");
        td.textContent = value;
        tr.appendChild(td);
      }
      categoryBody.appendChild(tr);
    }
    analysisPanel.hidden = false;
  }

  function categorize(description: string) {
    const text = description.toLowerCase();
    if (/\b(payroll|salary|deposit|autodeposit|ei canada|refund|reversal)\b/.test(text)) return "Income and credits";
    if (/\b(grocery|market|iga|pharmaprix|food|restaurant|cafe|coffee|walmart)\b/.test(text)) return "Food and groceries";
    if (/\b(uber|lyft|transit|stm|taxi|gas|esso|parking)\b/.test(text)) return "Transport";
    if (/\b(rent|hydro|electric|internet|phone|rogers|bell|utility)\b/.test(text)) return "Bills and housing";
    if (/\b(transfer|e-transfer|etransfer)\b/.test(text)) return "Transfers";
    if (/\b(fee|interest)\b/.test(text)) return "Fees and interest";
    if (/\b(purchase|visa|debit|store|shop|amazon|apple|netflix)\b/.test(text)) return "Shopping and services";
    return "Other";
  }

  function money(amount: number) {
    return new Intl.NumberFormat(undefined, {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2
    }).format(amount);
  }

  function toAmount(row: Transaction) {
    return (row["Deposits ($)"] ?? 0) - (row["Withdrawals ($)"] ?? 0);
  }

  function transactionDate(value: string) {
    const fullDate = new Date(value);
    if (!Number.isNaN(fullDate.getTime()) && /\d{4}/.test(value)) {
      return fullDate;
    }

    const shortDate = value.match(
      /^\s*(\d{1,2})\s+(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\b/i
    );
    if (shortDate) {
      const month = new Date(`${shortDate[2]} 1, 2000`).getMonth();
      const startYear = statementStart?.getFullYear() ?? new Date().getFullYear();
      const endYear = statementEnd?.getFullYear() ?? startYear;
      const year =
        statementStart &&
        statementEnd &&
        statementStart.getMonth() > statementEnd.getMonth() &&
        month < statementStart.getMonth()
          ? endYear
          : startYear;
      return new Date(year, month, Number(shortDate[1]));
    }

    const monthFirst = value.match(
      /^\s*(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+(\d{1,2})\b/i
    );
    if (monthFirst) {
      const month = new Date(`${monthFirst[1]} 1, 2000`).getMonth();
      return new Date(
        statementStart?.getFullYear() ?? new Date().getFullYear(),
        month,
        Number(monthFirst[2])
      );
    }

    return null;
  }

  function fileDate(value: string, format: "qif" | "ofx") {
    const date = transactionDate(value);
    if (!date) return format === "qif" ? value : "19700101";
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, "0");
    const day = String(date.getDate()).padStart(2, "0");
    return format === "qif" ? `${month}/${day}/${year}` : `${year}${month}${day}`;
  }

  function escapeXml(value: string) {
    return value
      .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&apos;");
  }

  function makeOfx(qbo: boolean) {
    const posted = transactions.filter(
      (row) => row.Description !== "Closing Balance"
    );
    const start = posted
      .map((row) => transactionDate(row.Date))
      .filter((date): date is Date => date !== null)
      .sort((a, b) => a.getTime() - b.getTime())[0];
    const end = posted
      .map((row) => transactionDate(row.Date))
      .filter((date): date is Date => date !== null)
      .sort((a, b) => b.getTime() - a.getTime())[0];
    const startDate = start ? ofxDate(start) : "19700101";
    const endDate = end ? ofxDate(end) : startDate;
    const bankId = escapeXml(bankIdInput?.value.trim() || "00000");
    const accountId = escapeXml(accountIdInput?.value.trim() || "UNKNOWN");
    const statementTransactions = posted
      .map((row, index) => {
        const amount = toAmount(row);
        const type = amount < 0 ? "DEBIT" : "CREDIT";
        const id = `${fileDate(row.Date, "ofx")}-${index + 1}`;
        return `<STMTTRN><TRNTYPE>${type}</TRNTYPE><DTPOSTED>${fileDate(row.Date, "ofx")}</DTPOSTED><TRNAMT>${amount.toFixed(2)}</TRNAMT><FITID>${id}</FITID><NAME>${escapeXml(row.Description.slice(0, 32))}</NAME></STMTTRN>`;
      })
      .join("");

    return [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<?OFX OFXHEADER="200" VERSION="220" SECURITY="NONE" OLDFILEUID="NONE" NEWFILEUID="NONE"?>',
      `<OFX><SIGNONMSGSRSV1><SONRS><STATUS><CODE>0</CODE><SEVERITY>INFO</SEVERITY></STATUS><DTSERVER>${ofxDate(new Date())}</DTSERVER><LANGUAGE>ENG</LANGUAGE>${qbo ? `<INTU.BID>${bankId}</INTU.BID>` : ""}</SONRS></SIGNONMSGSRSV1>`,
      `<BANKMSGSRSV1><STMTTRNRS><TRNUID>1</TRNUID><STATUS><CODE>0</CODE><SEVERITY>INFO</SEVERITY></STATUS><STMTRS><CURDEF>USD</CURDEF><BANKACCTFROM><BANKID>${bankId}</BANKID><ACCTID>${accountId}</ACCTID><ACCTTYPE>CHECKING</ACCTTYPE></BANKACCTFROM>`,
      `<BANKTRANLIST><DTSTART>${startDate}</DTSTART><DTEND>${endDate}</DTEND>${statementTransactions}</BANKTRANLIST>`,
      `<LEDGERBAL><BALAMT>${transactions.at(-1)?.["Balance ($)"]?.toFixed(2) ?? "0.00"}</BALAMT><DTASOF>${endDate}</DTASOF></LEDGERBAL></STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>`
    ].join("\r\n");
  }

  function ofxDate(date: Date) {
    return `${date.getFullYear()}${String(date.getMonth() + 1).padStart(2, "0")}${String(date.getDate()).padStart(2, "0")}`;
  }

  function makeQif() {
    const records = transactions
      .filter((row) => row.Description !== "Closing Balance")
      .map(
        (row) =>
          `D${fileDate(row.Date, "qif")}\nT${toAmount(row).toFixed(2)}\nP${row.Description.replace(/[\r\n]/g, " ")}\n^`
      );
    return `!Type:Bank\n${records.join("\n")}\n`;
  }

  function makeTallyXml() {
    const company = tallyCompanyInput?.value.trim();
    const bankLedger = tallyBankLedgerInput?.value.trim();
    const offsetLedger = tallyOffsetLedgerInput?.value.trim();
    if (!company || !bankLedger || !offsetLedger) {
      setStatus(
        "Enter the Tally company name, bank ledger, and offset ledger before exporting XML.",
        "error"
      );
      return null;
    }

    const records = transactions
      .filter((row) => row.Description !== "Closing Balance")
      .map((row, index) => {
        const amount = toAmount(row);
        const date = fileDate(row.Date, "ofx");
        const isPayment = amount < 0;
        const bankAmount = amount.toFixed(2);
        const offsetAmount = (-amount).toFixed(2);
        const bankPositive = isPayment ? "Yes" : "No";
        const offsetPositive = isPayment ? "No" : "Yes";
        const type = isPayment ? "Payment" : "Receipt";
        return `<TALLYMESSAGE xmlns:UDF="TallyUDF"><VOUCHER VCHTYPE="${type}" ACTION="Create" OBJVIEW="Accounting Voucher View"><DATE>${date}</DATE><VOUCHERTYPENAME>${type}</VOUCHERTYPENAME><VOUCHERNUMBER>BSK-${index + 1}</VOUCHERNUMBER><NARRATION>${escapeXml(row.Description)}</NARRATION><ALLLEDGERENTRIES.LIST><LEDGERNAME>${escapeXml(bankLedger)}</LEDGERNAME><ISDEEMEDPOSITIVE>${bankPositive}</ISDEEMEDPOSITIVE><AMOUNT>${bankAmount}</AMOUNT></ALLLEDGERENTRIES.LIST><ALLLEDGERENTRIES.LIST><LEDGERNAME>${escapeXml(offsetLedger)}</LEDGERNAME><ISDEEMEDPOSITIVE>${offsetPositive}</ISDEEMEDPOSITIVE><AMOUNT>${offsetAmount}</AMOUNT></ALLLEDGERENTRIES.LIST></VOUCHER></TALLYMESSAGE>`;
      })
      .join("");
    return `<?xml version="1.0" encoding="UTF-8"?><ENVELOPE><HEADER><TALLYREQUEST>Import Data</TALLYREQUEST></HEADER><BODY><IMPORTDATA><REQUESTDESC><REPORTNAME>Vouchers</REPORTNAME><STATICVARIABLES><SVCURRENTCOMPANY>${escapeXml(company)}</SVCURRENTCOMPANY></STATICVARIABLES></REQUESTDESC><REQUESTDATA>${records}</REQUESTDATA></IMPORTDATA></BODY></ENVELOPE>`;
  }

  function download(content: BlobPart, extension: string, type: string) {
    const url = URL.createObjectURL(new Blob([content], { type }));
    const link = document.createElement("a");
    link.href = url;
    link.download = `${sourceName}-transactions.${extension}`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    setStatus(
      `${sourceName}-transactions.${extension} is ready. Verify the file with your target application before importing.`,
      "success"
    );
  }

  async function exportTransactions(format: string) {
    if (!transactions.length) return;
    if (format === "csv") {
      const XLSX = await import("xlsx");
      const safeRows = buildSafeRows(transactions);
      const sheet = XLSX.utils.json_to_sheet(safeRows);
      download(
        `\uFEFF${XLSX.utils.sheet_to_csv(sheet)}`,
        "csv",
        "text/csv;charset=utf-8"
      );
    } else if (format === "excel") {
      const XLSX = await import("xlsx");
      const safeRows = buildSafeRows(transactions);
      const sheet = XLSX.utils.json_to_sheet(safeRows);
      const book = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(book, sheet, "Transactions");
      XLSX.writeFile(book, `${sourceName}-transactions.xlsx`);
      setStatus(
        `${sourceName}-transactions.xlsx is ready. Verify the extracted rows before using them.`,
        "success"
      );
    } else if (format === "qif") {
      download(makeQif(), "qif", "text/plain;charset=utf-8");
    } else if (format === "ofx") {
      download(makeOfx(false), "ofx", "application/xml");
    } else if (format === "qbo") {
      download(makeOfx(true), "qbo", "application/xml");
    } else if (format === "tally") {
      const xml = makeTallyXml();
      if (xml) download(xml, "xml", "application/xml;charset=utf-8");
    }
  }

  async function extractPdf(file: File, useOcr = false) {
    if (!file || (file.type !== "application/pdf" && !/\.pdf$/i.test(file.name))) {
      setStatus("Select a valid PDF bank statement.", "error");
      return;
    }
    if (file.size > 30 * 1024 * 1024) {
      setStatus("This file exceeds the 30 MB limit. Choose a smaller PDF.", "error");
      return;
    }
    const run = ++processingRun;

    sourceName = file.name.replace(/\.pdf$/i, "").replace(/[^\w-]+/g, "-");
    transactions = [];
    extractButton.disabled = true;
    ocrButton.disabled = true;
    resultsPanel.hidden = true;
    statusBox.classList.remove("visible");

    try {
      const pdfjsLib = await import("pdfjs-dist");
      pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorker;
      currentPdf = await pdfjsLib.getDocument({
        data: new Uint8Array(await file.arrayBuffer())
      }).promise;
      const pageLines: string[][] = [];
      for (let pageNumber = 1; pageNumber <= currentPdf.numPages; pageNumber++) {
        if (run !== processingRun) return;
        setStatus(`Reading PDF page ${pageNumber} of ${currentPdf.numPages}…`);
        const page = await currentPdf.getPage(pageNumber);
        const content = await page.getTextContent();
        pageLines.push(groupItemsByLine(content.items as PdfTextItem[]));
      }

      transactions = parseTransactionLines(pageLines.flat());
      if (useOcr || mode === "ocr") {
        const pagesWithoutTransactions = pageLines
          .map((lines, index) =>
            parseTransactionLines(lines).length ? null : index + 1
          )
          .filter((pageNumber): pageNumber is number => pageNumber !== null);
        if (pagesWithoutTransactions.length) {
          const ocrLines = await recognizePdfPages(
            currentPdf,
            pagesWithoutTransactions,
            setStatus
          );
          if (run !== processingRun) return;
          for (const [pageNumber, lines] of ocrLines) {
            pageLines[pageNumber - 1] = lines;
          }
          transactions = parseTransactionLines(pageLines.flat());
        }
      }

      if (!transactions.length) {
        const ocrAttempted = useOcr || mode === "ocr";
        setStatus(
          `No transaction rows were found across ${currentPdf.numPages} pages. ${
            ocrAttempted
              ? "The scan may be too low-quality or use an unsupported layout."
              : "Try OCR for scanned pages."
          }`,
          "error"
        );
        ocrButton.disabled = false;
        return;
      }

      showResults();
      setStatus(
        `Processed all ${currentPdf.numPages} pages and found ${transactions.length} rows. Review the results against the original before using or importing them.`,
        "success"
      );
    } catch (error) {
      console.error(error);
      setStatus(
        "Could not read this PDF. It may be password-protected, damaged, or unsupported.",
        "error"
      );
      ocrButton.disabled = false;
    } finally {
      if (run === processingRun) {
        extractButton.disabled = false;
        ocrButton.disabled = !currentPdf;
      }
    }
  }

  function showResults() {
    resultsPanel.hidden = false;
    renderTransactions(transactions);
    if (mode === "analyzer") summarizeTransactions(transactions);
    if (mode === "reconciliation") reconcileTransactions();
  }

  async function readLedger(file: File) {
    try {
      const XLSX = await import("xlsx");
      const workbook = XLSX.read(await file.arrayBuffer(), {
        type: "array",
        cellDates: true
      });
      const firstSheet = workbook.Sheets[workbook.SheetNames[0]];
      if (!firstSheet) throw new Error("The selected ledger has no worksheet.");
      const rows = XLSX.utils.sheet_to_json<Record<string, unknown>>(firstSheet, {
        defval: "",
        raw: false
      });
      ledgerEntries = rows
        .map(parseLedgerRow)
        .filter((entry): entry is LedgerEntry => entry !== null);
      if (!ledgerEntries.length) {
        setStatus(
          "No ledger transactions were found. Include date, description, and amount columns.",
          "error"
        );
        return;
      }
      setStatus(`Loaded ${ledgerEntries.length} ledger transactions.`, "success");
      if (transactions.length) reconcileTransactions();
    } catch (error) {
      console.error(error);
      setStatus("Could not read the ledger file. Use a valid CSV or Excel workbook.", "error");
    }
  }

  function parseLedgerRow(row: Record<string, unknown>): LedgerEntry | null {
    const fields = Object.entries(row).map(([key, value]) => [
      key.toLowerCase().replace(/[^a-z0-9]/g, ""),
      value
    ] as const);
    const findField = (pattern: RegExp) =>
      fields.find(([key]) => pattern.test(key))?.[1];
    const dateValue = findField(/^(date|transactiondate|posteddate|postingdate)$/);
    const descriptionValue = findField(/description|memo|merchant|payee|details/);
    if (dateValue === undefined || descriptionValue === undefined) return null;
    const date = String(dateValue).trim();
    const description = String(descriptionValue).trim();
    if (
      !date ||
      !description ||
      /^(opening|closing) balance$/i.test(description)
    ) {
      return null;
    }

    const withdrawal = findField(/withdrawal|debit|moneyout/);
    const deposit = findField(/deposit|credit|moneyin/);
    let amount: number;
    if (withdrawal !== undefined || deposit !== undefined) {
      amount = numericValue(deposit) - numericValue(withdrawal);
    } else {
      const amountValue = findField(/^(amount|transactionamount|value)$/);
      if (amountValue === undefined) return null;
      amount = numericValue(amountValue);
      const type = String(findField(/^(type|transactiontype|drcr)$/) ?? "").toLowerCase();
      if (/\b(debit|withdrawal|payment)\b/.test(type)) amount = -Math.abs(amount);
      if (/\b(credit|deposit)\b/.test(type)) amount = Math.abs(amount);
    }
    if (!Number.isFinite(amount)) return null;
    return { date, description, amount };
  }

  function numericValue(value: unknown) {
    if (typeof value === "number") return value;
    if (value === undefined || value === null || value === "") return 0;
    return parseAmount(String(value));
  }

  function dateInDays(value: string) {
    const date = transactionDate(value);
    return date
      ? Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / 86_400_000
      : null;
  }

  function reconcileTransactions() {
    if (!ledgerEntries.length) {
      reconciliationSummary.textContent =
        "Choose a CSV or Excel ledger with date, description, and amount (or separate withdrawals and deposits) columns to start matching.";
      reconciliationPanel.hidden = false;
      return;
    }

    const statementRows = transactions.filter(
      (row) => row.Description !== "Closing Balance"
    );
    const usedLedger = new Set<number>();
    const unmatchedStatement: Transaction[] = [];
    let matched = 0;

    for (const row of statementRows) {
      const amount = toAmount(row);
      const date = dateInDays(row.Date);
      let bestIndex = -1;
      let bestDistance = Infinity;

      ledgerEntries.forEach((entry, index) => {
        if (usedLedger.has(index) || Math.abs(entry.amount - amount) > 0.01) return;
        const ledgerDate = dateInDays(entry.date);
        if (date === null || ledgerDate === null) return;
        const distance = Math.abs(date - ledgerDate);
        if (distance <= 3 && distance < bestDistance) {
          bestIndex = index;
          bestDistance = distance;
        }
      });

      if (bestIndex < 0) {
        unmatchedStatement.push(row);
      } else {
        usedLedger.add(bestIndex);
        matched++;
      }
    }

    const unmatchedLedger = ledgerEntries.filter((_, index) => !usedLedger.has(index));
    reconciliationSummary.textContent =
      `${matched} matched · ${unmatchedStatement.length} statement rows unmatched · ` +
      `${unmatchedLedger.length} ledger rows unmatched. Matches require the same amount and dates within 3 days.`;

    reconciliationBody.replaceChildren();
    const entries = [
      ...unmatchedStatement.map((row) => ({
        result: "Statement only",
        date: row.Date,
        description: row.Description,
        amount: toAmount(row)
      })),
      ...unmatchedLedger.map((row) => ({
        result: "Ledger only",
        date: row.date,
        description: row.description,
        amount: row.amount
      }))
    ];
    for (const entry of entries) {
      const tr = document.createElement("tr");
      for (const value of [
        entry.result,
        entry.date,
        entry.description,
        entry.amount.toFixed(2)
      ]) {
        const td = document.createElement("td");
        td.textContent = value;
        tr.appendChild(td);
      }
      reconciliationBody.appendChild(tr);
    }
    reconciliationPanel.hidden = false;
  }

  pdfInput.addEventListener("change", () => {
    selectedPdf = pdfInput.files?.[0] ?? null;
    extractButton.disabled = !selectedPdf;
    ocrButton.disabled = !selectedPdf;
    if (statementFileName) {
      statementFileName.textContent = selectedPdf?.name ?? "No PDF selected";
    }
  });

  statementDropZone?.addEventListener("dragover", (event: DragEvent) => {
    event.preventDefault();
    statementDropZone.classList.add("dragover");
  });

  statementDropZone?.addEventListener("dragleave", () => {
    statementDropZone.classList.remove("dragover");
  });

  statementDropZone?.addEventListener("keydown", (event: KeyboardEvent) => {
    if (event.target === statementDropZone && (event.key === "Enter" || event.key === " ")) {
      event.preventDefault();
      pdfInput.click();
    }
  });

  statementDropZone?.addEventListener("drop", (event: DragEvent) => {
    event.preventDefault();
    statementDropZone.classList.remove("dragover");

    const file = event.dataTransfer?.files[0];
    if (!file) return;
    selectedPdf = file;
    if (statementFileName) statementFileName.textContent = file.name;
    extractButton.disabled = false;
    ocrButton.disabled = false;
    void extractPdf(file);
  });

  extractButton.addEventListener("click", () => {
    if (selectedPdf) void extractPdf(selectedPdf);
  });

  ocrButton.addEventListener("click", () => {
    if (selectedPdf) void extractPdf(selectedPdf, true);
  });

  ledgerInput?.addEventListener("change", () => {
    const file = ledgerInput.files?.[0];
    if (ledgerFileName) {
      ledgerFileName.textContent = file?.name ?? "No ledger selected";
    }
    if (file) void readLedger(file);
  });

  statementPicker?.addEventListener("click", () => pdfInput.click());
  ledgerPicker?.addEventListener("click", () => ledgerInput?.click());

  function resetStatementTool() {
    processingRun++;
    currentPdf = null;
    selectedPdf = null;
    transactions = [];
    ledgerEntries = [];
    sourceName = "bank-statement";
    statementStart = null;
    statementEnd = null;
    pdfInput.value = "";
    if (ledgerInput) ledgerInput.value = "";
    if (statementFileName) statementFileName.textContent = "No PDF selected";
    if (ledgerFileName) ledgerFileName.textContent = "No ledger selected";
    statusBox.textContent = "";
    statusBox.className = "converter-status";
    resultsPanel.hidden = true;
    previewBody.replaceChildren();
    categoryBody.replaceChildren();
    reconciliationBody.replaceChildren();
    analysisPanel.hidden = true;
    reconciliationPanel.hidden = true;
    analysisSummary.textContent = "";
    reconciliationSummary.textContent = "";
    transactionCount.textContent = "0 rows";
    extractButton.disabled = true;
    ocrButton.disabled = true;
    for (const button of exportButtons) button.disabled = true;
    if (bankIdInput) bankIdInput.value = "";
    if (accountIdInput) accountIdInput.value = "";
    if (tallyCompanyInput) tallyCompanyInput.value = "";
    if (tallyBankLedgerInput) tallyBankLedgerInput.value = "";
    if (tallyOffsetLedgerInput) tallyOffsetLedgerInput.value = "";
  }

  resetButton?.addEventListener("click", resetStatementTool);

  for (const button of exportButtons) button.disabled = true;

  const observer = new MutationObserver(() => {
    const disabled = transactions.length === 0;
    for (const button of exportButtons) button.disabled = disabled;
  });
  observer.observe(resultsPanel, { attributes: true, attributeFilter: ["hidden"] });
}
