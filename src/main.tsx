import React from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { ErrorBoundary } from "./ErrorBoundary";
import { ComponentCatalog } from "./ComponentCatalog";
import { fixtureEnabled } from "./fixture";
import "./styles.css";
import "katex/dist/katex.min.css";

const showCatalog =
  fixtureEnabled && new URLSearchParams(location.search).has("catalog");

function preventExternalFileDrop(event: DragEvent) {
  if (event.dataTransfer?.types.includes("Files")) event.preventDefault();
}

window.addEventListener("dragover", preventExternalFileDrop);
window.addEventListener("drop", preventExternalFileDrop);

createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <ErrorBoundary>
      {showCatalog ? <ComponentCatalog /> : <App />}
    </ErrorBoundary>
  </React.StrictMode>,
);
