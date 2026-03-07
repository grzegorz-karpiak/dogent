import { parseBacklog } from "../parsers/backlog.js";
import type {
  PlanDocumentStatus,
} from "../parsers/plan.js";
import type { RoadmapStatus } from "../parsers/roadmap.js";

export type BacklogTaskStatusName = "todo" | "in-progress" | "blocked" | "done";

interface SplitText {
  lines: string[];
  finalNewline: boolean;
}

const METADATA_LINE =
  /^(Task|Status|ApprovedAt|ApprovedHash|CompletedAt): (.*)$/;

const TASK_STATUS_TOKEN: Readonly<Record<BacklogTaskStatusName, string>> = {
  todo: " ",
  "in-progress": "~",
  blocked: "!",
  done: "x",
};

function splitLines(source: string): SplitText {
  const normalized = source.replace(/\r\n/g, "\n");
  const finalNewline = normalized.endsWith("\n");
  const body = finalNewline ? normalized.slice(0, -1) : normalized;
  return { lines: body.split("\n"), finalNewline };
}

function joinLines(lines: readonly string[], finalNewline: boolean): string {
  return `${lines.join("\n")}${finalNewline ? "\n" : ""}`;
}

interface PlanEdit {
  status: PlanDocumentStatus;
  approved:
    | { kind: "keep" }
    | { kind: "remove" }
    | { kind: "set"; approvedAt: string; approvedHash: string };
  completedAt:
    | { kind: "keep" }
    | { kind: "remove" }
    | { kind: "set"; completedAt: string };
}

function firstSectionIndex(lines: readonly string[]): number {
  const index = lines.findIndex((line) => line.startsWith("## "));
  return index === -1 ? lines.length : index;
}

function editPlanMetadata(source: string, edit: PlanEdit): string {
  const { lines, finalNewline } = splitLines(source);
  const sectionStart = firstSectionIndex(lines);
  const metadataIndex = (key: string): number[] => {
    const matches: number[] = [];
    for (let index = 0; index < sectionStart; index += 1) {
      const match = METADATA_LINE.exec(lines[index]);
      if (match !== null && match[1] === key) matches.push(index);
    }
    return matches;
  };

  const taskLines = metadataIndex("Task");
  const statusLines = metadataIndex("Status");
  if (taskLines.length !== 1 || statusLines.length !== 1) {
    throw new Error("serializer requires a structurally valid PLAN preamble");
  }

  lines[statusLines[0]] = `Status: ${edit.status}`;

  const removeKeys = new Set<string>();
  if (edit.approved.kind === "remove") {
    removeKeys.add("ApprovedAt");
    removeKeys.add("ApprovedHash");
  } else if (edit.approved.kind === "set") {
    removeKeys.add("ApprovedAt");
    removeKeys.add("ApprovedHash");
  }
  if (edit.completedAt.kind === "remove" || edit.completedAt.kind === "set") {
    removeKeys.add("CompletedAt");
  }

  let current = lines.filter((line, index) => {
    if (index >= sectionStart) return true;
    const match = METADATA_LINE.exec(line);
    return match === null || !removeKeys.has(match[1]);
  });

  const insertLines: string[] = [];
  if (edit.approved.kind === "set") {
    insertLines.push(`ApprovedAt: ${edit.approved.approvedAt}`);
    insertLines.push(`ApprovedHash: ${edit.approved.approvedHash}`);
  }
  if (edit.completedAt.kind === "set") {
    insertLines.push(`CompletedAt: ${edit.completedAt.completedAt}`);
  }

  if (insertLines.length > 0) {
    const currentSectionStart = firstSectionIndex(current);
    let lastMetadata = -1;
    for (let index = 0; index < currentSectionStart; index += 1) {
      if (METADATA_LINE.test(current[index])) lastMetadata = index;
    }
    if (lastMetadata === -1) {
      throw new Error("serializer requires PLAN metadata lines");
    }
    current = [
      ...current.slice(0, lastMetadata + 1),
      ...insertLines,
      ...current.slice(lastMetadata + 1),
    ];
  }

  return joinLines(current, finalNewline);
}

