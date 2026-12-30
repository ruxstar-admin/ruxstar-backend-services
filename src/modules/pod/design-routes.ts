import type { FastifyPluginAsyncTypebox } from "@fastify/type-provider-typebox";
import { ObjectId } from "mongodb";
import { Errors } from "../../contracts/common.js";
import { requireAuth } from "../../platform/auth.js";
import { requireDatabase } from "../../platform/context.js";
import type { BookDesign, PrintFileDoc } from "../../platform/db.js";
import { ok } from "../../platform/envelope.js";
import { AppError } from "../../platform/errors.js";
import { makeBook } from "./book.js";
import { DesignBody, DesignLinkOne, DesignOne, DesignParams, DesignQuery, PRINT_FILE_MAX_BYTES, PrintFileHeaders, PrintFileOne } from "./contracts.js";
import { cleanName, designToken, designTokenValid, fileKey, filesFor, inspectFile, invalid, pagesIn, previewLink, rangeText, signingKey, sniff, withRanges } from "./orders.js";

const security: Record<string, string[]>[] = [{ bearer: [] }, { cookie: [] }];

/**
 * Choosing colour for each page of a document and designing a book (SCRUM-232). The link's signed token stands in for
 * sign-in, so the website and the browser the app opens use the same page.
 */
const design: FastifyPluginAsyncTypebox = async (app) => {
  app.addContentTypeParser(["application/pdf", "image/jpeg", "image/png", "application/octet-stream"], { parseAs: "buffer", bodyLimit: PRINT_FILE_MAX_BYTES }, (_request, body, done) => done(null, body));
  const db = () => requireDatabase(app.db);
  const key = signingKey(app);

  async function fileOf(fileId: string, query: { exp: number; t: string }) {
    if (!designTokenValid(key, fileId, query.exp, query.t)) throw new AppError("UNAUTHENTICATED", "This link has expired. Open the design again from your order.");
    const file = await db().printFiles.findOne({ _id: new ObjectId(fileId), orderId: null });
    if (!file) throw new AppError("NOT_FOUND", "This file is gone. Upload it again.");
    return file;
  }

  const fileView = (f: PrintFileDoc & { pageRange?: string }) => ({
    id: f._id.toHexString(),
    name: f.name,
    contentType: f.contentType,
    bytes: f.bytes,
    pages: f.pages,
    ...(f.pageRange && { pageRange: f.pageRange }),
    ...(f.locked && { locked: f.locked }),
    ...(f.colourPages !== undefined && { colourPages: f.colourPages }),
    ...(f.cover && { cover: f.cover }),
  });

  async function view(request: { protocol: string; host: string }, file: PrintFileDoc) {
    const d = file.design;
    const made = d?.made.length ? await db().printFiles.find({ _id: { $in: d.made }, userId: file.userId, orderId: null }).toArray() : [];
    const files = d?.book ? d.made.flatMap((id) => made.filter((m) => m._id.equals(id))) : d ? withRanges("documents", [file]) : [];
    // A made file that is gone means the design has to be confirmed again.
    const whole = !!d && (!d.book || files.length === d.made.length);
    const id = file._id.toHexString();
    const { design: _, ...plain } = file;
    return {
      file: fileView(plain),
      url: previewLink(app, key, request, id, "").url,
      design: whole ? { mode: d.mode, pageRange: d.pageRange, colourPages: d.colourPages, book: d.book, files: files.map(fileView) } : null,
      links: whole ? files.map((f) => ({ id: f._id.toHexString(), url: previewLink(app, key, request, f._id.toHexString(), (f as { pageRange?: string }).pageRange ?? "").url })) : [],
    };
  }

  const drop = async (userId: ObjectId, ids: ObjectId[]) => {
    for (const _id of ids) {
      const old = await db().printFiles.findOneAndDelete({ _id, userId, orderId: null });
      if (old) await app.printFiles.remove(old.key);
    }
  };

  app.post(
    "/files/:fileId/design-link",
    {
      preHandler: requireAuth,
      schema: {
        tags: ["pod"],
        summary: "A link to choose colour pages and design a book",
        description: "For a document you uploaded and haven't ordered yet. Works for 3 hours.",
        params: DesignParams,
        response: { 200: DesignLinkOne, ...Errors },
        security,
      },
    },
    async (request) => {
      const { fileId } = request.params;
      const [file] = await filesFor(db(), request.auth!.userId, [fileId]);
      if (file!.locked) throw invalid("params/fileId", "This PDF is locked with a password. Upload an unlocked copy to choose its pages.");
      const token = designToken(key, fileId);
      return ok(request, { ...token, url: `${app.config.siteUrl}/print-design/${fileId}?exp=${token.exp}&t=${token.t}` });
    },
  );

  app.post(
    "/designs/:fileId/artwork",
    {
      schema: {
        tags: ["pod"],
        summary: "Upload artwork for a book's cover",
        description: "Send the file's bytes as the body: PDF (its first page is used), JPEG or PNG, up to 25 MB. With the design link's token, no sign-in.",
        params: DesignParams,
        querystring: DesignQuery,
        headers: PrintFileHeaders,
        response: { 201: PrintFileOne, ...Errors },
      },
      config: { rateLimit: { max: 20, timeWindow: 60 * 60_000 } },
    },
    async (request, reply) => {
      const { userId } = await fileOf(request.params.fileId, request.query);
      const data = request.body;
      const type = Buffer.isBuffer(data) && data.length ? sniff(data) : null;
      if (!Buffer.isBuffer(data) || !type) throw new AppError("FILE_INVALID");
      const { pages, locked } = await inspectFile(data, type);
      if (locked) throw invalid("body", "This PDF is locked with a password. Upload an unlocked copy.");
      const _id = new ObjectId();
      const doc: PrintFileDoc = { _id, userId, key: fileKey(userId, _id, type), name: cleanName(request.headers["x-file-name"], type), contentType: type, bytes: data.length, pages, orderId: null, createdAt: new Date() };
      await app.printFiles.save(doc.key, data, type);
      await db().printFiles.insertOne(doc);
      reply.code(201);
      return ok(request, fileView(doc));
    },
  );

  app.get(
    "/designs/:fileId",
    {
      schema: { tags: ["pod"], summary: "A document and its page design", description: "With the design link's token, no sign-in.", params: DesignParams, querystring: DesignQuery, response: { 200: DesignOne, ...Errors } },
      config: { rateLimit: { max: 60, timeWindow: 60_000 } },
    },
    async (request) => ok(request, await view(request, await fileOf(request.params.fileId, request.query))),
  );

  app.put(
    "/designs/:fileId",
    {
      schema: {
        tags: ["pod"],
        summary: "Save a document's page design",
        description: "A book is made into print-ready files: the inside pages in order, and the cover. Order `design.files`. Saving again replaces them.",
        params: DesignParams,
        querystring: DesignQuery,
        body: DesignBody,
        response: { 200: DesignOne, ...Errors },
      },
      config: { rateLimit: { max: 30, timeWindow: 60_000 } },
    },
    async (request) => {
      const file = await fileOf(request.params.fileId, request.query);
      const { mode } = request.body;
      if (file.locked) throw invalid("params/fileId", "This PDF is locked with a password. Upload an unlocked copy to choose its pages.");
      const read = (path: string, text: string) => {
        try {
          return pagesIn(text, file.pages);
        } catch (err) {
          throw invalid(path, (err as Error).message);
        }
      };
      const kept = request.body.pageRange?.trim() ? read("body/pageRange", request.body.pageRange) : null;
      const pageRange = kept && kept.length < file.pages ? rangeText(kept) : null;
      const all = kept ?? Array.from({ length: file.pages }, (_, i) => i + 1);
      const picked = mode === "color" ? all : mode === "smart" && request.body.colourPages.trim() ? read("body/colourPages", request.body.colourPages).filter((n) => all.includes(n)) : [];

      const book = (request.body.book ?? null) as BookDesign | null;
      const made: PrintFileDoc[] = [];
      if (book) {
        if (file.contentType !== "application/pdf") throw invalid("body/book", "A book needs a PDF.");
        const art = book.cover.source === "artwork" && book.cover.artworkId ? (await filesFor(db(), file.userId, [book.cover.artworkId]))[0]! : null;
        const built = await makeBook(await app.printFiles.read(file.key), pageRange, new Set(picked), book, art && { data: await app.printFiles.read(art.key), contentType: art.contentType });
        const base = file.name.replace(/\.pdf$/i, "");
        const add = async (data: Buffer, extra: Pick<PrintFileDoc, "name" | "pages"> & Partial<PrintFileDoc>) => {
          const _id = new ObjectId();
          const doc: PrintFileDoc = {
            _id,
            userId: file.userId,
            key: fileKey(file.userId, _id, "application/pdf"),
            contentType: "application/pdf",
            bytes: data.length,
            madeFrom: file._id,
            orderId: null,
            createdAt: new Date(),
            ...extra,
          };
          await app.printFiles.save(doc.key, data, "application/pdf");
          await db().printFiles.insertOne(doc);
          made.push(doc);
        };
        await add(built.inside, { name: `${base} - inside pages.pdf`, pages: built.pages, colourPages: built.colourPages });
        await add(built.cover, {
          name: `${base} - cover.pdf`,
          pages: 1,
          cover: { colour: book.cover.colour, binding: book.binding, doubleSided: book.doubleSided, first: book.first.use, spine: built.spine },
        });
      }
      const next = { mode, pageRange, colourPages: rangeText(picked), book, made: made.map((m) => m._id), at: new Date() };
      const before = await db().printFiles.findOneAndUpdate({ _id: file._id, orderId: null }, { $set: { design: next } });
      if (!before) {
        await drop(file.userId, next.made);
        throw new AppError("NOT_FOUND", "This file is gone. Upload it again.");
      }
      await drop(file.userId, before.design?.made ?? []);
      return ok(request, await view(request, { ...before, design: next }));
    },
  );
};

export default design;
