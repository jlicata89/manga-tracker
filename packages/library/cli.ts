// Command-line administration of library roots and scans, until the web settings page (MANGA-010) exists.
//   npm run library -- roots
//   npm run library -- add-root <label> <absolute path> [--kind library|inbox] [--grace-hours N] [--exclude NAME]...
//   npm run library -- enable-root <label> | disable-root <label>
//   npm run library -- scan <label> [--mode incremental|full|dry-run] [--allow-mass-missing] [--hash-mib-per-second N]
//   npm run library -- scans <label>
//   npm run library -- duplicates
// Scans only read files. Output is JSON. A scan that ends "failed" prints its result and exits 1; an unavailable root
// (an offline share) is an expected result and exits 0.
import { pool } from "../db/index.ts";
import { RootConfigurationError } from "./paths.ts";
import { addRoot, findRoot, listRoots, setRootEnabled } from "./roots.ts";
import {
  ScanInProgressError,
  ScanLeaseLostError,
  ListingUnsupportedError,
  scanRoot,
  type ScanMode,
} from "./scan.ts";

class UsageError extends Error {}

function options(command: string, args: string[]) {
  const allowed =
    command === "scan"
      ? ["mode", "allow-mass-missing", "hash-mib-per-second"]
      : command === "add-root"
        ? ["kind", "grace-hours", "exclude"]
        : [];
  const values = new Map<string, string[]>();
  const positional: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!arg.startsWith("--")) {
      positional.push(arg);
      continue;
    }
    const flag = arg.slice(2);
    if (!allowed.includes(flag))
      throw new UsageError(`Unknown option ${arg} for ${command}`);
    if (flag !== "exclude" && values.has(flag))
      throw new UsageError(`Specify ${arg} only once`);
    if (flag === "allow-mass-missing") {
      values.set(flag, ["true"]);
      continue;
    }
    const value = args[++i];
    if (value === undefined || value.startsWith("--") || !value.trim())
      throw new UsageError(`--${flag} needs a value`);
    values.set(flag, [...(values.get(flag) ?? []), value]);
  }
  const expected =
    command === "add-root"
      ? 2
      : ["roots", "duplicates"].includes(command)
        ? 0
        : 1;
  if (positional.length > expected)
    throw new UsageError(`Too many arguments for ${command}`);
  return { positional, values };
}

const print = (value: unknown) => console.log(JSON.stringify(value, null, 2));

async function rootOrFail(label: string | undefined) {
  if (!label) throw new UsageError("a root label is required");
  const root = await findRoot(label);
  if (!root) throw new RootConfigurationError(`no root is labelled '${label}'`);
  return root;
}

async function main(argv: string[]) {
  const [command, ...rest] = argv;
  const { positional, values } = options(command, rest);
  const one = (flag: string) => values.get(flag)?.at(-1);
  switch (command) {
    case "roots":
      return print(await listRoots());
    case "add-root": {
      const [label, path] = positional;
      if (!label || !path)
        throw new UsageError("add-root needs a label and an absolute path");
      const kind = one("kind") ?? "library";
      if (kind !== "library" && kind !== "inbox")
        throw new UsageError("--kind is library or inbox");
      const grace = one("grace-hours");
      return print(
        await addRoot({
          label,
          path,
          kind,
          missingGraceHours: grace === undefined ? undefined : Number(grace),
          excludedNames: values.get("exclude") ?? [],
        }),
      );
    }
    case "enable-root":
    case "disable-root":
      await setRootEnabled(
        (await rootOrFail(positional[0])).label,
        command === "enable-root",
      );
      return print(await findRoot(positional[0]));
    case "scan": {
      const mode = (one("mode") ?? "incremental") as ScanMode;
      if (!["incremental", "full", "dry-run"].includes(mode))
        throw new UsageError("--mode is incremental, full or dry-run");
      const mib = one("hash-mib-per-second");
      const hashBytesPerSecond =
        mib === undefined ? undefined : Number(mib) * 1024 * 1024;
      if (
        hashBytesPerSecond !== undefined &&
        (!Number.isFinite(hashBytesPerSecond) || hashBytesPerSecond <= 0)
      )
        throw new UsageError(
          "--hash-mib-per-second needs a positive finite rate",
        );
      const root = await rootOrFail(positional[0]);
      const result = await scanRoot(root.id, {
        mode,
        allowMassMissing: values.has("allow-mass-missing"),
        hashBytesPerSecond,
      });
      if (result.status === "failed") process.exitCode = 1;
      return print(result);
    }
    case "scans": {
      const root = await rootOrFail(positional[0]);
      return print(
        (
          await pool.query(
            `SELECT id, mode, status, error, counters, started_at, completed_at FROM scan_jobs
             WHERE root_id = $1 ORDER BY started_at DESC LIMIT 20`,
            [root.id],
          )
        ).rows,
      );
    }
    case "duplicates":
      // Byte-identical files: reported only. Nothing is ever deleted.
      return print(
        (
          await pool.query(
            `SELECT f.sha256, json_agg(json_build_object('root', r.label, 'path', f.relative_path)
               ORDER BY r.label, f.relative_path) AS files
             FROM library_files f JOIN library_roots r ON r.id = f.root_id
             WHERE f.missing_since IS NULL AND f.sha256 IS NOT NULL
             GROUP BY f.sha256 HAVING count(*) > 1 ORDER BY f.sha256 LIMIT 500`,
          )
        ).rows,
      );
    default:
      throw new UsageError(
        "commands: roots, add-root, enable-root, disable-root, scan, scans, duplicates",
      );
  }
}

try {
  await main(process.argv.slice(2));
} catch (error) {
  if (
    error instanceof UsageError ||
    error instanceof RootConfigurationError ||
    error instanceof ScanInProgressError ||
    error instanceof ScanLeaseLostError ||
    error instanceof ListingUnsupportedError
  ) {
    console.error(error.message);
    process.exitCode = error instanceof UsageError ? 2 : 1;
  } else throw error;
} finally {
  await pool.end();
}