/**
 * Adds approved status, ApprovedAt and ApprovedHash to an active draft PLAN.
 * All section bytes and unrelated preamble lines are preserved; CRLF is
 * normalized to LF (spec §7.3, §9.1).
 */
export function serializeApprovedPlan(
  source: string,
  approval: { approvedAt: string; approvedHash: string },
): string {
  return editPlanMetadata(source, {
    status: "approved",
    approved: { kind: "set", ...approval },
    completedAt: { kind: "remove" },
  });
}

/** Switches an approved PLAN to in-progress without changing its approval metadata. */
export function serializeInProgressPlan(source: string): string {
  return editPlanMetadata(source, {
    status: "in-progress",
    approved: { kind: "keep" },
    completedAt: { kind: "remove" },
  });
}

/** Resets a PLAN to draft and removes all approval/completion metadata. */
export function serializeRevisedPlan(source: string): string {
  return editPlanMetadata(source, {
    status: "draft",
    approved: { kind: "remove" },
    completedAt: { kind: "remove" },
  });
}

/** Creates archived PLAN text with status done and CompletedAt. */
export function serializeArchivedPlan(
  source: string,
  completion: { completedAt: string },
): string {
  return editPlanMetadata(source, {
    status: "done",
    approved: { kind: "keep" },
    completedAt: { kind: "set", completedAt: completion.completedAt },
  });
}

/**
 * Rewrites the checkbox token of one BACKLOG task while preserving every other
 * line and byte; CRLF is normalized to LF.
 */
export function serializeBacklogTaskStatus(
  source: string,
  taskId: string,
  status: BacklogTaskStatusName,
): string {
  const parsed = parseBacklog(source);
  if (parsed.backlog === null) {
    throw new Error("serializer requires a structurally valid BACKLOG");
  }
  const task = parsed.backlog.tasks.find((item) => item.id === taskId);
  if (task === undefined) {
    throw new Error(`task '${taskId}' is not present in the BACKLOG`);
  }
  const { lines, finalNewline } = splitLines(source);
  const index = task.line - 1;
  const line = lines[index];
  const match = /^( {0,3}- \[)([^\]])?(\] )/.exec(line);
  if (match === null) {
    throw new Error(`task line for '${taskId}' is malformed`);
  }
  lines[index] = `${match[1]}${TASK_STATUS_TOKEN[status]}${match[3]}${line.slice(match[0].length)}`;
  return joinLines(lines, finalNewline);
}

/**
 * Rewrites the `Status:` line of each named ROADMAP stage while preserving all
 * other content; CRLF is normalized to LF. The caller has already parsed the
 * ROADMAP, so every requested stage must exist with exactly one Status line.
 */
export function serializeRoadmapStageStatus(
  source: string,
  changes: ReadonlyMap<string, RoadmapStatus>,
): string {
  const { lines, finalNewline } = splitLines(source);
  const remaining = new Map(changes);
  let current: string | null = null;
  for (let index = 0; index < lines.length; index += 1) {
    const heading = /^##[ \t]+([A-Za-z][A-Za-z0-9_-]*)[ \t]+—[ \t]/.exec(
      lines[index],
    );
    if (heading !== null) {
      current = heading[1];
      continue;
    }
    if (current === null || !remaining.has(current)) continue;
    const status = /^(Status:[ \t]*)(.*)$/.exec(lines[index]);
    if (status === null) continue;
    lines[index] = `${status[1]}${remaining.get(current)}`;
    remaining.delete(current);
  }
  if (remaining.size > 0) {
    throw new Error(
      `stage(s) without a Status line: ${[...remaining.keys()].join(", ")}`,
    );
  }
  return joinLines(lines, finalNewline);
}

/**
 * Writes the empty BACKLOG starter for a stage transition: `Stage: <ID>` for a
 * successor or the terminal `Stage: complete` sentinel.
 */
export function serializeBacklogStageStarter(stageId: string | null): string {
  return `# Backlog\n\nStage: ${stageId ?? "complete"}\n`;
}
