import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, rename, rm, writeFile } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import * as v from "valibot";
import { parse } from "../tools/lib/parse.ts";
import { shortRequest } from "./gate/allowlist.ts";
import type { Decider } from "./gate/decider.ts";
import type { runRecord } from "./gate/run-record.ts";

const maxInputs = 4;
const quota = 200 * 1024 * 1024;
const formats = [
  ["image/png", ".png"],
  ["image/jpeg", ".jpg"],
  ["image/webp", ".webp"],
  ["image/gif", ".gif"],
  ["image/avif", ".avif"],
] as const;
const sizes = ["1K", "2K", "4K"] as const;
const savedName = new RegExp(
  `^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}(?:${formats.map(([, ext]) => "\\" + ext).join("|")})$`,
);
const ratio = /^[1-9]\d?:[1-9]\d?$/;
const request = v.strictObject({
  prompt: v.pipe(v.string(), v.minLength(1)),
  // Only the file name counts: a picture is looked up in the persona's own store, wherever the
  // path it was given with points.
  inputs: v.optional(
    v.pipe(
      v.array(
        v.pipe(
          v.string(),
          v.transform((path) => basename(path)),
          v.regex(savedName),
        ),
      ),
      v.maxLength(maxInputs),
    ),
  ),
  model: v.optional(v.string()),
  aspect_ratio: v.optional(v.pipe(v.string(), v.regex(ratio))),
  size: v.optional(v.picklist(sizes)),
});
const textBlock = v.object({ type: v.literal("text"), text: v.string() });
const imageBlock = v.object({
  type: v.literal("image"),
  mimeType: v.picklist(formats.map(([mime]) => mime)),
  // With its own message, a failure does not quote megabytes of data back to the model.
  data: v.pipe(v.string("Expected base64"), v.regex(/^[A-Za-z0-9+/]+={0,2}$/, "Expected base64")),
});
const blocks = v.array(v.variant("type", [textBlock, imageBlock]));
type Content = v.InferOutput<typeof blocks>;
const resultHeader = v.object({
  stopReason: v.picklist(["stop", "error", "aborted"]),
  errorMessage: v.optional(v.string()),
  usage: v.optional(
    v.object({
      cost: v.optional(v.object({ total: v.pipe(v.number(), v.finite(), v.minValue(0)) })),
    }),
  ),
});
const promptRule = shortRequest("prompt", "Short image request");

type Run = ReturnType<typeof runRecord>;

export function imageDecider(run?: Run): Decider {
  return {
    family: "image",
    claims: ({ name }) => name === "image",
    decide({ input }) {
      if (!run?.image)
        return { rule: ["block", "Image generation is not configured for this run."] };
      if (!v.is(request, input)) return { rule: ["block", "Invalid image arguments"] };
      if (input.model !== undefined && !run.image.models.includes(input.model))
        return { rule: ["block", "Choose a configured image model."] };
      const limit = run.imageLimit();
      return {
        rule: limit ? ["block", limit] : promptRule(input),
        audited: true,
        changed: run.imageLimit,
      };
    },
  };
}

async function imageDirectory(root: string, persona: string) {
  let path = join(root, ".state");
  for (const name of ["images", persona]) {
    path = join(path, name);
    await mkdir(path, { recursive: true, mode: 0o700 });
    if (!(await lstat(path)).isDirectory()) throw new Error("Expected a regular image directory.");
  }
  return path;
}

async function readImage(dir: string, name: string) {
  const mimeType = formats.find(([, ext]) => ext === extname(name))?.[0];
  if (!mimeType) throw new Error("Unknown image format.");
  const file = await open(
    join(dir, name),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  ).catch(() => {
    throw new Error(`No saved picture is named ${name}. It may have been removed.`);
  });
  try {
    if (!(await file.stat()).isFile()) throw new Error("Expected a regular image file.");
    return { type: "image" as const, mimeType, data: await file.readFile("base64") };
  } finally {
    await file.close();
  }
}

