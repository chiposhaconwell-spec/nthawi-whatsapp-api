import crypto from "crypto";
import PDFDocument from "pdfkit";
import QRCode from "qrcode";

const GRAPH_VERSION = process.env.WA_GRAPH_VERSION || "v27.0";
const PHONE_NUMBER_ID = process.env.WA_PHONE_NUMBER_ID;
const ACCESS_TOKEN = process.env.WA_ACCESS_TOKEN;
const API_KEY = process.env.NTHAWI_API_KEY;

function setCorsHeaders(res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, x-api-key");
}

function isValidApiKey(providedKey) {
  if (!API_KEY || typeof providedKey !== "string") return false;
  const providedBuf = Buffer.from(providedKey);
  const expectedBuf = Buffer.from(API_KEY);
  if (providedBuf.length !== expectedBuf.length) return false;
  return crypto.timingSafeEqual(providedBuf, expectedBuf);
}

function normalizePhone(rawPhone, defaultCountryCode = "260") {
  const digits = String(rawPhone).replace(/\D/g, "");
  if (digits.startsWith("0")) return defaultCountryCode + digits.slice(1);
  return digits;
}

function formatMoney(amount, currency = "ZMW") {
  return `${currency} ${Number(amount || 0).toFixed(2)}`;
}

async function fetchLogoBuffer(logoUrl) {
  if (!logoUrl) return null;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4000);
    const res = await fetch(logoUrl, { signal: controller.signal });
    clearTimeout(timer);

    if (!res.ok) return null;
    const contentType = (res.headers.get("content-type") || "").toLowerCase();
    if (!contentType.includes("png") && !contentType.includes("jpeg") && !contentType.includes("jpg")) {
      return null;
    }
    return Buffer.from(await res.arrayBuffer());
  } catch {
    return null;
  }
}

