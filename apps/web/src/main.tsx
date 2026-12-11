import { createRoot } from "react-dom/client";
import "./styles/tokens.css";
import "./styles/layout.css";
import "./styles/chat-thinking.css";
import "./styles/detail-flow-rail.css";
import "./styles/detail-flow-dock.css";
import "./styles/detail-ledger.css";
import "./styles/detail-stage-ledger.css";
import "./styles/detail-sections-v7.css";
import "./styles/detail-archive-tail-v7.css";
import "./styles/usage-ledger-v7.css";
import "./styles/v010-orchestration.css";
import "./styles/workflow-v7.css";
import "./styles/board-v7.css";
import "./styles/views-v7.css";
import "./styles/background-pause.css";
import { App } from "./app";
import { applyThemeToDocument, readStoredThemePreference } from "./state/theme";

applyThemeToDocument(readStoredThemePreference());
if (typeof navigator !== "undefined" && navigator.userAgent.includes("KilnDesktop/mac")) {
  document.documentElement.classList.add("is-mac-desktop");
}

const root = document.getElementById("app");
if (root) {
  createRoot(root).render(<App />);
}
