import { readSecret } from "./secrets.ts";

const limit = 2000;

export interface Notification {
  title: string;
  body?: string;
  link?: string;
}

export async function notify(
  workspace: string | undefined,
  scope: string,
  { title, body = "", link }: Notification,
) {
  const webhook = (await readSecret(workspace, scope, "discord-webhook")).toString().trim();
  if (
    !/^https:\/\/(?:discord|discordapp)\.com\/api\/webhooks\/[0-9]+\/[A-Za-z0-9_-]+$/.test(webhook)
  )
    throw new Error(`Invalid webhook for ${scope}/discord-webhook`);
  const heading = `**${title}**`;
  const suffix = link ? "\n" + link : "";
  const remaining = limit - heading.length - suffix.length;
  if (remaining < 0) throw new Error(`Notification title and link exceed ${limit} characters`);
  const text = body.slice(0, Math.max(0, remaining - 1)).replace(/[\uD800-\uDBFF]$/u, "");
  const content = heading + (text ? "\n" + text : "") + suffix;
  try {
    const response = await fetch(webhook, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ content, allowed_mentions: { parse: [] } }),
      redirect: "error",
      signal: AbortSignal.timeout(30000),
    });
    await response.body?.cancel();
    if (!response.ok) throw new Error();
  } catch {
    throw new Error(`Notification failed for ${scope}/discord-webhook`);
  }
}
