import { PDFDocument, rgb, StandardFonts, degrees, type PDFFont, type PDFPage } from "pdf-lib";
import type { BookDesign, BookText, PrintFileDoc } from "../../platform/db.js";
import { invalid, pagesIn, rangeText } from "./orders.js";

// A customer's book, made into the two files the shop prints: the inside pages in their final order, and the outer cover with its spine.

const MM = 72 / 25.4;
/** One sheet of 80 GSM paper. */
const SHEET_MM = 0.1;
/** Thinner spines have no room for text that can be read. */
export const SPINE_MIN_MM = 4;
const SPINE_FONT = { min: 6, max: 14 };
const SPINE_MARGIN = 10 * MM;
/** Only a soft cover has a flat spine to print on. */
export const SPINE_BINDING = "Soft cover";

export const spineWidth = (pages: number, doubleSided: boolean) => Math.round(Math.ceil(pages / (doubleSided ? 2 : 1)) * SHEET_MM * 10) / 10;

export interface Artwork {
  data: Buffer;
  contentType: PrintFileDoc["contentType"];
}

/** The inside pages after the cover choices: each is a PDF page, or the cover design. */
export function insidePages(book: BookDesign, kept: number[], colour: Set<number>) {
  const own = kept.filter((n) => book.cover.source !== "page" || book.keepCoverPage || n !== book.cover.page).map((n) => ({ page: n as number | null, colour: colour.has(n) }));
  if (book.first.use === "pdf") return own;
  return [{ page: null, colour: book.first.colour === "color" }, ...(book.first.use === "replace" ? own.slice(1) : own)];
}

function checkText(font: PDFFont, text: string, path: string) {
  try {
    font.encodeText(text);
  } catch {
    throw invalid(path, "Use English letters, numbers and common signs here. For another language, upload the cover as artwork.");
  }
}

function drawText(page: PDFPage, font: PDFFont, t: BookText | undefined, path: string) {
  const text = t?.text.trim().replace(/\s+/g, " ");
  if (!t || !text) return;
  checkText(font, text, path);
  const { width, height } = page.getSize();
  const margin = width * 0.08;
  const lines: string[] = [];
  for (const word of text.split(" ")) {
    const longer = lines.length ? `${lines[lines.length - 1]} ${word}` : word;
    if (lines.length && font.widthOfTextAtSize(longer, t.size) <= width - 2 * margin) lines[lines.length - 1] = longer;
    else lines.push(word);
  }
  const step = t.size * 1.25;
  if (lines.some((l) => font.widthOfTextAtSize(l, t.size) > width - 2 * margin) || t.top * height + lines.length * step > height) {
    throw invalid(path, `"${text.slice(0, 40)}" doesn't fit on the cover. Make it smaller or move it up.`);
  }
  lines.forEach((line, i) => {
    const wide = font.widthOfTextAtSize(line, t.size);
    const x = t.align === "left" ? margin : t.align === "right" ? width - margin - wide : (width - wide) / 2;
    page.drawText(line, { x, y: height - t.top * height - t.size - i * step, size: t.size, font, color: rgb(0.1, 0.1, 0.12) });
  });
}

