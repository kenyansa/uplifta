import { useState } from "react";
import { Navigate, Route, Routes } from "react-router";
import { useField } from "./field.tsx";
import { Header, Page } from "./parts.tsx";
import { ChoosePin, Locked, Welcome } from "./pages/door.tsx";
import { Home } from "./pages/home.tsx";
import { Register } from "./pages/register.tsx";
import { Sync } from "./pages/sync.tsx";
import { useText, type Language } from "./text.ts";

function Content() {
  const { phase, signedIn } = useField();
  const text = useText();
  const [wiped, setWiped] = useState(false);
  switch (phase) {
    case "loading":
      return (
        <Page title={text.appName}>
          <p role="status">{text.loading}</p>
        </Page>
      );
    case "new":
      return signedIn ? <ChoosePin /> : <Welcome wiped={wiped} />;
    case "locked":
      return (
        <Locked
          onWiped={() => {
            setWiped(true);
          }}
        />
      );
    case "open":
      return (
        <Routes>
          <Route path="/" element={<Home />} />
          <Route path="/count/:programme" element={<Register kind="household" />} />
          <Route path="/enroll/:programme" element={<Register kind="enrollment" />} />
          <Route path="/enroll/:programme/:beneficiary" element={<Register kind="enrollment" />} />
          <Route path="/correct/:record" element={<Register key="correct" />} />
          <Route path="/sync" element={<Sync />} />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      );
  }
}

export function App({ onChoose }: { onChoose: (language: Language) => void }) {
  return (
    <>
      <Header onChoose={onChoose} />
      <Content />
    </>
  );
}