async function buildReceiptPdf({ tenant, sale, tax }) {
  const currency = sale.currency || "ZMW";
  const items = Array.isArray(sale.items) ? sale.items : [];

  const [logoBuffer, qrBuffer] = await Promise.all([
    fetchLogoBuffer(tenant.logoUrl),
    tax?.qrData
      ? QRCode.toBuffer(String(tax.qrData), { width: 120, margin: 1 })
      : Promise.resolve(null),
  ]);

  const PAGE_WIDTH = 226;
  const MARGIN = 14;
  const CONTENT_WIDTH = PAGE_WIDTH - MARGIN * 2;

  const estimatedHeight =
    260 +
    (logoBuffer ? 56 : 0) +
    items.length * 26 +
    (tax?.lines?.length || 2) * 14 +
    (tax?.sdcId || tax?.fiscalReceiptNo || tax?.signature ? 58 : 0) +
    (qrBuffer ? 126 : 0);

  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({
      size: [PAGE_WIDTH, Math.max(420, estimatedHeight)],
      margin: MARGIN,
    });
    const chunks = [];

    doc.on("data", (chunk) => chunks.push(chunk));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);

    const drawDivider = () => {
      doc.moveDown(0.3);
      const y = doc.y;
      doc
        .strokeColor("#cbd5e1")
        .lineWidth(0.75)
        .dash(2, { space: 2 })
        .moveTo(MARGIN, y)
        .lineTo(PAGE_WIDTH - MARGIN, y)
        .stroke()
        .undash();
      doc.y = y + 6;
    };

    const drawRow = (leftText, rightText, { bold = false, fontSize = 8.5, color = "#0f172a" } = {}) => {
      const y = doc.y;
      doc.font(bold ? "Helvetica-Bold" : "Helvetica").fontSize(fontSize).fillColor(color);
      doc.text(leftText, MARGIN, y, { width: CONTENT_WIDTH * 0.62 });
      const leftBottom = doc.y;
      doc.text(rightText, MARGIN, y, { width: CONTENT_WIDTH, align: "right" });
      doc.y = Math.max(leftBottom, doc.y) + 2;
    };

    if (logoBuffer) {
      try {
        doc.image(logoBuffer, MARGIN, doc.y, {
          fit: [CONTENT_WIDTH, 46],
          align: "center",
          valign: "center",
        });
        doc.y += 52;
      } catch {
        // Skip invalid image bytes without breaking receipt generation
      }
    }

    doc.font("Helvetica-Bold").fontSize(12).fillColor("#0f172a").text(tenant.name, { align: "center" });
    doc.font("Helvetica").fontSize(7.8).fillColor("#334155");
    if (tenant.address) doc.text(tenant.address, { align: "center" });
    if (tenant.phone) doc.text(`Tel: ${tenant.phone}`, { align: "center" });
    if (tenant.tpin) {
      doc.font("Helvetica-Bold").text(`TPIN: ${tenant.tpin}`, { align: "center" });
    }

    drawDivider();

    doc.font("Helvetica").fontSize(8).fillColor("#0f172a");
    drawRow("Receipt No:", sale.receiptNo, { fontSize: 8 });
    drawRow("Date:", sale.date || new Date().toLocaleString(), { fontSize: 8 });
    if (sale.cashier) drawRow("Cashier:", sale.cashier, { fontSize: 8 });
    if (sale.paymentMethod) drawRow("Payment:", sale.paymentMethod, { fontSize: 8 });
    if (sale.customerName) drawRow("Customer:", sale.customerName, { fontSize: 8 });
    if (sale.customerTpin) drawRow("Buyer TPIN:", sale.customerTpin, { fontSize: 8 });

    drawDivider();

    drawRow("ITEM", "AMOUNT", { bold: true, fontSize: 7.5, color: "#475569" });
    doc.moveDown(0.15);

    for (const item of items) {
      const taxTag = item.taxCode ? ` [${item.taxCode}]` : "";
      const lineTotal = formatMoney(item.lineTotal ?? item.qty * item.unitPrice, currency);
      drawRow(`${item.name}${taxTag}`, lineTotal, { fontSize: 8.2 });
      doc
        .font("Helvetica")
        .fontSize(7.2)
        .fillColor("#64748b")
        .text(`  ${item.qty} x ${formatMoney(item.unitPrice, currency)}`, MARGIN, doc.y);
      doc.moveDown(0.2);
    }

    drawDivider();

    if (sale.subtotal != null) {
      drawRow("Subtotal", formatMoney(sale.subtotal, currency), { fontSize: 8.2 });
    }
    if (sale.discount > 0) {
      drawRow("Discount", `-${formatMoney(sale.discount, currency)}`, { fontSize: 8.2 });
    }

    if (Array.isArray(tax?.lines) && tax.lines.length > 0) {
      for (const line of tax.lines) {
        drawRow(line.label, formatMoney(line.amount, currency), { fontSize: 8 });
      }
    } else if (tax?.taxAmount != null) {
      drawRow(tax.taxLabel || "VAT (16%)", formatMoney(tax.taxAmount, currency), { fontSize: 8.2 });
    }

    doc.moveDown(0.2);
    drawRow("TOTAL", formatMoney(sale.total, currency), { bold: true, fontSize: 10.5 });

    if (tax?.sdcId || tax?.fiscalReceiptNo || tax?.signature || qrBuffer) {
      drawDivider();
      doc.font("Helvetica-Bold").fontSize(7.8).fillColor("#0f172a").text("TAX INVOICE VERIFICATION", {
        align: "center",
      });
      doc.moveDown(0.25);
      doc.font("Helvetica").fontSize(7.3).fillColor("#334155");
      if (tax.sdcId) doc.text(`SDC ID: ${tax.sdcId}`, { align: "center" });
      if (tax.fiscalReceiptNo) doc.text(`Fiscal No: ${tax.fiscalReceiptNo}`, { align: "center" });
      if (tax.signature) doc.text(`Signature: ${tax.signature}`, { align: "center" });

      if (qrBuffer) {
        doc.moveDown(0.45);
        const qrSize = 96;
        const qrX = (PAGE_WIDTH - qrSize) / 2;
        doc.image(qrBuffer, qrX, doc.y, { width: qrSize, height: qrSize });
        doc.y += qrSize + 5;
        doc
          .font("Helvetica")
          .fontSize(7)
          .fillColor("#475569")
          .text(tax.qrCaption || "Scan to verify tax receipt", { align: "center" });
      }
    }

    doc.moveDown(0.8);
    doc
      .font("Helvetica")
      .fontSize(7.5)
      .fillColor("#475569")
      .text(tenant.receiptFooter || "Thank you for your business!", { align: "center" })
      .moveDown(0.2)
      .fontSize(7)
      .fillColor("#64748b")
      .text("Powered by Nthawi POS", { align: "center" });

    doc.end();
  });
}

