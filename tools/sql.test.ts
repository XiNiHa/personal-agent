import assert from "node:assert/strict";
import {
  chmod,
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  rm,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { runSql } from "./sql.ts";

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "sql-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, "data");
  const run = async (sql: string, allow?: "read" | "insert" | "all") => {
    const lines: string[] = [];
    await runSql(dir, sql, (line) => lines.push(line), allow);
    return lines;
  };
  const snapshot = async () =>
    Promise.all(
      (await readdir(dir)).toSorted().map(async (name) => {
        const file = join(dir, name);
        return [name, (await stat(file, { bigint: true })).mtimeNs, await readFile(file)];
      }),
    );
  return { dir, run, snapshot };
}

test("persists typed tab-separated values, dependent tables and views across commands", async (t) => {
  const { run, dir, snapshot } = await fixture(t);
  const awkward = 'comma, "quote"\n雪';
  const result = await run(`
    CREATE TABLE parent(k INT PRIMARY KEY);
    CREATE TABLE records(k INT REFERENCES parent(k), s VARCHAR, d DATE, n DECIMAL(9,2), b BOOLEAN, ts TIMESTAMP);
    INSERT INTO parent VALUES (1);
    INSERT INTO records VALUES (1, '${awkward}', DATE '2025-01-02', 3.14, true, TIMESTAMP '2025-01-02 03:04:05'),
      (1, NULL, NULL, NULL, NULL, NULL), (1, '', NULL, NULL, NULL, NULL);
    CREATE VIEW counts AS SELECT SUM(k) OVER (PARTITION BY k) AS total FROM records;
    SELECT * FROM counts`);
  assert.deepEqual(result, [
    "0 rows changed",
    "0 rows changed",
    "1 rows changed",
    "3 rows changed",
    "0 rows changed",
    "total",
    "3",
    "3",
    "3",
  ]);
  const before = await snapshot();
  assert.deepEqual(await run("SELECT * FROM records"), [
    "k\ts\td\tn\tb\tts",
    '1\t"comma, ""quote""\n雪"\t2025-01-02\t3.14\ttrue\t2025-01-02 03:04:05',
    "1\t\t\t\t\t",
    '1\t""\t\t\t\t',
  ]);
  assert.deepEqual(await run("SELECT * FROM counts"), ["total", "3", "3", "3"]);
  assert.deepEqual(await run("UPDATE records SET n=0 WHERE FALSE"), ["0 rows changed"]);
  assert.deepEqual(await snapshot(), before);
  assert.match(
    await readFile(join(dir, "schema.sql"), "utf8"),
    /CREATE TABLE parent.*\nCREATE TABLE records.*\nCREATE VIEW counts/s,
  );
});

test("read-only and failed commands leave a missing directory absent", async (t) => {
  const { dir, run } = await fixture(t);
  assert.deepEqual(await run("SELECT i FROM range(203) t(i)"), [
    "i",
    ...Array.from({ length: 200 }, (_, i) => String(i)),
    "... 3 more rows",
  ]);
  await assert.rejects(run("CREATE TABLE test(i int); SELECT * FROM missing"), /missing/);
  await assert.rejects(
    run('CREATE TABLE "bad-name" (i INT)'),
    /Table names can only use letters, digits and underscores\./,
  );
  await assert.rejects(stat(dir), { code: "ENOENT" });
});

test("failed batches preserve files and a drop removes only the table file", async (t) => {
  const { dir, run, snapshot } = await fixture(t);
  await run("CREATE TABLE items(i INT); INSERT INTO items VALUES (1)");
  await writeFile(join(dir, "notes.tsv"), "original");
  const before = await snapshot();
  await assert.rejects(run("INSERT INTO items VALUES (2); SELECT * FROM missing"), /missing/);
  await assert.rejects(run('DROP TABLE items; CREATE TABLE "a/b"(i int)'), /Table names/);
  await assert.rejects(run("CREATE TABLE notes(i int)"), /File already exists/);
  await assert.rejects(
    run(`COPY items TO '${join(dir, "untracked")}'; SELECT * FROM missing`),
    /disabled/,
  );
  assert.deepEqual(await snapshot(), before);
  await run("DROP TABLE items");
  assert.deepEqual(await readdir(dir), ["notes.tsv", "schema.sql"]);
  assert.equal(await readFile(join(dir, "notes.tsv"), "utf8"), "original");
});

