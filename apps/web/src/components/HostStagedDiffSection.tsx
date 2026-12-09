import { Fragment, useEffect, useId, useMemo, useState, type ReactNode } from "react";
import type { HostStagedDiffEntry, TaskDetailResponse } from "../api/types";
import { useKilnStore } from "../state/store";
import { ChevronRightIcon } from "./Icons";

const AUTO_EXPAND_ALL_MAX_FILES = 3;
const FILTER_TOOLBAR_MIN_FILES = 4;

type BulkExpandMode = "auto" | "all-open" | "all-closed";
type DiffKindFilter = "all" | "mod" | "add";

interface IndexedStagedDiffItem {
  entry: HostStagedDiffEntry;
  index: number;
  fileKey: string;
}

function formatStagedBytes(bytes: number | undefined): string | null {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes < 0) return null;
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function countDiffChanges(diff: string): { added: number; removed: number } | null {
  let added = 0;
  let removed = 0;
  for (const line of diff.split("\n")) {
    if (
      line.startsWith("+++") ||
      line.startsWith("---") ||
      line.startsWith("@@") ||
      line.startsWith("diff ") ||
      line.startsWith("index ")
    ) {
      continue;
    }
    if (line.startsWith("+")) {
      added += 1;
    } else if (line.startsWith("-")) {
      removed += 1;
    }
  }
  if (added === 0 && removed === 0) return null;
  return { added, removed };
}

function renderHighlightedDiff(diff: string): ReactNode {
  const lines = diff.split("\n");
  return lines.map((line, idx) => {
    const cls =
      line.startsWith("diff ") ||
      line.startsWith("index ") ||
      line.startsWith("+++") ||
      line.startsWith("---")
        ? "tok-meta"
        : line.startsWith("@@")
          ? "tok-hunk"
          : line.startsWith("+")
            ? "tok-add"
            : line.startsWith("-")
              ? "tok-del"
              : null;
    const trailing = idx < lines.length - 1 ? "\n" : "";
    if (!cls) {
      return (
        <Fragment key={idx}>
          {line}
          {trailing}
        </Fragment>
      );
    }
    return (
      <Fragment key={idx}>
        <span className={`staged-diff-line ${cls}`}>{line}</span>
        {trailing}
      </Fragment>
    );
  });
}

