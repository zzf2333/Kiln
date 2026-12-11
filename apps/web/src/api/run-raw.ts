import type { TaskRunRawResponse } from "./types";

export async function fetchTaskRunRaw(
  taskId: string,
  dirName: string,
): Promise<TaskRunRawResponse> {
  const url = `/api/tasks/${encodeURIComponent(taskId)}/runs/${encodeURIComponent(dirName)}`;
  const res = await fetch(url, { credentials: "same-origin" });
  if (!res.ok) {
    throw new Error(`加载原始运行轨迹失败 (${res.status})`);
  }
  return (await res.json()) as TaskRunRawResponse;
}

export async function resolveHandoffClipboardText(params: {
  taskId: string;
  title: string;
  space: string;
  track: string;
  contractVersion: number;
  goal: string;
  acceptCmd: string;
  brief: string;
  selectedRun?: { dirName: string; handoff: string | null; hasHandoff?: boolean } | null;
}): Promise<string> {
  let handoffText = params.selectedRun?.handoff ?? null;
  if (!handoffText && params.selectedRun?.hasHandoff) {
    try {
      const raw = await fetchTaskRunRaw(params.taskId, params.selectedRun.dirName);
      handoffText = raw.handoff;
    } catch {
      handoffText = null;
    }
  }
  return [
    `# ${params.taskId}: ${params.title}`,
    `space: ${params.space} | track: ${params.track} | contract_version: v${params.contractVersion}`,
    `goal: ${params.goal}`,
    `accept_cmd: ${params.acceptCmd}`,
    handoffText ?? params.brief,
  ]
    .filter(Boolean)
    .join("\n\n");
}

export function downloadMarkdownText(filename: string, content: string): boolean {
  if (
    typeof document === "undefined" ||
    typeof Blob === "undefined" ||
    typeof URL === "undefined" ||
    typeof URL.createObjectURL !== "function"
  ) {
    return false;
  }
  const blob = new Blob([content], { type: "text/markdown;charset=utf-8" });
  const objectUrl = URL.createObjectURL(blob);
  try {
    const a = document.createElement("a");
    a.href = objectUrl;
    a.download = filename;
    a.style.display = "none";
    document.body.appendChild(a);
    a.click();
    a.remove();
    return true;
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}
