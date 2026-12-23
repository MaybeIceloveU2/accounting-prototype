"use server";

// Anybody who can reach the site can call these with any values, without opening a page first.

import { redirect } from "next/navigation";
import { signIn, signOut } from "./access.ts";
import { previewImport, saveImport, type ImportAnswer } from "./import.ts";

const textOf = (value: FormDataEntryValue | null) => (typeof value === "string" ? value : "");

export async function logInAction(form: FormData): Promise<void> {
  const welcome = await signIn(textOf(form.get("username")), textOf(form.get("password")));
  redirect(welcome ? "/" : "/login?failed=1");
}

export async function logOutAction(): Promise<void> {
  await signOut();
  redirect("/login");
}

export async function previewImportAction(form: FormData): Promise<ImportAnswer> {
  return previewImport(textOf(form.get("kind")), form.get("file"));
}

export async function saveImportAction(form: FormData): Promise<ImportAnswer> {
  return saveImport(textOf(form.get("kind")), form.get("file"), textOf(form.get("ticket")));
}
