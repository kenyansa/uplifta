import "./styles.css";
import "./install.ts";
import { ToastProvider } from "@uplifta/ui";
import { StrictMode, useEffect, useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter } from "react-router";
import { App } from "./app.tsx";
import { FieldProvider } from "./field.tsx";
import { TEXTS, TextContext, isLanguage, type Language } from "./text.ts";

/** Not about any person, so it may be kept in the open. */
const LANGUAGE = "uplifta.language";
function firstLanguage(): Language {
  const kept = localStorage.getItem(LANGUAGE);
  if (isLanguage(kept)) return kept;
  return navigator.language.startsWith("sw") ? "sw" : "en";
}

function Root() {
  const [language, setLanguage] = useState(firstLanguage);
  useEffect(() => {
    document.documentElement.lang = language;
  }, [language]);
  const words = useMemo(() => ({ text: TEXTS[language], language }), [language]);
  return (
    <TextContext value={words}>
      <ToastProvider dismissLabel="OK">
        <BrowserRouter>
          <FieldProvider>
            <App
              onChoose={(chosen) => {
                localStorage.setItem(LANGUAGE, chosen);
                setLanguage(chosen);
              }}
            />
          </FieldProvider>
        </BrowserRouter>
      </ToastProvider>
    </TextContext>
  );
}

const root = document.getElementById("root");
if (root === null) throw new Error("the page has no #root");
createRoot(root).render(
  <StrictMode>
    <Root />
  </StrictMode>,
);

// Only the built app has one: it would serve old files while developing.
if (import.meta.env.PROD) {
  window.addEventListener("load", () => {
    void navigator.serviceWorker.register("/sw.js");
  });
}