/** Makes both files. Throws what to fix as a plain message. */
export async function makeBook(data: Buffer, pageRange: string | null, colourPages: Set<number>, book: BookDesign, artwork: Artwork | null) {
  const source = await PDFDocument.load(data, { updateMetadata: false });
  const total = source.getPageCount();
  const kept = pageRange ? pagesIn(pageRange, total) : Array.from({ length: total }, (_, i) => i + 1);
  if (book.binding === "None") throw invalid("body/book/binding", "Choose a binding for the book first.");
  if (book.cover.source === "page" && !(book.cover.page && book.cover.page <= total)) throw invalid("body/book/cover/page", "Choose which page is the cover.");
  if (book.cover.source === "artwork" && !artwork) throw invalid("body/book/cover/artworkId", "Upload the cover artwork.");
  const inside = insidePages(book, kept, colourPages);
  if (!inside.length) throw invalid("body/pageRange", "The book has no inside pages.");

  const size = source.getPage(kept[0]! - 1).getSize();
  /** The front cover, drawn the same on the outer cover and on a first inside sheet. */
  const front = async (pdf: PDFDocument) => {
    const page = pdf.addPage([size.width, size.height]);
    const font = await pdf.embedFont(StandardFonts.HelveticaBold);
    const place = (w: number, h: number) => {
      const scale = Math.min(size.width / w, size.height / h);
      return { x: (size.width - w * scale) / 2, y: (size.height - h * scale) / 2, width: w * scale, height: h * scale };
    };
    try {
      if (book.cover.source === "page") {
        const own = source.getPage(book.cover.page! - 1);
        // A blank page has nothing to embed; the cover is then blank too.
        if (own.node.Contents()) {
          const picture = await pdf.embedPage(own);
          page.drawPage(picture, place(picture.width, picture.height));
        }
      } else if (book.cover.source === "artwork") {
        if (artwork!.contentType === "application/pdf") {
          const [picture] = await pdf.embedPdf(artwork!.data, [0]);
          page.drawPage(picture!, place(picture!.width, picture!.height));
        } else {
          // Its own copy: pdf-lib reads a JPG from the start of the memory a small Buffer shares with others.
          const bytes = new Uint8Array(artwork!.data);
          const picture = artwork!.contentType === "image/png" ? await pdf.embedPng(bytes) : await pdf.embedJpg(bytes);
          page.drawImage(picture, place(picture.width, picture.height));
        }
      } else {
        const edge = size.width * 0.05;
        page.drawRectangle({ x: edge, y: edge, width: size.width - 2 * edge, height: size.height - 2 * edge, borderWidth: 2, borderColor: rgb(0.2, 0.25, 0.45) });
      }
      // Pictures are only read here, so a broken one is caught now and not while saving.
      await pdf.flush();
    } catch {
      throw invalid("body/book/cover", "This cover can't be used. Choose another page or upload other artwork.");
    }
    drawText(page, font, book.cover.college, "body/book/cover/college");
    drawText(page, font, book.cover.title, "body/book/cover/title");
  };

  const cover = await PDFDocument.create();
  await front(cover);
  let spine: { text: string; direction: "down" | "up"; widthMm: number } | null = null;
  if (book.spine) {
    const text = book.spine.text.trim().replace(/\s+/g, " ");
    if (book.binding !== SPINE_BINDING) throw invalid("body/book/spine", `${book.binding} has no spine to print on. Choose ${SPINE_BINDING}, or leave the spine blank.`);
    const widthMm = spineWidth(inside.length, book.doubleSided);
    if (widthMm < SPINE_MIN_MM) {
      throw invalid("body/book/spine", `This book's spine is about ${widthMm} mm. Text needs at least ${SPINE_MIN_MM} mm, so leave the spine blank.`);
    }
    const font = await cover.embedFont(StandardFonts.HelveticaBold);
    checkText(font, text, "body/book/spine/text");
    const wide = widthMm * MM;
    const fontSize = Math.min(SPINE_FONT.max, wide * 0.6);
    const long = font.widthOfTextAtSize(text, fontSize);
    if (fontSize < SPINE_FONT.min || long > size.height - 2 * SPINE_MARGIN) throw invalid("body/book/spine/text", "This text is too long for the spine. Make it shorter.");
    const strip = cover.addPage([wide, size.height]);
    const down = book.spine.direction === "down";
    strip.drawText(text, {
      x: down ? wide / 2 - fontSize * 0.35 : wide / 2 + fontSize * 0.35,
      y: down ? (size.height + long) / 2 : (size.height - long) / 2,
      size: fontSize,
      font,
      rotate: degrees(down ? -90 : 90),
      color: rgb(0.1, 0.1, 0.12),
    });
    spine = { text, direction: book.spine.direction, widthMm };
  }

  const pdf = await PDFDocument.create();
  const wanted = inside.flatMap((p) => (p.page === null ? [] : [p.page - 1]));
  const copies = wanted.length ? await pdf.copyPages(source, wanted) : [];
  let next = 0;
  for (const p of inside) {
    if (p.page === null) await front(pdf);
    else pdf.addPage(copies[next++]!);
  }
  return {
    inside: Buffer.from(await pdf.save()),
    cover: Buffer.from(await cover.save()),
    pages: inside.length,
    colourPages: rangeText(inside.flatMap((p, i) => (p.colour ? [i + 1] : []))),
    spine,
  };
}
