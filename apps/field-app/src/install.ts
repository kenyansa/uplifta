// The browser says when the app can be installed, once, maybe before any page
// is there. It is kept until somebody asks for it.
interface InstallPrompt extends Event {
  prompt(): Promise<unknown>;
}
let waiting: InstallPrompt | undefined;
const listeners = new Set<() => void>();
const tell = () => {
  for (const listener of listeners) listener();
};

window.addEventListener("beforeinstallprompt", (event) => {
  event.preventDefault();
  waiting = event as InstallPrompt;
  tell();
});

export const canInstall = (): boolean => waiting !== undefined;
export function onInstallable(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
export async function install(): Promise<void> {
  const prompt = waiting;
  waiting = undefined;
  tell();
  await prompt?.prompt();
}
