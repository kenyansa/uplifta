import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { UiKit } from "./ui-kit.tsx";

const root = document.getElementById("root");
if (root === null) throw new Error("#root is missing");
createRoot(root).render(
  <StrictMode>
    <UiKit />
  </StrictMode>,
);
