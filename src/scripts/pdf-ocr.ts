import type { PDFDocumentProxy } from "pdfjs-dist";

export async function recognizePdfPages(
  pdf: PDFDocumentProxy,
  pageNumbers: number[],
  setStatus: (message: string) => void
) {
  setStatus(
    "Loading the OCR engine and English language data. The first run may take a little while."
  );

  const { createWorker, PSM } = await import("tesseract.js");
  const worker = await createWorker("eng", 1, {
    logger: (progress) => {
      if (progress.status) {
        const percent = Math.round((progress.progress ?? 0) * 100);
        setStatus(`OCR: ${progress.status}${percent ? ` ${percent}%` : ""}`);
      }
    }
  });

  try {
    await worker.setParameters({
      tessedit_pageseg_mode: PSM.SPARSE_TEXT,
      preserve_interword_spaces: "1"
    });

    const recognizedPages = new Map<number, string[]>();

    for (const pageNumber of pageNumbers) {
      setStatus(`Reading scanned page ${pageNumber} of ${pdf.numPages}…`);
      const page = await pdf.getPage(pageNumber);
      const viewport = page.getViewport({ scale: 2 });
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.ceil(viewport.width));
      canvas.height = Math.max(1, Math.ceil(viewport.height));

      const context = canvas.getContext("2d");
      if (!context) {
        throw new Error("Could not create a canvas for OCR.");
      }

      await page.render({ canvas, canvasContext: context, viewport }).promise;

      const recognition = await worker.recognize(canvas, {}, { blocks: true });
      const recognizedLines =
        recognition.data.blocks?.flatMap((block) =>
          block.paragraphs.flatMap((paragraph) =>
            paragraph.lines.map((line) => line.text)
          )
        ) ?? recognition.data.text.split(/\r?\n/);

      recognizedPages.set(pageNumber, recognizedLines);

      canvas.width = 0;
      canvas.height = 0;
    }

    return recognizedPages;
  } finally {
    await worker.terminate();
  }
}