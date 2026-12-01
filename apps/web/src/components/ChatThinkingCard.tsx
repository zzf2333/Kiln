import type { RefObject } from "react";
import { useEffect, useId, useState } from "react";
import type { IntakeProgressItem } from "../state/store";

export interface ChatThinkingCardProps {
  roleLabel: string;
  busyLabel: string;
  progressLogs: ReadonlyArray<IntakeProgressItem>;
  liveRailRef: RefObject<HTMLUListElement | null>;
}

function formatElapsedParts(seconds: number): { num: string; unit: string } {
  if (seconds < 60) {
    return { num: String(seconds).padStart(2, "0"), unit: "s" };
  }
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  return {
    num: `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`,
    unit: "",
  };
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

  if (!lastStep || lastStep.kind === "thinking") {
    if (elapsedSec >= 20) {
      return isResolver ? "正在收敛裁决方案与风险对比…" : "正在组织定稿结构与验收条件…";
    }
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
  const gradId = useId();
  return (
    <svg className="kiln-hearth-svg" viewBox="2.5 2.5 19 19" fill="none" aria-hidden="true">
      <defs>
        <linearGradient
          id={gradId}
          x1="12"
          y1="6.5"
          x2="12"
          y2="19.5"
          gradientUnits="userSpaceOnUse"
        >
          <stop offset="0%" stopColor="#fbbf24" />
          <stop offset="55%" stopColor="#ea6a1a" />
          <stop offset="100%" stopColor="#9a3412" />
        </linearGradient>
      </defs>
      <path
        className="kiln-hearth-glow"
        d="M5.2 19.8V11.2C5.2 7.4 8.25 4.4 12 4.4C15.75 4.4 18.8 7.4 18.8 11.2V19.8H5.2Z"
      />
      <path
        className="kiln-hearth-arch"
        d="M5.2 19.8V11.2C5.2 7.4 8.25 4.4 12 4.4C15.75 4.4 18.8 7.4 18.8 11.2V19.8M3.4 19.8H20.6"
      />
      <path
        className="kiln-hearth-flame-outer"
        fill={`url(#${gradId})`}
        d="M12.1 6.8C12.1 6.8 16.3 10.6 16.3 14.3C16.3 16.9 14.4 18.8 12 18.8C9.6 18.8 7.7 16.9 7.7 14.3C7.7 12.1 9.1 10.2 10.1 9.2C9.9 10.4 10.6 11.2 11.1 11.4C10.7 9.5 12.1 6.8 12.1 6.8Z"
      />
      <path
        className="kiln-hearth-flame-mid"
        d="M12 10.1C12 10.1 14.6 12.7 14.6 15C14.6 16.6 13.4 17.8 12 17.8C10.6 17.8 9.4 16.6 9.4 15C9.4 12.7 12 10.1 12 10.1Z"
      />
      <path
        className="kiln-hearth-flame-core"
        d="M12 13.1C12 13.1 13.4 14.6 13.4 15.9C13.4 16.8 12.8 17.4 12 17.4C11.2 17.4 10.6 16.8 10.6 15.9C10.6 14.6 12 13.1 12 13.1Z"
      />
      <circle className="kiln-hearth-spark" cx="12" cy="7.6" r="0.95" />
    </svg>
  );
}

export function KilnStepFlameIcon() {
  return (
    <svg className="kiln-step-flame-svg" viewBox="0 0 14 14" fill="none" aria-hidden="true">
      <path
        className="kiln-step-flame-outer"
        d="M7.2 1.2C7.2 1.2 11.3 4.9 11.3 8.4C11.3 10.8 9.4 12.6 7 12.6C4.6 12.6 2.7 10.8 2.7 8.4C2.7 6.3 4 4.6 5 3.6C4.9 4.8 5.6 5.6 6.1 5.8C5.7 3.9 7.2 1.2 7.2 1.2Z"
      />
      <path
        className="kiln-step-flame-core"
        d="M7 6.2C7 6.2 9.1 8.2 9.1 9.8C9.1 11 8.2 11.8 7 11.8C5.8 11.8 4.9 11 4.9 9.8C4.9 8.2 7 6.2 7 6.2Z"
      />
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
  const lastStep = progressLogs[progressLogs.length - 1];
  const headerHasHeat = !hasLogs || lastStep?.kind === "draft_updated";
  const headerTitle = resolveLiveThinkingTitle({
    roleLabel,
    busyLabel,
    progressLogs,
    elapsedSec,
  });
  const timerParts = formatElapsedParts(elapsedSec);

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
            <span className={`worklog-live-title ${headerHasHeat ? "is-heat-text" : ""}`}>
              {headerTitle}
            </span>
          </span>
          <span className="worklog-live-meta">
            {hasLogs ? (
              <>
                <span className="worklog-toggle-r worklog-meta-steps">
                  <span className="worklog-meta-num">{progressLogs.length}</span>{" "}
                  <span className="worklog-meta-unit">步</span>
                </span>
                <span className="worklog-meta-sep" aria-hidden="true" />
              </>
            ) : null}
            <span className="worklog-live-timer" data-thinking-timer="true">
              <span className="worklog-meta-num">{timerParts.num}</span>
              {timerParts.unit ? (
                <span className="worklog-meta-unit">{timerParts.unit}</span>
              ) : null}
            </span>
          </span>
        </div>

        {hasLogs ? (
          <ul className="worklog-rail" aria-label="立项探索进度" ref={liveRailRef}>
            {progressLogs.map((step, idx) => {
              const isLast = idx === progressLogs.length - 1;
              const isActive = isLast && step.kind !== "draft_updated";
              const statusCls =
                step.kind === "draft_updated"
                  ? "is-ok"
                  : isActive
                    ? "is-active"
                    : "is-neutral is-settled";
              return (
                <li key={`${step.at}-${idx}`} className={`worklog-item ${statusCls}`}>
                  {isActive ? (
                    <KilnStepFlameIcon />
                  ) : (
                    <span className="worklog-node" aria-hidden="true" />
                  )}
                  <div className="worklog-body">
                    <div className="worklog-row">
                      <span
                        className={`worklog-detail mono ${isActive ? "is-heat-text" : ""}`}
                        title={step.text}
                      >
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
