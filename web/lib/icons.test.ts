// Every icon the app names must be in the self-hosted font's subset: a missing
// one renders as its own letters ("RECEIPT_LONG"), which shipped on 2026-12-11.
// The subset's list is scripts/material-symbols-icons.txt; to add an icon, see
// the comment at the top of app/globals.css.
import { assertEquals } from "jsr:@std/assert@1";

const ICONS = new Set(
  (await Deno.readTextFile(new URL("../scripts/material-symbols-icons.txt", import.meta.url))).split("\n").filter(Boolean),
);

/// Icon names as the code writes them: `<Icon name="x"`, `icon="x"`, `icon: "x"`,
/// `hintIcon: "x"`, both sides of `? "x" : "y"` inside an Icon's name, and the
/// [icon, label] pairs some lists use.
function namesIn(src: string): string[] {
  const out: string[] = [];
  const add = (re: RegExp) => { for (const m of src.matchAll(re)) out.push(m[1]); };
  add(/<Icon[^>]*?\bname="([a-z][a-z0-9_]*)"/g);
  add(/\b(?:icon|hintIcon)[=:]\s*"([a-z][a-z0-9_]*)"/g);
  // Inside `name={…}`, only the values it can produce: a literal after `?` or
  // `:`, not one being compared against (`k === "request" ? …`).
  for (const m of src.matchAll(/<Icon\b[^>]*?\bname=\{([^}]*)\}/g)) {
    for (const s of m[1].matchAll(/[?:]\s*"([a-z][a-z0-9_]*)"/g)) out.push(s[1]);
  }
  add(/\[\s*"([a-z][a-z0-9_]*)",\s*"[A-Z][a-z]/g);
  return out;
}

async function* files(dir: URL): AsyncGenerator<URL> {
  for await (const e of Deno.readDir(dir)) {
    const u = new URL(e.name + (e.isDirectory ? "/" : ""), dir);
    if (e.isDirectory && e.name !== "node_modules" && !e.name.startsWith(".")) yield* files(u);
    else if (e.isFile && e.name.endsWith(".tsx")) yield u;
  }
}

Deno.test("every icon the app names is in the font", async () => {
  const missing: string[] = [];
  for (const dir of ["../app/", "../components/"]) {
    for await (const f of files(new URL(dir, import.meta.url))) {
      for (const n of namesIn(await Deno.readTextFile(f))) {
        if (!ICONS.has(n)) missing.push(`${n} (${f.pathname.split("/web/")[1]})`);
      }
    }
  }
  assertEquals(missing, []);
});
