import type { WorkflowNodeBinding } from "@kiln/protocol/web";
import type { ProviderRuntimeStatus } from "../../api/types";
import { ProviderAvatar } from "../ProviderAvatar";

export function formatStepNum(num: number): string {
  return String(num).padStart(2, "0");
}

export function WorkflowBindingChip({
  binding,
  fallbackText,
  statusByProvider,
}: {
  binding: WorkflowNodeBinding | undefined;
  fallbackText: string;
  statusByProvider: Map<string, ProviderRuntimeStatus>;
}) {
  if (!binding) {
    return <span className="wf-v7-node-empty mono">{fallbackText}</span>;
  }
  const provLabel = statusByProvider.get(binding.provider)?.label ?? binding.provider;
  const provStatus = statusByProvider.get(binding.provider)?.status;
  const bindingBlocked = provStatus === "unavailable" || provStatus === "auth_required";
  return (
    <span className="wf-binding-bar wf-binding-card wf-v7-binding">
      <span className="wf-binding-top">
        <ProviderAvatar providerId={binding.provider} />
        <span className="wf-node-prov">{provLabel}</span>
        <span className="sp" />
        {bindingBlocked ? (
          <span className="chip chip-bad" data-binding-unavailable={binding.provider}>
            {provStatus === "auth_required" ? "不可派发（需登录）" : "不可派发（未就绪）"}
          </span>
        ) : null}
        {binding.effort ? <span className="wf-effort">{binding.effort}</span> : null}
      </span>
      <span className="mono wf-node-model" title={binding.model}>
        {binding.model}
      </span>
    </span>
  );
}
