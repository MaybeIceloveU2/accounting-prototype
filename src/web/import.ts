import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { importDocuments } from "../import/documents.ts";
import { importJournal } from "../import/journal.ts";
import type { ImportError } from "../import/parse.ts";
import { writeAsEditor } from "./access.ts";

const IMPORTS = { documents: importDocuments, journal: importJournal };
type ImportKind = keyof typeof IMPORTS;

export type ImportAnswer =
  /** The file is missing or empty, or it was not previewed. */
  | { problem: "file" | "preview" }
  | {
    committed: boolean; saved: number; skipped: number; newPartners?: string[]; errors: ImportError[];
    /** Lets this user save this file. Only a preview without errors gives one. */
    ticket?: string;
  };

// Tickets end with the process. Then the file has to be previewed again, which does no harm.
const TICKET_KEY = randomBytes(32);

const sign = (userId: number, kind: ImportKind, bytes: Uint8Array) =>
  createHmac("sha256", TICKET_KEY).update(`${userId} ${kind}\n`).update(bytes).digest();

function isSigned(ticket: string, expected: Buffer): boolean {
  const given = Buffer.from(ticket, "hex");
  return given.length === expected.length && timingSafeEqual(given, expected);
}

const isKind = (value: string): value is ImportKind => Object.hasOwn(IMPORTS, value);

async function readUpload(kind: string, file: FormDataEntryValue | null) {
  if (!isKind(kind) || !(file instanceof File) || file.size === 0) return undefined;
  return { kind, bytes: await file.bytes() };
}

/** Does everything that saving would do, and undoes it. */
export async function previewImport(kind: string, file: FormDataEntryValue | null): Promise<ImportAnswer> {
  return writeAsEditor(async (db, user) => {
    const upload = await readUpload(kind, file);
    if (!upload) return { problem: "file" };
    const result = await IMPORTS[upload.kind](db, upload.bytes, { commit: false });
    return result.errors.length > 0 ? result : { ...result, ticket: sign(user.id, upload.kind, upload.bytes).toString("hex") };
  });
}

/** Saves a file that this user has previewed. All checks run again, because the ledger may have changed. */
export async function saveImport(kind: string, file: FormDataEntryValue | null, ticket: string): Promise<ImportAnswer> {
  return writeAsEditor(async (db, user) => {
    const upload = await readUpload(kind, file);
    if (!upload) return { problem: "file" };
    if (!isSigned(ticket, sign(user.id, upload.kind, upload.bytes))) return { problem: "preview" };
    return IMPORTS[upload.kind](db, upload.bytes, { commit: true });
  });
}
