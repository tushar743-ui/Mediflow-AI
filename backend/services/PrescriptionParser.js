// // services/PrescriptionParser.js
// import fs from "fs/promises";
// import sharp from "sharp";
// import Tesseract from "tesseract.js";
// import fetch from "node-fetch"; //  Fix: ensures fetch works even on Node < 18

// /**
//  * Production-Ready Prescription Parser (Groq Based)
//  * - Supports PDF text extraction (pdfjs)
//  * - Falls back to OCR for scanned PDFs
//  * - OCR for images
//  * - Extracts structured JSON via Groq
//  */
// export class PrescriptionParser {
//   async parsePrescription(filePath, fileType) {
//     try {
//       console.log(`📄 Parsing prescription: ${filePath} (${fileType})`);

//       let extractedText = "";

//       if (fileType === "application/pdf") {
//         extractedText = await this.parsePdfToText(filePath);

//         // If PDF text is empty/too small, treat as scanned and OCR it
//         if (!extractedText || extractedText.trim().length < 20) {
//           console.log("📷 PDF looks scanned. Running OCR...");
//           extractedText = await this.ocrPdf(filePath);
//         }
//       } else if (fileType && fileType.startsWith("image/")) {
//         //  HEIC/HEIF often fails depending on sharp build; error handled cleanly
//         extractedText = await this.ocrImage(filePath);
//       } else {
//         return { success: false, error: "Unsupported file type" };
//       }

//       console.log("📝 Extracted text preview:", extractedText.substring(0, 200));

//       const structured = await this.extractWithGroq(extractedText);

//       return {
//         success: Array.isArray(structured.medicines) && structured.medicines.length > 0,
//         rawText: extractedText,
//         medicines: structured.medicines || [],
//         patientInfo: structured.patientInfo || {},
//       };
//     } catch (err) {
//       console.error("❌ Error parsing prescription:", err);
//       return { success: false, error: err?.message || "Failed to parse prescription" };
//     }
//   }

//   // ---------------- PDF TEXT EXTRACTION ----------------

//   async parsePdfToText(filePath) {
//     const pdfjsLib = await import("pdfjs-dist/legacy/build/pdf.mjs");
//     const dataBuffer = await fs.readFile(filePath);
//     const uint8Array = new Uint8Array(dataBuffer);

//     const loadingTask = pdfjsLib.getDocument({ data: uint8Array });
//     const pdf = await loadingTask.promise;

//     let fullText = "";

//     for (let i = 1; i <= pdf.numPages; i++) {
//       const page = await pdf.getPage(i);
//       const content = await page.getTextContent();
//       const pageText = content.items.map((it) => it.str || "").join(" ");
//       fullText += pageText + "\n";
//     }

//     return fullText.trim();
//   }

//   // ---------------- OCR PDF (Render pages -> OCR) ----------------

//   async ocrPdf(filePath) {
//     //  If native deps for canvas aren't available, throw a clear error
//     const pdfjsLib = await import("pdfjs-dist/legacy/build/pdf.mjs");
//     const { createCanvas } = await import("@napi-rs/canvas");

//     const dataBuffer = await fs.readFile(filePath);
//     const uint8Array = new Uint8Array(dataBuffer);

//     const loadingTask = pdfjsLib.getDocument({ data: uint8Array });
//     const pdf = await loadingTask.promise;

//     let combined = "";

//     //  OCR only first 2 pages for speed (you can increase later)
//     for (let i = 1; i <= Math.min(pdf.numPages, 2); i++) {
//       const page = await pdf.getPage(i);
//       const viewport = page.getViewport({ scale: 3.0 });

//       const canvas = createCanvas(viewport.width, viewport.height);
//       const ctx = canvas.getContext("2d");

//       await page.render({ canvasContext: ctx, viewport }).promise;

//       const imgBuffer = canvas.toBuffer("image/png");

//       const tempPath = `${filePath}_page_${i}.png`;
//       await fs.writeFile(tempPath, imgBuffer);

//       const text = await this.ocrImage(tempPath);
//       combined += text + "\n";

//       await fs.unlink(tempPath).catch(() => {});
//     }

//     return combined.trim();
//   }

//   // ---------------- OCR IMAGE ----------------

//   async ocrImage(filePath) {
//     const processed = `${filePath}_processed.png`;

