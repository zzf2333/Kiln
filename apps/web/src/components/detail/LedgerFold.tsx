import { useEffect, useState, type ReactNode } from "react";

export interface LedgerFoldProps {
  foldId: string;
  title: ReactNode;
  rightMeta?: ReactNode;
  defaultOpen?: boolean;
  forceOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  children: ReactNode;
}

export function LedgerFold({
  foldId,
  title,
  rightMeta,
  defaultOpen = false,
  forceOpen,
  onOpenChange,
  children,
}: LedgerFoldProps) {
  const [isOpen, setIsOpen] = useState(Boolean(defaultOpen || forceOpen));

  useEffect(() => {
    if (forceOpen) {
      setIsOpen(true);
      onOpenChange?.(true);
    }
  }, [forceOpen]);

  return (
    <details className="ledger-doc-fold" data-doc-fold={foldId} open={isOpen}>
      <summary
        className="ledger-doc-summary"
        onClick={(e) => {
          e.preventDefault();
          setIsOpen((prev) => {
            const next = !prev;
            onOpenChange?.(next);
            return next;
          });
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