async function uploadPdfToMeta(pdfBuffer, filename) {
  const form = new FormData();
  form.append("messaging_product", "whatsapp");
  form.append("type", "application/pdf");
  form.append("file", new Blob([pdfBuffer], { type: "application/pdf" }), filename);

  const res = await fetch(
    `https://graph.facebook.com/${GRAPH_VERSION}/${PHONE_NUMBER_ID}/media`,
    {
      method: "POST",
      headers: { Authorization: `Bearer ${ACCESS_TOKEN}` },
      body: form,
    }
  );

  const data = await res.json();
  if (!res.ok) throw new Error(`Media upload failed: ${JSON.stringify(data)}`);
  return data.id;
}

export default async function handler(req, res) {
  setCorsHeaders(res);

  if (req.method === "OPTIONS") return res.status(204).end();
  if (req.method === "GET") {
    return res.status(200).json({
      ok: true,
      service: "nthawi-whatsapp-api",
      configured: Boolean(PHONE_NUMBER_ID && ACCESS_TOKEN),
      apiKeyProtected: Boolean(API_KEY),
    });
  }
  if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed" });

  if (!API_KEY) {
    return res.status(500).json({ error: "Server API key is not configured" });
  }
  if (!isValidApiKey(req.headers["x-api-key"])) {
    return res.status(401).json({ error: "Unauthorized: invalid or missing x-api-key" });
  }

  try {
    const { customerPhone, tenant, sale, tax } = req.body || {};
    if (!customerPhone || !tenant?.name || !sale?.receiptNo) {
      return res.status(400).json({ error: "Missing customerPhone, tenant.name, or sale.receiptNo" });
    }

    const to = normalizePhone(customerPhone);
    const currency = sale.currency || "ZMW";
    const formattedTotal = formatMoney(sale.total, currency);
    const safeTenant = tenant.name.replace(/[^a-zA-Z0-9_-]+/g, "_");
    const filename = `${safeTenant}_Receipt_${sale.receiptNo}.pdf`;

    const pdfBuffer = await buildReceiptPdf({ tenant, sale, tax });
    const mediaId = await uploadPdfToMeta(pdfBuffer, filename);

    const sendRes = await fetch(
      `https://graph.facebook.com/${GRAPH_VERSION}/${PHONE_NUMBER_ID}/messages`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${ACCESS_TOKEN}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          messaging_product: "whatsapp",
          recipient_type: "individual",
          to,
          type: "template",
          template: {
            name: "pos_pdf_receipt",
            language: { code: "en" },
            components: [
              {
                type: "header",
                parameters: [
                  {
                    type: "document",
                    document: { id: mediaId, filename },
                  },
                ],
              },
              {
                type: "body",
                parameters: [
                  { type: "text", text: tenant.name },
                  { type: "text", text: sale.receiptNo },
                  { type: "text", text: formattedTotal },
                ],
              },
            ],
          },
        }),
      }
    );

    const sendData = await sendRes.json();
    if (!sendRes.ok) return res.status(502).json({ error: sendData });

    return res.status(200).json({ ok: true, messageId: sendData.messages?.[0]?.id });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
}