//     try {
//       //  Fix: normalize() is the standard method name (normalise may fail on some versions)
//       await sharp(filePath)
//         .greyscale()
//         .normalize()
//         .sharpen()                         // helps thin text
//         .threshold(180)                    // binarize; tune 160–200
//         .resize({ width: 2000, withoutEnlargement: true }) // optional
//         .png()
//         .toFile(processed);
//     } catch (e) {
//       // Common cause: HEIC/HEIF unsupported by sharp build
//       throw new Error(`Image preprocessing failed (sharp): ${e?.message || e}`);
//     }

//     try {
//       const result = await Tesseract.recognize(processed, "eng+deu");
//       const text = result?.data?.text || "";
//       return text.trim();
//     } finally {
//       await fs.unlink(processed).catch(() => {});
//     }
//   }

//   // ---------------- GROQ LLM EXTRACTION ----------------

//   async extractWithGroq(text) {
//     const apiKey = process.env.GROQ_API_KEY;
//     const model = process.env.LLM_MODEL || "qwen/qwen3.8-27b";

//     if (!apiKey) {
//       throw new Error("GROQ_API_KEY missing in .env");
//     }

//     // Guard: extremely small OCR text will just produce empty output
//     if (!text || text.trim().length < 10) {
//       return { medicines: [], patientInfo: {} };
//     }

//     const response = await fetch("https://api.groq.com/openai/v1/chat/completions", {
//       method: "POST",
//       headers: {
//         Authorization: `Bearer ${apiKey}`,
//         "Content-Type": "application/json",
//       },
//       body: JSON.stringify({
//         model,
//         temperature: 0,
//         response_format: { type: "json_object" },
//         messages: [
//           {
//             role: "system",
//             content: `
// You extract structured prescription data.
// Return ONLY valid JSON:

// {
//   "patientInfo": {
//     "patientName": string|null,
//     "date": string|null,
//     "doctorName": string|null
//   },
//   "medicines": [
//     {
//       "name": string,
//       "dosage": string|null,
//       "quantity": number|null
//     }
//   ]
// }

// Rules:
// - Do NOT include instruction phrases like "Once daily".
// - Do NOT guess quantity as 30.
// - Only use numbers explicitly present.
// `,
//           },
//           { role: "user", content: text },
//         ],
//       }),
//     });

//     if (!response.ok) {
//       const errTxt = await response.text().catch(() => "");
//       console.error("Groq Error:", response.status, errTxt);
//       return { medicines: [], patientInfo: {} };
//     }

//     const data = await response.json();

//     const content = data?.choices?.[0]?.message?.content;
//     if (!content) return { medicines: [], patientInfo: {} };

//     try {
//       const parsed = JSON.parse(content);
//       return {
//         medicines: Array.isArray(parsed.medicines) ? parsed.medicines : [],
//         patientInfo: parsed.patientInfo || {},
//       };
//     } catch (e) {
//       console.error("Groq JSON parse failed:", e, "Raw:", content?.slice?.(0, 300));
//       return { medicines: [], patientInfo: {} };
//     }
//   }
// }







// services/PrescriptionParser.js
import fs from "fs/promises";
import fsSync from "fs";
import path from "path";
import { fileURLToPath } from "url";
import sharp from "sharp";
import Tesseract from "tesseract.js";
import fetch from "node-fetch";
import { createChatModel } from "../config/chat-model.js";

// Tesseract caches <lang>.traineddata on disk. Vercel's FS is read-only except
// /tmp, so point it at the traineddata bundled in backend/ when that exists
// (no write needed), otherwise fall back to a writable dir.
const BACKEND_DIR = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const TESS_CACHE_PATH = fsSync.existsSync(path.join(BACKEND_DIR, "eng.traineddata"))
  ? BACKEND_DIR
  : (process.env.VERCEL ? "/tmp" : BACKEND_DIR);

/**
 * Production-Ready Prescription Parser
 * 
 * Strategy (in order):
 * 1. Images → Try Groq Vision (LLaMA vision model) first — handles handwriting
 * 2. Images → Fall back to Tesseract OCR + Groq text extraction if vision fails
 * 3. PDFs  → Extract text with pdfjs, fall back to OCR if scanned
 */
async function requestGroq(options) {
  for (let attempt = 0; ; attempt++) {
    const response = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      ...options, signal: AbortSignal.timeout(30000),
    });
    if (![429, 502, 503, 504].includes(response.status) || attempt >= 2) return response;
    const retryAfter = Number(response.headers.get('retry-after'));
    const delay = retryAfter > 0 ? retryAfter * 1000 : 2000 * (attempt + 1);
    if (delay > 30000) return response;
    await response.text();
    await new Promise(resolve => setTimeout(resolve, delay));
  }
}

