import { useEffect, useState, type ReactNode } from "react";

export interface LedgerFoldProps {
  foldId: string;
  title: ReactNode;
  rightMeta?: ReactNode;
  defaultOpen?: boolean;
  forceOpen?: boolean;
  children: ReactNode;
}

export function LedgerFold({
  foldId,
  title,
  rightMeta,
  defaultOpen = false,
  forceOpen,
  children,
}: LedgerFoldProps) {
  const [isOpen, setIsOpen] = useState(Boolean(defaultOpen || forceOpen));

  useEffect(() => {
    if (forceOpen) setIsOpen(true);
  }, [forceOpen]);

  return (
    <details className="ledger-doc-fold" data-doc-fold={foldId} open={isOpen}>
      <summary
        className="ledger-doc-summary"
        onClick={(e) => {
          e.preventDefault();
          setIsOpen((prev) => !prev);
        }}
      >
        <span className="ledger-doc-title">{title}</span>
        <span className="mono ledger-fold-hint">
          {rightMeta ? <span>{rightMeta}</span> : <span>{isOpen ? "收起正文" : "展开阅读"}</span>}
          <span className="ledger-fold-chevron" aria-hidden="true">
            {isOpen ? "▴" : "▾"}
          </span>
        </span>
      </summary>
      {children}
    </details>
  );
}