export function HostStagedDiffSection({ detail }: { detail: TaskDetailResponse | undefined }) {
  const { store } = useKilnStore();
  const baseId = useId();
  const taskId = detail?.card.id ?? "";

  const [bulkMode, setBulkMode] = useState<BulkExpandMode>("auto");
  const [expandedOverrides, setExpandedOverrides] = useState<Record<string, boolean>>({});
  const [rawDiffMap, setRawDiffMap] = useState<Record<string, boolean>>({});
  const [kindFilter, setKindFilter] = useState<DiffKindFilter>("all");
  const [searchQuery, setSearchQuery] = useState("");

  useEffect(() => {
    setBulkMode("auto");
    setExpandedOverrides({});
    setRawDiffMap({});
    setKindFilter("all");
    setSearchQuery("");
  }, [taskId]);

  const diffs = detail?.hostStagedDiffs;

  const indexedItems = useMemo<IndexedStagedDiffItem[]>(() => {
    if (!diffs || diffs.length === 0) return [];
    const counts = new Map<string, number>();
    for (const entry of diffs) {
      counts.set(entry.targetPath, (counts.get(entry.targetPath) ?? 0) + 1);
    }
    return diffs.map((entry, index) => ({
      entry,
      index,
      fileKey:
        (counts.get(entry.targetPath) ?? 0) === 1
          ? entry.targetPath
          : `${entry.targetPath}#${index}`,
    }));
  }, [diffs]);

  if (detail?.hostBackup?.status !== "staged_awaiting_approval" || !diffs || diffs.length === 0) {
    return null;
  }

  let modCount = 0;
  let addCount = 0;
  let totalBytes = 0;
  let hasByteSizes = false;
  for (const entry of diffs) {
    if (entry.existedBefore) modCount += 1;
    else addCount += 1;
    if (
      typeof entry.stagedBytes === "number" &&
      Number.isFinite(entry.stagedBytes) &&
      entry.stagedBytes >= 0
    ) {
      totalBytes += entry.stagedBytes;
      hasByteSizes = true;
    }
  }
  const totalSizeLabel = hasByteSizes && totalBytes > 0 ? formatStagedBytes(totalBytes) : null;

  const showToolbar = diffs.length >= FILTER_TOOLBAR_MIN_FILES;
  const normalizedQuery = showToolbar ? searchQuery.trim().toLowerCase() : "";
  const effectiveFilter: DiffKindFilter = showToolbar ? kindFilter : "all";
  const isFiltering = effectiveFilter !== "all" || normalizedQuery.length > 0;

  const visibleItems = indexedItems.filter(({ entry }) => {
    if (effectiveFilter === "mod" && !entry.existedBefore) return false;
    if (effectiveFilter === "add" && entry.existedBefore) return false;
    if (normalizedQuery.length > 0 && !entry.targetPath.toLowerCase().includes(normalizedQuery)) {
      return false;
    }
    return true;
  });

  const isItemOpen = (item: IndexedStagedDiffItem): boolean => {
    const override = expandedOverrides[item.fileKey];
    if (override !== undefined) return override;
    if (bulkMode === "all-open") return true;
    if (bulkMode === "all-closed") return false;
    return diffs.length <= AUTO_EXPAND_ALL_MAX_FILES || item.index === 0;
  };

  const allVisibleOpen = visibleItems.length > 0 && visibleItems.every(isItemOpen);

  return (
    <section className="staged-diffs" aria-label="待落盘暂存 Diff">
      <div className="staged-diffs-head">
        <div className="staged-diffs-title-group">
          <h4>待落盘暂存 Diff</h4>
          <span className="staged-diffs-count mono">{diffs.length} 个文件待写入</span>
          {diffs.length > 1 ? (
            <div className="staged-diffs-summary">
              {modCount > 0 ? (
                <span className="staged-tag is-mod mono">修改 {modCount}</span>
              ) : null}
              {addCount > 0 ? (
                <span className="staged-tag is-add mono">新增 {addCount}</span>
              ) : null}
              {totalSizeLabel ? (
                <span className="staged-tag is-size mono">共 {totalSizeLabel}</span>
              ) : null}
            </div>
          ) : null}
        </div>
        {diffs.length > 1 ? (
          <div className="staged-diffs-actions">
            <button
              type="button"
              className="btn btn-sm btn-ghost staged-head-btn"
              disabled={visibleItems.length === 0}
              onClick={() => {
                setBulkMode(allVisibleOpen ? "all-closed" : "all-open");
                setExpandedOverrides({});
              }}
            >
              {allVisibleOpen ? "全部收起" : "全部展开"}
            </button>
          </div>
        ) : null}
      </div>

      {showToolbar ? (
        <div className="staged-diffs-toolbar">
          {modCount > 0 && addCount > 0 ? (
            <div className="staged-filter-group" role="group" aria-label="按变更类型筛选">
              <button
                type="button"
                className={`staged-filter-pill mono ${kindFilter === "all" ? "is-active" : ""}`}
                aria-pressed={kindFilter === "all"}
                onClick={() => setKindFilter("all")}
              >
                全部 {diffs.length}
              </button>
              <button
                type="button"
                className={`staged-filter-pill mono ${kindFilter === "mod" ? "is-active" : ""}`}
                aria-pressed={kindFilter === "mod"}
                onClick={() => setKindFilter("mod")}
              >
                修改 {modCount}
              </button>
              <button
                type="button"
                className={`staged-filter-pill mono ${kindFilter === "add" ? "is-active" : ""}`}
                aria-pressed={kindFilter === "add"}
                onClick={() => setKindFilter("add")}
              >
                新增 {addCount}
              </button>
            </div>
          ) : null}
          <div className="staged-filter-search">
            <input
              type="search"
              className="staged-filter-input mono"
              aria-label="按文件路径筛选"
              placeholder="筛选文件路径…"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
            />
            {isFiltering ? (
              <span className="staged-filter-match mono">
                显示 {visibleItems.length}/{diffs.length}
              </span>
            ) : null}
          </div>
        </div>
      ) : null}

      <div className="staged-diffs-list">
        {visibleItems.length === 0 ? (
          <div className="staged-diffs-empty" role="status">
            <span>未匹配到符合条件的暂存文件</span>
            <button
              type="button"
              className="btn btn-sm btn-ghost staged-head-btn"
              onClick={() => {
                setKindFilter("all");
                setSearchQuery("");
              }}
            >
              清除筛选
            </button>
          </div>
        ) : (
          visibleItems.map((item) => {
            const { entry, index, fileKey } = item;
            const isExpanded = isItemOpen(item);
            const sizeLabel = formatStagedBytes(entry.stagedBytes);
            const changeCounts = countDiffChanges(entry.diff);
            const hasPlainPreview =
              typeof entry.stagedPreviewText === "string" && entry.stagedPreviewText.length > 0;
            const showDiff = !hasPlainPreview || rawDiffMap[fileKey] === true;
            const bodyId = `${baseId}-staged-body-${index}`;

            return (
              <div
                key={fileKey}
                className={`staged-diff-file ${isExpanded ? "is-open" : "is-collapsed"}`}
              >
                <div className="staged-diff-file-head">
                  <button
                    type="button"
                    className="staged-diff-toggle"
                    aria-expanded={isExpanded}
                    aria-controls={bodyId}
                    onClick={() =>
                      setExpandedOverrides((prev) => ({
                        ...prev,
                        [fileKey]: !isExpanded,
                      }))
                    }
                  >
                    <span
                      className={`staged-diff-chevron ${isExpanded ? "is-open" : ""}`}
                      aria-hidden="true"
                    >
                      <ChevronRightIcon />
                    </span>
                    <span className={`staged-tag ${entry.existedBefore ? "is-mod" : "is-add"}`}>
                      {entry.existedBefore ? "修改" : "新增"}
                    </span>
                    <span className="staged-diff-path mono" title={entry.targetPath}>
                      {entry.targetPath}
                    </span>
                  </button>
                  <div className="staged-diff-file-meta">
                    {changeCounts ? (
                      <span
                        className="staged-diff-stat mono"
                        aria-label={`新增 ${changeCounts.added} 行，删除 ${changeCounts.removed} 行`}
                      >
                        {changeCounts.added > 0 ? (
                          <span className="is-add">+{changeCounts.added}</span>
                        ) : null}
                        {changeCounts.removed > 0 ? (
                          <span className="is-del">-{changeCounts.removed}</span>
                        ) : null}
                      </span>
                    ) : null}
                    {sizeLabel ? (
                      <span className="staged-tag is-size mono">{sizeLabel}</span>
                    ) : null}
                    {entry.truncated ? (
                      <span className="staged-tag is-trunc">内容已截断</span>
                    ) : null}
                    {hasPlainPreview && isExpanded ? (
                      <button
                        type="button"
                        className="btn btn-sm btn-ghost staged-head-btn"
                        onClick={() =>
                          setRawDiffMap((prev) => ({
                            ...prev,
                            [fileKey]: !prev[fileKey],
                          }))
                        }
                      >
                        {showDiff ? "查看原文" : "查看 Diff"}
                      </button>
                    ) : null}
                    {entry.stagedLocalPath ? (
                      <button
                        type="button"
                        className="btn btn-sm btn-ghost staged-head-btn"
                        onClick={() => void store.revealLocalPath(entry.stagedLocalPath!)}
                      >
                        定位文件
                      </button>
                    ) : null}
                  </div>
                </div>
                {isExpanded ? (
                  <pre id={bodyId} className="mono staged-diff-pre">
                    {showDiff ? renderHighlightedDiff(entry.diff) : entry.stagedPreviewText}
                  </pre>
                ) : null}
              </div>
            );
          })
        )}
      </div>
    </section>
  );
}
