import "./styles.css";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ToastProvider } from "@uplifta/ui";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter } from "react-router";
import { App } from "./app.tsx";
import { isUnclear } from "./errors.ts";
import { SessionProvider } from "./session.tsx";

const queries = new QueryClient({
  defaultOptions: {
    queries: {
      // A clear no stays a no; asking again helps only when nobody answered.
      retry: (failures, error) => failures < 2 && isUnclear(error),
    },
  },
});

const root = document.getElementById("root");
if (root === null) throw new Error("the page has no #root");
createRoot(root).render(
  <StrictMode>
    <QueryClientProvider client={queries}>
      <SessionProvider>
        <ToastProvider dismissLabel="Dismiss">
          <BrowserRouter>
            <App />
          </BrowserRouter>
        </ToastProvider>
      </SessionProvider>
    </QueryClientProvider>
  </StrictMode>,
);
