import { staticTable } from "./allowlist.ts";
import { browserDecider, type browserSession } from "../browser-gate.ts";
import type { Decider } from "./decider.ts";
import type { fastmailSession } from "../fastmail.ts";
import { calendarDecider } from "../google-calendar.ts";
import { imageDecider } from "../image.ts";
import type { runRecord } from "./run-record.ts";
import { kisDecider } from "../kis.ts";
import type { judgeSession } from "../judge.ts";
import { deviceDecider, phoneDecider, type phoneSession } from "../phone.ts";
import type { skillApprovals } from "../skill-tools.ts";

type Session = {
  runs: { current?: ReturnType<typeof runRecord> };
  approver: ReturnType<typeof judgeSession>;
  requests: Decider;
  browser: ReturnType<typeof browserSession>;
  fastmail: ReturnType<typeof fastmailSession>;
  phone?: ReturnType<typeof phoneSession>;
};

// The static table claims whatever is left, so it comes last.
export function families(
  session: Session,
  skills: ReturnType<typeof skillApprovals>,
  root?: string,
  persona?: string,
): Decider[] {
  return [
    skills.decider(session.approver),
    browserDecider(session.browser),
    calendarDecider(root, persona),
    session.fastmail,
    kisDecider(root, persona),
    imageDecider(session.runs.current),
    phoneDecider(session),
    deviceDecider(session),
    session.requests,
    staticTable,
  ];
}