export class PrescriptionParser {
  async parsePrescription(filePath, fileType) {
    try {
      console.log(`📄 Parsing prescription: ${filePath} (${fileType})`);

      // ── IMAGE ────────────────────────────────────────────────────────────────
      if (['image/heic', 'image/heif'].includes(fileType)) {
        const { default: decode } = await import('heic-decode');
        const { data, width, height } = await decode({ buffer: await fs.readFile(filePath) });
        const png = filePath + '_decoded.png';
        try {
          await sharp(Buffer.from(data.buffer, data.byteOffset, data.byteLength), {
            raw: { width, height, channels: 4 },
          }).png().toFile(png);
          return await this.parsePrescription(png, 'image/png');
        } finally {
          await fs.unlink(png).catch(() => {});
        }
      }
      if (fileType && fileType.startsWith("image/")) {
        // Strategy 1: Send image directly to Groq vision — best for handwriting
        const visionResult = await this.extractWithGroqVision(filePath);
        if (visionResult?.medicines?.length > 0) {
          console.log(" Vision model extracted medicines successfully");
          return {
            success: true,
            rawText: "[extracted via vision model]",
            medicines: visionResult.medicines,
            patientInfo: visionResult.patientInfo || {},
          };
        }

        // Strategy 2: OCR fallback → Groq text extraction
        console.log("⚠️ Vision model found no medicines, falling back to OCR...");
        const ocrText = await this.ocrImage(filePath);
        const structured = await this.extractWithGroq(ocrText);
        return {
          success: Array.isArray(structured.medicines) && structured.medicines.length > 0,
          rawText: ocrText,
          medicines: structured.medicines || [],
          patientInfo: structured.patientInfo || {},
        };
      }

      // ── PDF ──────────────────────────────────────────────────────────────────
      if (fileType === "application/pdf") {
        return await this.parsePdf(filePath);
      }

      return { success: false, error: "Unsupported file type" };

    } catch (err) {
      console.error("❌ Error parsing prescription:", err);
      return { success: false, error: err?.message || "Failed to parse prescription" };
    }
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // GROQ VISION — Best for handwritten doctor prescriptions
  // Uses LLaMA vision to read the image directly without OCR
  // ═══════════════════════════════════════════════════════════════════════════

  async extractWithGroqVision(filePath) {
    const apiKey = process.env.GROQ_API_KEY;
    if (!apiKey) throw new Error("GROQ_API_KEY missing in .env");

    try {
      // Preprocess image for better vision model results
      const imageBuffer = await sharp(filePath)
        .rotate()
        .resize({ width: 1600, withoutEnlargement: true })
        .flatten({ background: 'white' })
        .jpeg({ quality: 90 })
        .toBuffer();
      const base64Image = imageBuffer.toString("base64");

      // Detect mime type for base64 header
      const mimeType = "image/jpeg";

      console.log("🔭 Sending image to Groq vision model...");

      const response = await requestGroq({
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: process.env.GROQ_VISION_MODEL || "qwen/qwen3.8-27b", // Groq's vision-capable model (text + image)
          temperature: 0,
          max_tokens: 1024,
          response_format: { type: "json_object" },
          messages: [
            {
              role: "user",
              content: [
                {
                  type: "image_url",
                  image_url: {
                    url: `data:${mimeType};base64,${base64Image}`,
                  },
                },
                {
                  type: "text",
                  text: `Transcribe the printed or handwritten prescription shown in the image.
Copy legible medicine names as written. Omit an entry if its name cannot be read.
Leave unclear strengths and quantities null.

Return ONLY valid JSON in this exact format:
{
  "patientInfo": {
    "patientName": string or null,
    "date": string or null,
    "doctorName": string or null
  },
  "medicines": [
    {
      "name": "medicine name with dosage if visible",
      "dosage": string or null,
      "quantity": number or null
    }
  ]
}

Rules:
- Include only medicine names you can read in the image
- Do NOT include instructions like "once daily" in the name field
- If quantity number is circled on the prescription, use that as quantity
- Return empty medicines array [] if truly nothing is readable`,
                },
              ],
            },
          ],
        }),
      });

      if (!response.ok) {
        const errTxt = await response.text().catch(() => "");
        console.error("Groq Vision Error:", response.status, errTxt);
        return null;
      }

      const data = await response.json();
      const content = data?.choices?.[0]?.message?.content;
      if (!content) return null;

      const parsed = JSON.parse(content);
      return {
        medicines: Array.isArray(parsed.medicines) ? parsed.medicines : [],
        patientInfo: parsed.patientInfo || {},
      };

    } catch (e) {
      console.error("❌ Groq Vision failed:", e?.message || e);
      return null;
    }
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // PDF TEXT EXTRACTION
  // ═══════════════════════════════════════════════════════════════════════════

