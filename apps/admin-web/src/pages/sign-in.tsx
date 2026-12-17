import { Button } from "@uplifta/ui";
import { useState } from "react";
import { Notice, Page } from "../parts.tsx";
import { useSession } from "../session.tsx";
import { text } from "../text.ts";

export function SignInPage() {
  const { problem, signIn } = useSession();
  const [leaving, setLeaving] = useState(false);
  return (
    <Page title={text.signIn.title} lead={text.signIn.lead}>
      {problem !== null && <Notice tone="attention">{text.signIn[problem]}</Notice>}
      <div>
        <Button
          pending={leaving}
          onClick={() => {
            setLeaving(true);
            void signIn();
          }}
        >
          {text.signIn.button}
        </Button>
      </div>
    </Page>
  );
}
