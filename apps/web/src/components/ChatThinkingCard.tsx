import type { RefObject } from "react";
import { useEffect, useState } from "react";
import type { IntakeProgressItem } from "../state/store";

export interface ChatThinkingCardProps {
  roleLabel: string;
  busyLabel: string;
  progressLogs: ReadonlyArray<IntakeProgressItem>;
  liveRailRef: RefObject<HTMLUListElement | null>;
}

function formatElapsedTimer(seconds: number): string {
  if (seconds < 60) {
    return `${String(seconds).padStart(2, "0")}s`;
  }
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

function resolveLiveThinkingTitle(params: {
  roleLabel: string;
  busyLabel: string;
  progressLogs: ReadonlyArray<IntakeProgressItem>;
  elapsedSec: number;
}): string {
  const { roleLabel, busyLabel, progressLogs, elapsedSec } = params;
  const lastStep = progressLogs[progressLogs.length - 1];
  const isResolver = roleLabel === "讨论助手";

  if (!lastStep) {
    if (elapsedSec >= 8) {
      return isResolver ? "正在深度推演上下文与裁决选项…" : "正在深度推演边界与执行契约…";
    }
    return busyLabel;
  }
  if (lastStep.kind === "draft_updated") {
    return isResolver ? "已同步讨论建议，正在整理回复…" : "已同步右侧《产品方案》，正在整理回复…";
  }
  if (lastStep.kind === "tool") {
    return isResolver ? "正在核查任务产物与代码细节…" : "正在查阅环境与项目细节…";
  }
  return busyLabel;
}

export function KilnHearthThinkingIcon() {
  return (
    <svg className="kiln-hearth-svg" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path
        className="kiln-hearth-arch"
        d="M6.2 19.5V11.4C6.2 8.2 8.8 5.6 12 5.6C15.2 5.6 17.8 8.2 17.8 11.4V19.5M4 19.5H20"
      />
      <path
        className="kiln-hearth-flame-outer"
        d="M12 8.8C12 8.8 15.1 12.1 15.1 14.6C15.1 16.3 13.7 17.6 12 17.6C10.3 17.6 8.9 16.3 8.9 14.6C8.9 12.1 12 8.8 12 8.8Z"
      />
      <path
        className="kiln-hearth-flame-core"
        d="M12 11.4C12 11.4 13.7 13.4 13.7 14.9C13.7 15.8 12.9 16.6 12 16.6C11.1 16.6 10.3 15.8 10.3 14.9C10.3 13.4 12 11.4 12 11.4Z"
      />
      <circle className="kiln-hearth-spark" cx="12" cy="8.2" r="1.05" />
    </svg>
  );
}

export function ChatThinkingCard({
  roleLabel,
  busyLabel,
  progressLogs,
  liveRailRef,
}: ChatThinkingCardProps) {
  const [elapsedSec, setElapsedSec] = useState(0);

  useEffect(() => {
    setElapsedSec(0);
    const id = setInterval(() => {
      setElapsedSec((prev) => prev + 1);
    }, 1000);
    return () => clearInterval(id);
  }, []);

  const hasLogs = progressLogs.length > 0;
  const headerTitle = resolveLiveThinkingTitle({
    roleLabel,
    busyLabel,
    progressLogs,
    elapsedSec,
  });

  return (
    <div className="msg msg-thinking" role="status" aria-live="polite">
      <div className="msg-head">
        <div className="msg-head-l">
          <span className="msg-role-dot is-busy" aria-hidden="true" />
          <span className="msg-who">{roleLabel}</span>
        </div>
      </div>
      <div className={`worklog is-live ${hasLogs ? "is-hearth-expanded" : "is-hearth-compact"}`}>
        <div className="worklog-live-head">
          <span className="worklog-live-title-wrap">
            <KilnHearthThinkingIcon />
            <span className="worklog-live-title">{headerTitle}</span>
          </span>
          <span className="worklog-live-meta mono">
            {hasLogs ? (
              <span className="worklog-toggle-r mono">{progressLogs.length} 步</span>
            ) : null}
            <span className="worklog-live-timer" data-thinking-timer="true">
              {formatElapsedTimer(elapsedSec)}
            </span>
          </span>
        </div>

        {hasLogs ? (
          <ul className="worklog-rail" aria-label="立项探索进度" ref={liveRailRef}>
            {progressLogs.map((step, idx) => {
              const isLast = idx === progressLogs.length - 1;
              const statusCls =
                step.kind === "draft_updated"
                  ? "is-ok"
                  : isLast
                    ? "is-active"
                    : "is-neutral is-settled";
              return (
                <li key={`${step.at}-${idx}`} className={`worklog-item ${statusCls}`}>
                  <span className="worklog-node" aria-hidden="true" />
                  <div className="worklog-body">
                    <div className="worklog-row">
                      <span className="worklog-detail mono" title={step.text}>
                        {step.text}
                      </span>
                    </div>
                  </div>
                </li>
              );
            })}
          </ul>
        ) : null}
      </div>
    </div>
  );
}