  async parsePdf(filePath) {
    const pdfjsLib = await import("pdfjs-dist/legacy/build/pdf.mjs");
    const dataBuffer = await fs.readFile(filePath);
    const uint8Array = new Uint8Array(dataBuffer);

    const loadingTask = pdfjsLib.getDocument({ data: uint8Array });
    const pdf = await loadingTask.promise;

    const pages = [];
    const medicines = [];
    const patientInfo = {};
    try {
      for (let i = 1; i <= pdf.numPages; i++) {
        const page = await pdf.getPage(i);
        const content = await page.getTextContent();
        const text = content.items.map(item => item.str || '').join(' ').trim();
        const result = text.length >= 20
          ? { rawText: text, ...await this.extractWithGroq(text) }
          : await this.ocrPdfPage(page, filePath, i);
        pages.push(result.rawText);
        medicines.push(...(result.medicines || []));
        for (const [key, value] of Object.entries(result.patientInfo || {})) {
          if (value && !patientInfo[key]) patientInfo[key] = value;
        }
        page.cleanup();
      }
      return { success: medicines.length > 0, medicines, patientInfo, rawText: pages.join('\n') };
    } finally {
      await pdf.destroy();
    }
  }

  async ocrPdfPage(page, filePath, index) {
    const { createCanvas } = await import("@napi-rs/canvas");
    const viewport = page.getViewport({ scale: 2 });
    const canvas = createCanvas(viewport.width, viewport.height);
    await page.render({ canvasContext: canvas.getContext("2d"), viewport }).promise;
    const tempPath = `${filePath}_page_${index}.png`;
    try {
      await fs.writeFile(tempPath, canvas.toBuffer("image/png"));
      const vision = await this.extractWithGroqVision(tempPath);
      if (vision?.medicines?.length) return { ...vision, rawText: JSON.stringify(vision.medicines) };
      const rawText = await this.ocrImage(tempPath);
      return { rawText, ...await this.extractWithGroq(rawText) };
    } finally {
      await fs.unlink(tempPath).catch(() => {});
    }
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // OCR IMAGE — Tesseract fallback with enhanced preprocessing
  // ═══════════════════════════════════════════════════════════════════════════

  async ocrImage(filePath) {
    const processed = `${filePath}_processed.png`;

    try {
      await sharp(filePath)
        .rotate()                                         // fix EXIF rotation
        .flatten({ background: 'white' })
        .greyscale()
        .normalize()                                      // auto contrast
        .resize({ width: 2000 })                          // upscale FIRST so small scans have pixels to read
        .sharpen({ sigma: 1.0 })                          // light edge sharpening
        .linear(1.2, -15)                                 // gentle contrast boost
        .png()
        .toFile(processed);
    } catch (e) {
      throw new Error(`Image preprocessing failed (sharp): ${e?.message || e}`);
    }

    try {
      const result = await Tesseract.recognize(processed, "eng", {
        cachePath: TESS_CACHE_PATH,        // avoid EROFS on read-only hosts
        tessedit_pageseg_mode: "6",        // assume uniform block of text
        preserve_interword_spaces: "1",
      });
      return (result?.data?.text || "").trim();
    } finally {
      await fs.unlink(processed).catch(() => {});
    }
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // GROQ TEXT EXTRACTION — for when we have raw OCR text
  // ═══════════════════════════════════════════════════════════════════════════

  async extractWithGroq(text) {
    if (!text?.trim()) return { medicines: [], patientInfo: {} };

    const response = await createChatModel(0).invoke([
      {
        role: "system",
        content: `Extract prescription data from the supplied OCR text. Return a JSON object
with "patientInfo" (patientName, date, doctorName) and "medicines" (an array of
objects with name, dosage, quantity). Copy only legible medicine names and
strengths present in the text. Keep the name and strength in separate fields.
Use null for missing or uncertain fields. Only include quantity when an explicit
dispense count is written. Omit unreadable names and return an empty medicines
array if no medicine can be identified.`,
      },
      { role: "user", content: text },
    ], { response_format: { type: "json_object" } });
    const parsed = JSON.parse(response.content);
    return {
      medicines: Array.isArray(parsed.medicines) ? parsed.medicines.filter(m => typeof m?.name === 'string' && m.name.trim()) : [],
      patientInfo: parsed.patientInfo || {},
    };
  }
}
