import {
  DuckDBInstance,
  ResultReturnType,
  StatementType,
  type DuckDBConnection,
} from "@duckdb/node-api";
import {
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readFile,
  rename,
  rm,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { text } from "node:stream/consumers";
import * as v from "valibot";
import { $ } from "zx";
import { parse } from "./lib/parse.ts";

function hasCode(error: unknown, code: string) {
  return error instanceof Error && "code" in error && error.code === code;
}

const allowance = v.picklist(["read", "insert", "all"]);
type Allow = v.InferOutput<typeof allowance>;
const insertRefusal =
  "This statement would do more than add rows. Use UPDATE or DELETE for existing rows. Nothing was saved.";

const busy = "Another sql command is using this data.";

async function lock(dir: string) {
  const directory = await open(dir, "r");
  const path = join(dir, ".lock");
  try {
    // Hold the directory flock while checking, replacing and releasing the visible lock.
    const result = await $({
      stdio: ["ignore", "pipe", "pipe", directory.fd],
      nothrow: true,
    })`flock -n 3`;
    if (result.exitCode !== 0) throw new Error(busy);
    try {
      await writeFile(path, "", { flag: "wx" });
    } catch (error) {
      if (!hasCode(error, "EEXIST")) throw error;
      if (Date.now() - (await lstat(path)).mtimeMs <= 60000)
        throw new Error(busy, { cause: error });
      await unlink(path);
      await writeFile(path, "", { flag: "wx" });
    }
    return async () => {
      try {
        await unlink(path);
      } finally {
        await directory.close();
      }
    };
  } catch (error) {
    await directory.close();
    throw error;
  }
}

const identifier = (value: string) => '"' + value.replaceAll('"', '""') + '"';
const literal = (value: string) => "'" + value.replaceAll("'", "''") + "'";

async function catalog(db: DuckDBConnection, kind: "table" | "view") {
  const rows = await db.runAndReadAll(`SELECT ${kind}_name AS name, sql FROM duckdb_${kind}s()
    WHERE database_name = 'memory' AND schema_name = 'main' AND NOT internal ORDER BY ${kind}_oid`);
  const objects = parse(
    v.array(v.object({ name: v.string(), sql: v.string() })),
    rows.getRowObjectsJson(),
    kind,
  );
  if (kind === "table" && objects.some(({ name }) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)))
    throw new Error("Table names can only use letters, digits and underscores.");
  return objects;
}

async function optionalFile(path: string) {
  try {
    return await readFile(path);
  } catch (error) {
    if (!hasCode(error, "ENOENT")) throw error;
  }
}