async function tidy(dir: string, kept: Set<string>) {
  const files = [];
  let total = 0;
  for (const name of await readdir(dir)) {
    if (!savedName.test(name)) continue;
    const path = join(dir, name);
    const info = await lstat(path, { throwIfNoEntry: false });
    if (!info?.isFile()) continue;
    total += info.size;
    if (!kept.has(path)) files.push({ path, size: info.size, at: info.mtimeMs });
  }
  for (const file of files.toSorted((a, b) => a.at - b.at)) {
    if (total <= quota) break;
    await rm(file.path, { force: true });
    total -= file.size;
  }
}

async function save(dir: string, output: Content) {
  const bytes = output.reduce(
    (sum, block) => sum + (block.type === "image" ? Buffer.byteLength(block.data, "base64") : 0),
    0,
  );
  if (bytes > quota) throw new Error("These pictures exceed the persona's image storage limit.");
  const content: Content = [];
  const saved = new Set<string>();
  try {
    for (const block of output) {
      if (block.type === "image") {
        const extension = formats.find(([mime]) => mime === block.mimeType)![1];
        const path = join(dir, randomUUID() + extension);
        const temp = path + ".tmp";
        try {
          await writeFile(temp, block.data, { encoding: "base64", mode: 0o600, flag: "wx" });
          await rename(temp, path);
        } finally {
          await rm(temp, { force: true });
        }
        saved.add(path);
        content.push({ type: "text", text: path });
      }
      content.push(block);
    }
    await tidy(dir, saved);
    return content;
  } catch (error) {
    for (const path of saved) await rm(path, { force: true });
    throw error;
  }
}

export function registerImage(
  pi: ExtensionAPI,
  root: string,
  persona: string,
  models: string[],
  current: () => Run | undefined,
) {
  const searchable = pi.getAllTools().some((tool) => tool.name === "tool_search");
  pi.registerTool({
    name: "image",
    label: "Image",
    description:
      "Make a picture from a description, or change pictures this tool made earlier by naming them in `inputs`. The prompt goes to an outside image service, so put the owner's private details in it only when the owner asked for a picture of them. Image models often get text and numbers wrong, so look at the picture before you show it. Each picture is saved to a file and its path is returned; to show a picture to the owner, put it in your reply as a Markdown image with that absolute path. The oldest saved pictures are removed when the store fills up, so copy one you want to keep into your own directory.",
    exposure: searchable ? "deferred" : "direct",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["prompt"],
      properties: {
        prompt: { type: "string", minLength: 1 },
        inputs: {
          type: "array",
          maxItems: maxInputs,
          items: { type: "string" },
          description: "Paths of earlier pictures, as this tool returned them.",
        },
        model: { type: "string", enum: models },
        aspect_ratio: {
          type: "string",
          pattern: ratio.source,
          description: "Width to height, such as 16:9.",
        },
        size: { type: "string", enum: sizes },
      },
    } as ToolDefinition["parameters"],
    async execute(_id, args, signal, _update, ctx) {
      const run = current();
      if (!run?.image) throw new Error("Image generation is not configured for this run.");
      const { prompt, inputs, model, aspect_ratio, size } = parse(request, args, "image arguments");
      const spec = model ?? run.image.models[0];
      if (!run.image.models.includes(spec)) throw new Error("Choose a configured image model.");
      const split = spec.indexOf("/");
      const painter = ctx.modelRegistry.getModelOfType(
        "image",
        spec.slice(0, split),
        spec.slice(split + 1),
      );
      if (!painter) throw new Error("Image model unavailable: " + spec);
      const input: Content = [{ type: "text", text: prompt }];
      const dir = await imageDirectory(root, persona);
      for (const name of inputs ?? []) input.push(await readImage(dir, name));
      const result = await ctx.modelRegistry.generateImages(
        painter,
        { input },
        {
          ...(signal && { signal }),
          ...(aspect_ratio && { aspectRatio: aspect_ratio }),
          ...(size && { size }),
        },
      );
      const { usage, stopReason, errorMessage } = parse(resultHeader, result, "image result");
      if (usage?.cost) run.imageCost(usage.cost.total);
      if (stopReason !== "stop" || errorMessage)
        throw new Error((errorMessage || "Image generation " + stopReason).slice(0, 500));
      const output = parse(blocks, result.output, "image output");
      return { content: await save(dir, output), details: {} };
    },
  });
  const active = pi.getActiveTools();
  if (searchable && !active.includes("tool_search")) pi.setActiveTools([...active, "tool_search"]);
}
