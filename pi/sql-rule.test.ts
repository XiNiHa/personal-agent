import assert from "node:assert/strict";
import test from "node:test";
import { classifySql } from "./sql-rule.ts";

test("classifies every statement outside quotes and comments", () => {
  for (const [kind, statements] of Object.entries({
    read: [
      "select 1",
      "with c as (select 1) from c",
      "select replace('it''s; DELETE', '', 'INSERT')",
      'SELECT "a""UPDATE" /* ; INSERT */; -- DELETE\n VALUES (1)',
      "SELECT $$;DELETE$$, $tag$ 'UPDATE' $tag$",
    ],
    insert: [
      "INSERT INTO t VALUES (1)",
      "INSERT INTO t SELECT 1",
      "select 1; insert into t values (2)",
    ],
    change: [
      "INSERT OR /* note */ REPLACE INTO t VALUES (1)",
      "INSERT INTO t VALUES (2) ON CONFLICT DO NOTHING",
      "UPDATE t SET a=1",
      "DELETE FROM t",
      "CREATE TABLE t(a int)",
      "SELECT 1; DROP TABLE t",
      "select 'unfinished",
      "select /* unfinished",
      "select $tag$unfinished",
      'select "unfinished',
      "; -- empty",
      "",
    ],
  })) {
    for (const sql of statements) assert.equal(classifySql(sql), kind, sql);
  }
});
