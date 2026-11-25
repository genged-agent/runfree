// The VM backend's headless denial count (plan WP6.5): from the event log,
// with the host stamp cut first, and never a count from a cut reply.

import { APPROVAL_HEADLESS_DENIED_EVENT_PREFIX } from "@runfree/runtime-contracts/write-approvals";
import { describe, expect, test } from "vitest";

import type { RuntimeContext } from "../runtime/types.ts";
import type { ProjectdReply } from "./projectd/client.ts";
import { vmCountHeadlessDenials } from "./vm-session-backend.ts";

const SESSION = "rf-20261125-abc123";
const context = {} as RuntimeContext;
const event = (sessionId: string) => `2026-11-25T10:00:01.000Z ${APPROVAL_HEADLESS_DENIED_EVENT_PREFIX}${JSON.stringify({ v: 1, sessionId })}`;

function deps(reply: ProjectdReply | Error, present = true) {
  const calls: Array<Record<string, unknown>> = [];
  const projects: unknown[] = [];
  return {
    calls,
    projects,
    deps: {
      lifecycle: {
        credentials: (project?: unknown) => {
          projects.push(project);
          return {
            daemonPresent: () => present,
            call: (request: Record<string, unknown>) => {
              calls.push(request);
              if (reply instanceof Error) throw reply;
              return reply;
            },
          };
        },
      },
    } as never,
  };
}

describe("vmCountHeadlessDenials", () => {
  test("counts this session's events, after the stamp; other sessions and mid-line text do not count", () => {
    const d = deps({ ok: true, complete: true, lines: [event(SESSION), event("rf-20261125-other1"), `2026-11-25T10:00:02.000Z noise ${APPROVAL_HEADLESS_DENIED_EVENT_PREFIX}{}`, event(SESSION)] });
    expect(vmCountHeadlessDenials(d.deps, context, "2026-11-25T09:59:00.000Z", SESSION)).toBe(2);
    expect(d.calls[0]).toMatchObject({ op: "logs", since: "2026-11-25T09:59:00.000Z" });
  });

  test("reads the run's own project daemon: the transport is bound to the run's context, not the process's ambient project", () => {
    // A headless run counts after its session, outside any admin state; an
    // unbound transport finds the daemon of the CLI's package root, not the run's.
    const d = deps({ ok: true, complete: true, lines: [event(SESSION)] });
    expect(vmCountHeadlessDenials(d.deps, context, "2026-11-25T09:59:00.000Z", SESSION)).toBe(1);
    expect(d.projects).toEqual([context]);
  });

  test("unreadable, malformed, or at the query bound: null (unverified), never 0", () => {
    expect(vmCountHeadlessDenials(deps({ ok: true, lines: [] }, false).deps, context, "x", SESSION)).toBeNull();
    expect(vmCountHeadlessDenials(deps(new Error("cut")).deps, context, "x", SESSION)).toBeNull();
    expect(vmCountHeadlessDenials(deps({ ok: true, lines: [1] }).deps, context, "x", SESSION)).toBeNull();
    expect(vmCountHeadlessDenials(deps({ ok: true, complete: true, lines: Array.from({ length: 5_000 }, () => "2026-11-25T10:00:00.000Z x") }).deps, context, "x", SESSION)).toBeNull();
    // The event log rotated past the run's start (the daemon says so): no count.
    expect(vmCountHeadlessDenials(deps({ ok: true, complete: false, lines: [event(SESSION)] }).deps, context, "x", SESSION)).toBeNull();
    expect(vmCountHeadlessDenials(deps({ ok: true, lines: [event(SESSION)] }).deps, context, "x", SESSION)).toBeNull();
  });
});
