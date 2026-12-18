// Consent comes before anything else is asked (KYB-2): read out, then given
// with a signature or by voice. Whoever says no is not written down at all.
import { Button, Card, COLORS } from "@uplifta/ui";
import { useEffect, useRef, useState, type PointerEvent } from "react";
import { toBlob } from "./media.ts";
import { Choice, Note } from "./parts.tsx";
import { SPOKEN_NAMES, STATEMENTS, useText } from "./text.ts";

/** Long enough to say a name and "I agree", and small enough to send. */
const LONGEST_MS = 60_000;

function Signature({ onDone }: { onDone: (evidence: Blob) => void }) {
  const text = useText();
  const canvas = useRef<HTMLCanvasElement>(null);
  const [signed, setSigned] = useState(false);
  const draw = (event: PointerEvent<HTMLCanvasElement>, begin: boolean) => {
    const pen = event.currentTarget.getContext("2d");
    if (pen === null || (!begin && event.buttons === 0)) return;
    const box = event.currentTarget.getBoundingClientRect();
    const x = ((event.clientX - box.left) / box.width) * event.currentTarget.width;
    const y = ((event.clientY - box.top) / box.height) * event.currentTarget.height;
    if (begin) {
      event.currentTarget.setPointerCapture(event.pointerId);
      pen.strokeStyle = COLORS.forest;
      pen.lineWidth = 4;
      pen.lineCap = "round";
      pen.beginPath();
      pen.moveTo(x, y);
    } else {
      pen.lineTo(x, y);
      pen.stroke();
      setSigned(true);
    }
  };
  return (
    <div className="flex flex-col gap-2">
      <p className="text-sm font-semibold">{text.signHere}</p>
      <canvas
        ref={canvas}
        width={600}
        height={240}
        role="img"
        aria-label={text.signHere}
        className="w-full touch-none rounded-lg border border-forest/60 bg-white"
        onPointerDown={(event) => {
          draw(event, true);
        }}
        onPointerMove={(event) => {
          draw(event, false);
        }}
      />
      <div className="flex flex-wrap gap-2">
        <Button
          disabled={!signed}
          onClick={() => {
            if (canvas.current !== null) void toBlob(canvas.current, "image/png").then(onDone);
          }}
        >
          {text.agreed}
        </Button>
        <Button
          variant="outline"
          disabled={!signed}
          onClick={() => {
            canvas.current?.getContext("2d")?.clearRect(0, 0, 600, 240);
            setSigned(false);
          }}
        >
          {text.clear}
        </Button>
      </div>
    </div>
  );
}

function Voice({ onDone }: { onDone: (evidence: Blob) => void }) {
  const text = useText();
  const [failed, setFailed] = useState(false);
  const [recorder, setRecorder] = useState<MediaRecorder | null>(null);
  const [made, setMade] = useState<{ blob: Blob; url: string } | null>(null);
  // Whoever leaves this page is not listened to any longer.
  useEffect(
    () => () => {
      recorder?.stream.getTracks().forEach((track) => {
        track.stop();
      });
    },
    [recorder],
  );
  useEffect(
    () => () => {
      if (made !== null) URL.revokeObjectURL(made.url);
    },
    [made],
  );
  const start = async () => {
    setFailed(false);
    setMade(null);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const next = new MediaRecorder(stream, { audioBitsPerSecond: 24_000 });
      const parts: Blob[] = [];
      const timer = setTimeout(() => {
        next.stop();
      }, LONGEST_MS);
      next.ondataavailable = ({ data }) => parts.push(data);
      next.onstop = () => {
        clearTimeout(timer);
        // Without "; codecs=…": what kind it is, is all that is kept.
        const blob = new Blob(parts, { type: next.mimeType.split(";")[0] ?? "audio/webm" });
        setRecorder(null);
        setMade({ blob, url: URL.createObjectURL(blob) });
      };
      next.start();
      setRecorder(next);
    } catch {
      setFailed(true);
    }
  };
  return (
    <div className="flex flex-col gap-3">
      {failed && <Note tone="danger">{text.noMicrophone}</Note>}
      {recorder !== null && <Note tone="attention">{text.recording}</Note>}
      {made !== null && (
        <audio controls src={made.url} aria-label={text.byVoice} className="w-full" />
      )}
      <div className="flex flex-wrap gap-2">
        {recorder === null ? (
          <Button variant="secondary" onClick={() => void start()}>
            {text.record}
          </Button>
        ) : (
          <Button
            variant="secondary"
            onClick={() => {
              recorder.stop();
            }}
          >
            {text.stop}
          </Button>
        )}
        {made !== null && (
          <Button
            onClick={() => {
              onDone(made.blob);
            }}
          >
            {text.agreed}
          </Button>
        )}
      </div>
    </div>
  );
}

export function ConsentStep(props: {
  languages: readonly (keyof typeof SPOKEN_NAMES)[];
  language: string;
  onLanguage: (language: string) => void;
  onGiven: (method: "signature" | "audio", evidence: Blob) => void;
  onRefused: () => void;
}) {
  const text = useText();
  const [method, setMethod] = useState<"signature" | "audio">("signature");
  const statement = STATEMENTS[props.language];
  return (
    <Card title={text.consent}>
      <div className="flex flex-col gap-4">
        <Choice
          label={text.theirLanguage}
          value={props.language}
          onChange={props.onLanguage}
          options={props.languages.map((code) => ({
            value: code,
            label: SPOKEN_NAMES[code],
          }))}
        />
        <p className="text-sm text-forest/75">{text.consentFirst}</p>
        {statement === undefined && <Note tone="attention">{text.readInTheirs}</Note>}
        <blockquote
          lang={statement === undefined ? "en" : props.language}
          className="rounded-xl bg-ivory p-4 text-lg"
        >
          {statement ?? STATEMENTS["en"]}
        </blockquote>
        <Choice
          label={text.howAgree}
          value={method}
          onChange={setMethod}
          options={[
            { value: "signature", label: text.bySignature },
            { value: "audio", label: text.byVoice },
          ]}
        />
        {method === "signature" ? (
          <Signature
            onDone={(evidence) => {
              props.onGiven("signature", evidence);
            }}
          />
        ) : (
          <Voice
            onDone={(evidence) => {
              props.onGiven("audio", evidence);
            }}
          />
        )}
        <Button variant="outline" onClick={props.onRefused}>
          {text.refused}
        </Button>
      </div>
    </Card>
  );
}
