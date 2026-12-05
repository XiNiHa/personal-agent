import type {
  ExtensionAPI,
  ExtensionContext,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  readdirSync,
  renameSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import * as v from "valibot";
import { parse } from "../tools/lib/parse.ts";
import { record, type Decider } from "./gate/decider.ts";

const skillName = v.pipe(v.string(), v.maxLength(64), v.regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u));
const remove = v.strictObject({ name: skillName });
const save = v.strictObject({
  name: skillName,
  description: v.pipe(
    v.string(),
    v.nonEmpty(),
    v.maxLength(1024),
    v.regex(/^[^\p{Cc}\p{Zl}\p{Zp}]+$/u),
  ),
  instructions: v.pipe(v.string(), v.nonEmpty(), v.maxLength(20000)),
});

export const skillTools: readonly string[] = Object.freeze(["save_skill", "remove_skill"]);

export function isSkillTool(tool: string) {
  return skillTools.includes(tool);
}

export function skillChange(tool: string, raw: unknown) {
  try {
    if (tool === "remove_skill") return { name: parse(remove, raw, "skill removal").name };
    const { name, description, instructions } = parse(save, raw, "skill");
    return {
      name,
      document: `---\nname: ${JSON.stringify(name)}\ndescription: ${JSON.stringify(description)}\n---\n\n${instructions}\n`,
    };
  } catch {
    throw new SkillError(
      "Use a 1–64 character lowercase skill name with digits or single interior hyphens, a one-line description of 1–1024 characters and instructions of 1–20000 characters.",
    );
  }
}
type Change = ReturnType<typeof skillChange>;

const info = (path: string) => lstatSync(path, { throwIfNoEntry: false });

export class SkillError extends Error {}

function directory(path: string) {
  if (!info(path)?.isDirectory())
    throw new SkillError(`The owner must create a real directory at ${path}.`);
}

function installed(base: string, name: string) {
  let path = base;
  for (const part of [".agents", "skills", name]) {
    path = join(path, part);
    const stat = info(path);
    if (!stat) return false;
    if (stat.isSymbolicLink()) throw new SkillError(`Unexpected skill symlink at ${path}.`);
    if (!stat.isDirectory()) return false;
  }
  return true;
}

export function writtenSkills(root: string, persona: string) {
  const base = join(root, "personas", persona);
  const skills = join(base, "skills");
  const drafts = join(base, "skill-drafts");

  function checkDirectories() {
    for (const dir of [root, join(root, "personas"), base, skills, drafts]) directory(dir);
  }

  function inspect(change: Change) {
    checkDirectories();
    if (
      change.document !== undefined &&
      (installed(root, change.name) || installed(base, change.name))
    )
      throw new SkillError(`The owner installed skill ${change.name}.`);
    const dir = join(skills, change.name);
    const stat = info(dir);
    if (
      stat &&
      (!stat.isDirectory() ||
        !info(join(dir, "SKILL.md"))?.isFile() ||
        readdirSync(dir).length !== 1)
    )
      throw new SkillError(`Expected a written skill containing only SKILL.md at ${dir}.`);
    return { dir, exists: !!stat };
  }

  function apply(change: Change, expected?: boolean) {
    checkDirectories();
    const fd = openSync(skills, constants.O_NOFOLLOW | constants.O_DIRECTORY);
    try {
      // Other persona sessions can change the same name between inspection and publication.
      execFileSync("flock", ["-x", "3"], { stdio: ["ignore", "pipe", "pipe", fd] });
      const { dir, exists } = inspect(change);
      if (expected !== undefined && exists !== expected)
        throw new SkillError("The skill changed since the approval card. Retry the request.");
      const target = join(dir, "SKILL.md");
      if (change.document === undefined) {
        if (!exists) throw new SkillError("No such written skill.");
        unlinkSync(target);
        rmdirSync(dir);
        return "Removed written skill.";
      }
      const temp = join(skills, "." + randomUUID());
      const file = openSync(temp, "wx", 0o600);
      try {
        try {
          writeFileSync(file, change.document);
        } finally {
          closeSync(file);
        }
        if (!exists) mkdirSync(dir);
        try {
          renameSync(temp, target);
        } catch (error) {
          if (!exists) rmdirSync(dir);
          throw error;
        }
      } finally {
        if (info(temp)) unlinkSync(temp);
      }
      return "Saved. The skill loads from the next session. Use commit to record it.";
    } finally {
      closeSync(fd);
    }
  }

  async function confirm(change: Change, ask: (summary: string) => Promise<boolean>) {
    const { exists } = inspect(change);
    const filename = change.name + "-" + randomUUID() + ".md";
    const dir = openSync(drafts, constants.O_NOFOLLOW | constants.O_DIRECTORY);
    const path = join("/proc/self/fd", String(dir), filename);
    try {
      const fd = openSync(path, "wx", 0o600);
      try {
        const bytes = Buffer.from(change.document!);
        try {
          writeFileSync(fd, bytes);
        } finally {
          closeSync(fd);
        }
        const approved = await ask(
          `${exists ? "Replace" : "Create"} skill ${change.name}\nRead the draft at ${join(drafts, filename)}`,
        );
        if (approved) {
          const reader = openSync(path, constants.O_NOFOLLOW | constants.O_NONBLOCK);
          try {
            const stat = fstatSync(reader);
            const actual = Buffer.alloc(bytes.length);
            if (
              !stat.isFile() ||
              stat.size !== bytes.length ||
              readSync(reader, actual) !== bytes.length ||
              !actual.equals(bytes)
            )
              throw new SkillError("The skill draft changed. Retry the request.");
          } finally {
            closeSync(reader);
          }
        }
        return { approved, exists };
      } finally {
        unlinkSync(path);
      }
    } finally {
      closeSync(dir);
    }
  }
  return { apply, confirm };
}

