// PayPal's card fields: each is a frame of PayPal's own, so a card number is
// never in our page (§5.4). Their script must come from PayPal.

interface Field {
  render(selector: HTMLElement): Promise<void>;
}
interface CardFields {
  isEligible(): boolean;
  NameField(options?: object): Field;
  NumberField(options?: object): Field;
  ExpiryField(options?: object): Field;
  CVVField(options?: object): Field;
  submit(): Promise<void>;
  getState(): Promise<{ isFormValid?: boolean; data?: { isFormValid?: boolean } }>;
}
interface CardFieldsOptions {
  createOrder: () => Promise<string>;
  onApprove: () => void;
  onError: (error: unknown) => void;
  onCancel?: () => void;
  style?: object;
}
interface PayPalScript {
  CardFields(options: CardFieldsOptions): CardFields;
}
const scripts = window as unknown as Record<`paypal_${string}`, PayPalScript | undefined>;

const loading = new Map<string, Promise<PayPalScript>>();

/** The script is made for one currency, so each has its own, under its own name. */
export function loadPayPal(clientId: string, currency: string): Promise<PayPalScript> {
  const name = `paypal_${currency}` as const;
  const started = loading.get(name);
  if (started !== undefined) return started;
  const work = new Promise<PayPalScript>((resolve, reject) => {
    const script = document.createElement("script");
    const query = new URLSearchParams({
      "client-id": clientId,
      components: "card-fields",
      intent: "capture",
      currency,
    });
    script.src = `https://www.paypal.com/sdk/js?${query.toString()}`;
    script.dataset["namespace"] = name;
    const fail = () => {
      loading.delete(name);
      script.remove();
      reject(new Error("PayPal's card fields did not load"));
    };
    script.onload = () => {
      const paypal = scripts[name];
      if (paypal === undefined) fail();
      else resolve(paypal);
    };
    script.onerror = fail;
    document.head.append(script);
  });
  loading.set(name, work);
  return work;
}
const CATCH_UP_MS = 2000;

/**
 * Whether every field is filled in well. The fields are frames of their own
 * and report a moment late: whoever presses "Give" right after the last digit
 * must not be told that something is missing.
 */
export async function isComplete(fields: CardFields): Promise<boolean> {
  const until = Date.now() + CATCH_UP_MS;
  for (;;) {
    const state = await fields.getState();
    if ((state.isFormValid ?? state.data?.isFormValid) !== false) return true;
    if (Date.now() >= until) return false;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}
export type { CardFields };