function field(value: unknown) {
  if (value === null) return "";
  const s = typeof value === "string" ? value : JSON.stringify(value);
  return !s || /["\t\r\n]/.test(s) ? '"' + s.replaceAll('"', '""') + '"' : s;
}

async function execute(db: DuckDBConnection, sql: string) {
  const lines: string[] = [];
  let readOnly = true;
  if (!sql.trim()) return { lines, readOnly };
  const statements = await db.extractStatements(sql);
  for (let i = 0; i < statements.count; i++) {
    const stmt = await statements.prepare(i);
    try {
      if (stmt.statementType === StatementType.TRANSACTION)
        throw new Error("sql manages the transaction for each command.");
      if (stmt.statementType !== StatementType.SELECT) readOnly = false;
      const result = await stmt.run();
      try {
        if (result.returnType === ResultReturnType.QUERY_RESULT) {
          lines.push(result.columnNames().map(field).join("\t"));
          let count = 0;
          for await (const rows of result.yieldRowsJson()) {
            for (const row of rows) {
              if (count++ < 200) lines.push(row.map(field).join("\t"));
            }
          }
          if (count > 200) lines.push(`... ${count - 200} more rows`);
        } else lines.push(`${result.rowsChanged} rows changed`);
      } finally {
        result.closeSync();
      }
    } finally {
      stmt.destroySync();
    }
  }
  return { lines, readOnly };
}

async function memory(scratch: string) {
  return DuckDBInstance.create(":memory:", {
    autoinstall_known_extensions: "false",
    autoload_known_extensions: "false",
    temp_directory: scratch,
    threads: "1",
  });
}

async function confine(db: DuckDBConnection, scratch: string) {
  await db.run(
    `SET allowed_directories = [${literal(scratch + "/")}]; SET enable_external_access = false; SET lock_configuration = true`,
  );
}

async function fill(db: DuckDBConnection, name: string, file: string, database = "memory") {
  await db.run(
    `COPY ${database}.main."${name}" FROM ${literal(file)} (FORMAT CSV, HEADER, DELIMITER '\t', AUTO_DETECT false, QUOTE '"', ESCAPE '"', ALLOW_QUOTED_NULLS false)`,
  );
}

async function storedColumns(db: DuckDBConnection) {
  const columns = await db.runAndReadAll(`SELECT table_name, column_name FROM duckdb_columns()
        WHERE database_name = 'memory' AND schema_name = 'main' AND NOT is_generated ORDER BY column_index`);
  return parse(
    v.array(v.object({ table_name: v.string(), column_name: v.string() })),
    columns.getRowObjectsJson(),
    "stored columns",
  );
}

function fieldList(columns: Awaited<ReturnType<typeof storedColumns>>, name: string) {
  return columns
    .filter((col) => col.table_name === name)
    .map((col) => identifier(col.column_name))
    .join(", ");
}

// What is written must load again, or the next command could not read the data at all.
async function reloads(
  scratch: string,
  ddl: string,
  tables: { name: string }[],
  originalDir?: string,
) {
  const instance = await memory(scratch);
  try {
    const db = await instance.connect();
    try {
      await confine(db, scratch);
      await execute(db, ddl);
      for (const { name } of tables) await fill(db, name, join(scratch, name + ".tsv"));
      if (originalDir) {
        const stored = await storedColumns(db);
        // Only copy originals into scratch after the submitted statements have finished.
        const originals = await mkdtemp(join(scratch, "original-"));
        for (const { name } of tables) {
          const before = await optionalFile(join(originalDir, name + ".tsv"));
          if (!before) continue;
          const file = join(originals, name + ".tsv");
          await writeFile(file, before);
          const fields = fieldList(stored, name);
          const after = `SELECT ${fields} FROM memory.main."${name}"`;
          await db.run(`CREATE TEMP TABLE "${name}" AS ${after} LIMIT 0`);
          await fill(db, name, file, "temp");
          // Normalize the old file using its stored types, then compare exact field values.
          // A column's SQL collation can consider different persisted strings equal.
          await db.run(
            `COPY temp.main."${name}" TO ${literal(file)} (FORMAT CSV, HEADER, DELIMITER '\t')`,
          );
          const types = stored
            .filter((col) => col.table_name === name)
            .map((col) => literal(col.column_name) + ": 'VARCHAR'")
            .join(", ");
          const rows = (path: string) =>
            `SELECT * FROM read_csv(${literal(path)}, columns={${types}}, header=true, delim='\t', quote='"', escape='"', auto_detect=false, allow_quoted_nulls=false)`;
          const missing = await db.runAndReadAll(
            `(${rows(file)} EXCEPT ALL ${rows(join(scratch, name + ".tsv"))}) LIMIT 1`,
          );
          if (missing.currentRowCount) throw new Error(insertRefusal);
        }
      }
    } catch (error) {
      if (error instanceof Error && error.message === insertRefusal) throw error;
      throw new Error(
        "This change cannot be saved and loaded again, so nothing was saved: " +
          (error instanceof Error ? error.message : String(error)),
        { cause: error },
      );
    } finally {
      db.closeSync();
    }
  } finally {
    instance.closeSync();
  }
}

async function run(dir: string, sql: string, scratch: string, exists: boolean, allow: Allow) {
  const instance = await memory(scratch);
  try {
    const db = await instance.connect();
    try {
      await confine(db, scratch);
      const schema = exists ? await optionalFile(join(dir, "schema.sql")) : undefined;
      if (schema) await execute(db, parse(v.string(), schema.toString(), "schema SQL"));
      const loaded = await catalog(db, "table");
      for (const { name } of loaded) {
        const file = join(scratch, name + ".tsv");
        try {
          await copyFile(join(dir, name + ".tsv"), file);
        } catch (error) {
          if (hasCode(error, "ENOENT")) continue;
          throw error;
        }
        await fill(db, name, file);
      }

      await db.run("BEGIN");
      const { lines, readOnly } = await execute(db, sql);
      await db.run("COMMIT");
      if (readOnly) return lines;
      const tables = await catalog(db, "table");
      const views = await catalog(db, "view");
      const objects = [...tables, ...views];
      if (!schema && !objects.length) return lines;

      const changes = new Map<string, Buffer | undefined>();
      const ddl = Buffer.from(objects.map((object) => object.sql + "\n").join(""));
      if (!schema?.equals(ddl)) changes.set("schema.sql", ddl);
      const stored = await storedColumns(db);
      for (const { name } of tables) {
        const fields = fieldList(stored, name);
        const filename = name + ".tsv";
        const file = join(scratch, filename);
        await db.run(
          `COPY (SELECT ${fields} FROM memory.main."${name}") TO ${literal(file)} (FORMAT CSV, HEADER, DELIMITER '\t')`,
        );
        const data = await readFile(file);
        const existing = await optionalFile(join(dir, filename));
        if (existing && !loaded.some((table) => table.name === name))
          throw new Error(`File already exists: ${filename}`);
        if (!existing?.equals(data)) changes.set(filename, data);
      }
      for (const { name } of loaded)
        if (!tables.some((table) => table.name === name)) changes.set(name + ".tsv", undefined);
      if (!changes.size) return lines;
      if (allow === "read")
        throw new Error(
          "This statement would change the data, so it was not run under a read. Nothing was saved.",
        );
      if (
        allow === "insert" &&
        (changes.has("schema.sql") || [...changes.values()].includes(undefined))
      )
        throw new Error(insertRefusal);
      await reloads(scratch, ddl.toString(), tables, allow === "insert" ? dir : undefined);
      let release;
      if (!exists) {
        let made;
        try {
          made = await mkdir(dir, { recursive: true });
        } catch (error) {
          if (!hasCode(error, "EROFS") && !hasCode(error, "EACCES")) throw error;
          throw new Error("The data directory does not exist. Ask the owner to create it.", {
            cause: error,
          });
        }
        if (!made) throw new Error(busy);
        release = await lock(dir);
      }
      try {
        // A concurrent first writer can acquire the newly created directory first.
        if (!exists && (await optionalFile(join(dir, "schema.sql")))) throw new Error(busy);
        await publish(dir, changes);
      } finally {
        await release?.();
      }
      return lines;
    } finally {
      db.closeSync();
    }
  } finally {
    instance.closeSync();
  }
}

async function publish(dir: string, changes: Map<string, Buffer | undefined>) {
  const stage = await mkdtemp(join(dir, ".sql-"));
  const published: string[] = [];
  try {
    for (const [name, data] of changes) {
      if (data !== undefined) await writeFile(join(stage, name), data);
      try {
        await copyFile(join(dir, name), join(stage, name + ".old"));
      } catch (error) {
        if (!hasCode(error, "ENOENT")) throw error;
      }
    }
    for (const [name, data] of changes) {
      if (data === undefined) await rm(join(dir, name), { force: true });
      else await rename(join(stage, name), join(dir, name));
      published.push(name);
    }
  } catch (error) {
    for (const name of published.toReversed()) {
      try {
        await rename(join(stage, name + ".old"), join(dir, name));
      } catch (restoreError) {
        if (!hasCode(restoreError, "ENOENT")) throw restoreError;
        await unlink(join(dir, name));
      }
    }
    throw error;
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

export async function runSql(
  dir: string,
  sql: string,
  output: (line: string) => void,
  allow: Allow = "all",
) {
  let release;
  try {
    release = await lock(dir);
  } catch (error) {
    if (!hasCode(error, "ENOENT")) throw error;
  }
  try {
    const scratch = await mkdtemp(join(tmpdir(), "sql-"));
    try {
      for (const line of await run(dir, sql, scratch, Boolean(release), allow)) output(line);
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  } finally {
    await release?.();
  }
}

if (import.meta.main) {
  try {
    const args = process.argv.slice(2);
    let dir = "data";
    let allow: Allow = "all";
    while (args[0] === "--dir" || args[0] === "--allow") {
      if (args.shift() === "--allow") allow = parse(allowance, args.shift(), "--allow");
      else dir = parse(v.pipe(v.string(), v.nonEmpty()), args.shift(), "--dir");
    }
    await runSql(
      resolve(dir),
      args.length ? args.join(" ") : await text(process.stdin),
      console.log,
      allow,
    );
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
