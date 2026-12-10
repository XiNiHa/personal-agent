import type {
  ExtensionAPI,
  ExtensionToolContext,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  symlink,
  truncate,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import test from "node:test";
import { registerImage } from "../pi/image.ts";
import { runRecord } from "../pi/gate/run-record.ts";
import { workspaceConfig } from "./lib/workspace.ts";

const pngName = () => randomUUID() + ".png";
const models = ["provider/family/painter", "other/editor"];
const png = { type: "image", mimeType: "image/png", data: "AQID" };
const caption = { type: "text", text: "A tree in the snow." };

async function workspace(t: test.TestContext) {
  const root = await mkdtemp(join(tmpdir(), "image-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function fixture(t: test.TestContext) {
  const root = await workspace(t);
  const run = runRecord(
    "session",
    "worker",
    () => "owner" as const,
    undefined,
    () => false,
    undefined,
    { models, per_run: 4 },
  );
  let tool!: ToolDefinition;
  registerImage(
    {
      registerTool(definition: ToolDefinition) {
        tool = definition;
      },
      getAllTools: () => [],
      getActiveTools: () => [],
    } as unknown as ExtensionAPI,
    root,
    "worker",
    models,
    () => run,
  );
  const state = { result: { stopReason: "stop", output: [caption, png] } as object };
  const lookup = t.mock.fn((_type: string, provider: string, id: string) => ({ provider, id }));
  const generate = t.mock.fn(
    (_model: unknown, _context: unknown, _options: unknown) => state.result,
  );
  const ctx = {
    modelRegistry: { getModelOfType: lookup, generateImages: generate },
  } as unknown as ExtensionToolContext;
  const execute = (args: object) =>
    tool.execute("id", { prompt: "A snowy forest", ...args }, undefined, undefined, ctx);
  return { root, dir: join(root, ".state/images/worker"), run, state, lookup, generate, execute };
}

test("image configuration defaults to four calls and rejects invalid models and limits", async (t) => {
  const root = await workspace(t);
  const configure = (image: unknown) =>
    writeFile(join(root, "agent.yaml"), JSON.stringify({ timezone: "UTC", image }));
  await configure({ models });
  assert.deepEqual((await workspaceConfig(root)).image, { models, per_run: 4 });
  for (const image of [
    null,
    [],
    {},
    { models: [] },
    { models: ["no-provider"] },
    { models: ["a/b//c"] },
    { models, per_run: 0 },
    { models, per_run: 1.5 },
    { models, per_run: "4" },
    { models, extra: true },
  ]) {
    await configure(image);
    await assert.rejects(workspaceConfig(root), /Invalid agent.yaml/);
  }
});

test("generated pictures retain their MIME types, paths and text and can be named as references", async (t) => {
  const { state, lookup, generate, execute, dir } = await fixture(t);
  const jpeg = { ...png, mimeType: "image/jpeg" };
  const webp = { ...png, mimeType: "image/webp" };
  state.result = { stopReason: "stop", output: [caption, png, jpeg, webp] };
  const { content } = await execute({});
  assert.deepEqual(lookup.mock.calls[0].arguments, ["image", "provider", "family/painter"]);
  assert.deepEqual(generate.mock.calls[0].arguments, [
    { provider: "provider", id: "family/painter" },
    { input: [{ type: "text", text: "A snowy forest" }] },
    {},
  ]);
  assert.deepEqual(
    content.filter((block) => block.type === "image"),
    [png, jpeg, webp],
  );
  assert.deepEqual(content[0], caption);
  const names = [];
  for (const [i, ext] of ["png", "jpg", "webp"].entries()) {
    const block = content[1 + i * 2];
    assert.ok(block.type === "text");
    assert.equal(dirname(block.text), dir);
    assert.equal(block.text.split(".").at(-1), ext);
    assert.deepEqual(await readFile(block.text), Buffer.from([1, 2, 3]));
    names.push(i ? basename(block.text) : block.text);
  }
  await execute({ inputs: names, model: models[1], aspect_ratio: "16:9", size: "2K" });
  assert.deepEqual(generate.mock.calls[1].arguments, [
    { provider: "other", id: "editor" },
    { input: [{ type: "text", text: "A snowy forest" }, png, jpeg, webp] },
    { aspectRatio: "16:9", size: "2K" },
  ]);
});

test("only a persona's saved regular files and configured models can reach the registry", async (t) => {
  const { root, dir, generate, execute } = await fixture(t);
  await mkdir(dir, { recursive: true });
  const other = join(root, ".state/images/other");
  await mkdir(other);
  const foreign = pngName();
  await writeFile(join(other, foreign), "private");
  const link = pngName();
  await symlink(join(other, foreign), join(dir, link));
  const directory = pngName();
  await mkdir(join(dir, directory));
  for (const file of [
    link,
    directory,
    foreign,
    "..",
    "../other/" + foreign,
    "..\\other\\" + foreign,
    join(other, foreign),
  ]) {
    await assert.rejects(execute({ inputs: [file] }));
  }
  for (const args of [
    { model: "unlisted/model" },
    { inputs: Array(5).fill(pngName()) },
    { extra: true },
    { aspect_ratio: "arbitrary text" },
    { aspect_ratio: "100:1" },
    { size: "8K" },
  ]) {
    await assert.rejects(execute(args));
  }
  await rm(dir, { recursive: true });
  await symlink(other, dir);
  await assert.rejects(execute({ inputs: [foreign] }));
  assert.equal(generate.mock.callCount(), 0);
});

test("eviction removes only the oldest pictures needed to meet the persona quota", async (t) => {
  const { dir, execute } = await fixture(t);
  await mkdir(dir, { recursive: true });
  const names = [randomUUID() + ".png", randomUUID() + ".jpg"];
  for (const [index, name] of names.entries()) {
    const path = join(dir, name);
    await writeFile(path, "");
    await truncate(path, 100 * 1024 * 1024);
    await utimes(path, index + 1, index + 1);
  }
  await execute({});
  const remaining = await readdir(dir);
  assert.equal(remaining.length, 2);
  assert.ok(remaining.includes(names[1]));
  assert.ok(!remaining.includes(names[0]));
});

test("failed and aborted provider results surface the message and save no partial pictures", async (t) => {
  const { dir, run, state, execute } = await fixture(t);
  for (const stopReason of ["error", "aborted"]) {
    state.result = {
      stopReason,
      errorMessage: "Provider declined the request",
      output: [png],
      usage: { cost: { total: 0.25, totalFromProvider: true } },
    };
    await assert.rejects(execute({}), /Provider declined the request/);
    assert.deepEqual(await readdir(dir), []);
  }
  assert.equal(run.counters.cost, 0.5);
  state.result = { stopReason: "error", errorMessage: "x".repeat(2000), output: [] };
  await assert.rejects(execute({}), (error: Error) => error.message.length === 500);
  const data = "!" + "A".repeat(2000);
  state.result = { stopReason: "stop", output: [{ ...png, data }] };
  await assert.rejects(execute({}), (error: Error) => !error.message.includes("AAAA"));
  assert.deepEqual(await readdir(dir), []);
});
