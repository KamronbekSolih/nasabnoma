/**
 * Full backup of the live Supabase project: every table as JSON, plus the
 * actual bytes of every file in Storage.
 *
 *   npm run backup
 *
 * Needs the service_role key, because row-level security is doing its job: the
 * anon key this app ships with can read almost nothing without a signed-in
 * user, so a backup taken with it would look like it worked and quietly be
 * near-empty. The key is read from the environment and never written into the
 * output.
 *
 *   Dashboard -> Settings -> API -> service_role (click "Reveal")
 *
 *   PowerShell:
 *     $env:SUPABASE_SERVICE_ROLE_KEY = "paste-it-here"
 *     npm run backup
 *
 * That key bypasses every security rule in the project. Keep it out of the
 * repo, out of chat, and out of anywhere it might get committed — setting it
 * for one terminal session, as above, leaves no copy behind.
 *
 * Writes to backup/<timestamp>/, which .gitignore excludes: the output holds
 * living relatives' addresses, phone handles and birthdates, and this repo is
 * public.
 */

import { createClient } from "@supabase/supabase-js";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

/** Every table worth keeping. schema_migrations is included so a restore can
 * tell which migrations the data was shaped by. */
const TABLES = [
  "trees",
  "tree_members",
  "profiles",
  "people",
  "families",
  "family_children",
  "person_documents",
  "person_revisions",
  "duplicate_dismissals",
  "schema_migrations",
];

const BUCKETS = ["avatars", "documents"];

/** Supabase caps a single select; page through rather than silently truncating. */
const PAGE = 1000;

function readEnv() {
  const url =
    process.env.SUPABASE_URL ??
    process.env.NEXT_PUBLIC_SUPABASE_URL ??
    "https://yhckrhxoptidanpldmez.supabase.co";
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;

  if (!key) {
    console.error(
      [
        "",
        "  SUPABASE_SERVICE_ROLE_KEY is not set.",
        "",
        "  Dashboard -> Settings -> API -> service_role -> Reveal, then:",
        "",
        '    $env:SUPABASE_SERVICE_ROLE_KEY = "paste-it-here"',
        "    npm run backup",
        "",
      ].join("\n"),
    );
    process.exit(1);
  }

  // A JWT's middle segment is base64url JSON. Checking the role up front turns
  // the anon-key mistake into an error instead of a backup that looks fine and
  // is empty, which is the kind of thing you only discover when you need it.
  try {
    const claims = JSON.parse(
      Buffer.from(key.split(".")[1], "base64url").toString("utf8"),
    );
    if (claims.role && claims.role !== "service_role") {
      console.error(
        `\n  That key has role "${claims.role}", not "service_role".\n` +
          "  Row-level security would hide almost everything from it, so the\n" +
          "  backup would be near-empty. Use the service_role key.\n",
      );
      process.exit(1);
    }
  } catch {
    // Not a decodable JWT — let the API reject it and report that instead of
    // refusing a key shape we simply don't recognise.
  }

  return { url, key };
}

async function dumpTable(supabase, table) {
  const rows = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await supabase
      .from(table)
      .select("*")
      .range(from, from + PAGE - 1);
    if (error) throw new Error(`${table}: ${error.message}`);
    rows.push(...(data ?? []));
    if (!data || data.length < PAGE) break;
  }
  return rows;
}

async function dumpBucket(supabase, bucket, outDir) {
  const store = supabase.storage.from(bucket);
  const files = [];

  // Storage lists one directory at a time, and paths here are
  // {owner}/{file} or {tree}/{person}/{file}, so walk it.
  async function walk(prefix) {
    const { data, error } = await store.list(prefix, { limit: 1000 });
    if (error) throw new Error(`${bucket}/${prefix}: ${error.message}`);
    for (const entry of data ?? []) {
      const path = prefix ? `${prefix}/${entry.name}` : entry.name;
      // A folder comes back with no id; a real object always has one.
      if (entry.id === null || entry.id === undefined) {
        await walk(path);
        continue;
      }
      const { data: blob, error: dlError } = await store.download(path);
      if (dlError) {
        console.warn(`    ! ${path}: ${dlError.message}`);
        continue;
      }
      const target = join(outDir, bucket, path);
      await mkdir(join(target, ".."), { recursive: true });
      await writeFile(target, Buffer.from(await blob.arrayBuffer()));
      files.push({ path, bytes: blob.size });
    }
  }

  await walk("");
  return files;
}

async function main() {
  const { url, key } = readEnv();
  const supabase = createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  // Colons are illegal in Windows paths, so not a bare ISO timestamp.
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const outDir = join(process.cwd(), "backup", stamp);
  await mkdir(outDir, { recursive: true });

  console.log(`\n  Backing up ${url}`);
  console.log(`  -> ${outDir}\n`);

  const counts = {};
  for (const table of TABLES) {
    const rows = await dumpTable(supabase, table);
    await writeFile(
      join(outDir, `${table}.json`),
      JSON.stringify(rows, null, 2),
      "utf8",
    );
    counts[table] = rows.length;
    console.log(`    ${table.padEnd(22)} ${String(rows.length).padStart(5)} rows`);
  }

  console.log("");
  const media = {};
  for (const bucket of BUCKETS) {
    const files = await dumpBucket(supabase, bucket, outDir);
    media[bucket] = files;
    const bytes = files.reduce((sum, f) => sum + f.bytes, 0);
    console.log(
      `    ${bucket.padEnd(22)} ${String(files.length).padStart(5)} files` +
        `  (${(bytes / 1024).toFixed(0)} kB)`,
    );
  }

  await writeFile(
    join(outDir, "manifest.json"),
    JSON.stringify(
      {
        taken_at: new Date().toISOString(),
        project_url: url,
        tables: counts,
        storage: Object.fromEntries(
          Object.entries(media).map(([b, f]) => [b, f.length]),
        ),
        // Where the schema lives. The JSON here is data only — the structure
        // that gives it meaning is the migration history in the repo.
        schema: "supabase/migrations/ (version-controlled, not duplicated here)",
      },
      null,
      2,
    ),
    "utf8",
  );

  console.log(`\n  Done. ${Object.values(counts).reduce((a, b) => a + b, 0)} rows total.\n`);
}

main().catch((err) => {
  console.error(`\n  Backup failed: ${err.message}\n`);
  process.exit(1);
});