export function registerSkillTools(
  pi: ExtensionAPI,
  execute: (id: string, tool: string, args: unknown) => string,
) {
  for (const [tool, keys] of [
    ["save_skill", ["name", "description", "instructions"]],
    ["remove_skill", ["name"]],
  ] as const) {
    pi.registerTool({
      name: tool,
      label: tool,
      description:
        tool === "save_skill"
          ? "Create or replace a written skill for this persona."
          : "Remove a written skill from this persona.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: keys,
        properties: Object.fromEntries(keys.map((key) => [key, { type: "string" }])),
      } as ToolDefinition["parameters"],
      async execute(id, args) {
        return { content: [{ type: "text", text: execute(id, tool, args) }], details: {} };
      },
    });
  }
}

export function skillApprovals(pi: ExtensionAPI, skills?: ReturnType<typeof writtenSkills>) {
  const approvals = new Map<string, { change: Change; expected?: boolean }>();
  if (skills)
    registerSkillTools(pi, (id, tool, args) => {
      const approval = approvals.get(id);
      approvals.delete(id);
      const change = skillChange(tool, args);
      if (
        !approval ||
        change.name !== approval.change.name ||
        change.document !== approval.change.document
      )
        throw new Error("No matching skill approval for this call.");
      return skills.apply(approval.change, approval.expected);
    });
  return {
    clear() {
      approvals.clear();
    },
    decider(judge: { skillsRestricted(ctx: ExtensionContext): boolean }): Decider {
      return {
        family: "skills",
        claims: ({ name }) => isSkillTool(name),
        decide({ name, input, ctx }) {
          const args = record(input);
          if (!skills || judge.skillsRestricted(ctx))
            return {
              rule: [
                "block",
                "Skills can only change in an owner conversation in a persona session.",
              ],
            };
          const change = skillChange(name, args);
          let expected: boolean | undefined;
          return {
            // A document is shown as a draft file. A removal gets the usual card.
            card:
              change.document === undefined
                ? undefined
                : async (ask) => {
                    const card = await skills.confirm(change, ask);
                    expected = card.exists;
                    return card.approved;
                  },
            allowed(id) {
              approvals.set(id, { change, expected });
            },
          };
        },
      };
    },
  };
}