test("rejects live locks and replaces stale locks", async (t) => {
  const { dir, run } = await fixture(t);
  await mkdir(dir);
  const lock = join(dir, ".lock");
  await writeFile(lock, "");
  await assert.rejects(run("SELECT 1"), /Another sql command is using this data\./);
  await utimes(lock, new Date(0), new Date(0));
  assert.deepEqual(await run("SELECT 1 AS n"), ["n", "1"]);
  assert.deepEqual(await readdir(dir), []);
});

test("reloads generated columns from their stored inputs", async (t) => {
  const { run } = await fixture(t);
  await run(
    'CREATE TABLE prices("unit price" INT, total INT GENERATED ALWAYS AS ("unit price" * 2)); INSERT INTO prices VALUES (10)',
  );
  assert.deepEqual(await run("SELECT total FROM prices"), ["total", "20"]);
});

test("a change that would not load again is refused and leaves the data as it was", async (t) => {
  const { run, dir, snapshot } = await fixture(t);
  await run("CREATE TABLE kept(k INT); INSERT INTO kept VALUES (1)");
  const before = await snapshot();
  await assert.rejects(
    run(
      "CREATE SEQUENCE serial; CREATE TABLE numbered(id INT DEFAULT nextval('serial'), k INT); INSERT INTO numbered(k) VALUES (7)",
    ),
    /cannot be saved and loaded again, so nothing was saved/,
  );
  assert.deepEqual(await snapshot(), before);
  assert.deepEqual(await run("SELECT * FROM kept"), ["k", "1"]);
  assert.deepEqual((await readdir(dir)).toSorted(), ["kept.tsv", "schema.sql"]);
});

test("a missing data directory that cannot be created names the owner", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "sql-test-"));
  t.after(async () => {
    await chmod(root, 0o700);
    await rm(root, { recursive: true, force: true });
  });
  await chmod(root, 0o500);
  await assert.rejects(
    runSql(join(root, "data"), "CREATE TABLE t(k INT)", () => {}),
    /The data directory does not exist\. Ask the owner to create it\./,
  );
  assert.deepEqual(await runSql(join(root, "data"), "SELECT 1 AS one", () => {}), undefined);
});

test("read and insert allowances limit the effects persisted to disk", async (t) => {
  const { run, snapshot } = await fixture(t);
  await run(
    "CREATE TABLE items(id INT PRIMARY KEY, v VARCHAR COLLATE NOCASE); CREATE TABLE copies(k INT)",
  );
  assert.deepEqual(await run("SELECT 1 AS n", "read"), ["n", "1"]);
  const empty = await snapshot();
  await assert.rejects(run("INSERT INTO items VALUES (1,'a')", "read"), {
    message:
      "This statement would change the data, so it was not run under a read. Nothing was saved.",
  });
  assert.deepEqual(await snapshot(), empty);
  await run("INSERT INTO items VALUES (1,'a'); INSERT INTO copies VALUES (NULL),(NULL)", "insert");
  await run("INSERT INTO copies VALUES (NULL)", "insert");
  const before = await snapshot();
  for (const statement of [
    "UPDATE items SET v='b'",
    "UPDATE items SET v='A'",
    "DELETE FROM items",
    "INSERT OR REPLACE INTO items VALUES (1,'b')",
    "CREATE TABLE other(n INT)",
    "DROP TABLE items",
    "DELETE FROM copies; INSERT INTO copies VALUES (NULL),(3)",
  ]) {
    await assert.rejects(run(statement, "insert"), {
      message:
        "This statement would do more than add rows. Use UPDATE or DELETE for existing rows. Nothing was saved.",
    });
    assert.deepEqual(await snapshot(), before);
  }
});
