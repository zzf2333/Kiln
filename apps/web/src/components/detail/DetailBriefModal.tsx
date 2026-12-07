import { Dialog } from "radix-ui";
import { CloseIcon } from "../Icons";
import { MarkdownContent } from "../MarkdownContent";

export interface DetailBriefModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  markdown: string;
}

export function DetailBriefModal({ open, onOpenChange, markdown }: DetailBriefModalProps) {
  if (!open) return null;
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay
          className="palette-mask open"
          onClick={(e) => {
            if (e.target === e.currentTarget) onOpenChange(false);
          }}
        >
          <Dialog.Content
            className="modal-card modal-card-wide"
            aria-describedby={undefined}
            onEscapeKeyDown={(e) => {
              e.preventDefault();
              onOpenChange(false);
            }}
          >
            <div className="modal-head">
              <Dialog.Title>立项方案原文（BRIEF.md）</Dialog.Title>
              <button
                type="button"
                className="icon-btn"
                aria-label="关闭 BRIEF 弹窗"
                onClick={() => onOpenChange(false)}
              >
                <CloseIcon />
              </button>
            </div>
            <div className="modal-body">
              <MarkdownContent text={markdown} />
            </div>
          </Dialog.Content>
        </Dialog.Overlay>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
