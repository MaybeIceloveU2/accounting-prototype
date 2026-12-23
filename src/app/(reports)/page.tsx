import { redirect } from "next/navigation";
import { requireUser } from "../../web/access.ts";

export default async function Home() {
  await requireUser();
  redirect("/trial-balance");
}
