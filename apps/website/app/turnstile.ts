interface Turnstile {
  render(
    container: HTMLElement,
    options: {
      sitekey: string;
      action: string;
      appearance: "interaction-only";
      retry: "never";
      callback: (token: string) => void;
      "error-callback": () => void;
      "timeout-callback": () => void;
    },
  ): string;
  remove(id: string): void;
}

declare global {
  interface Window {
    turnstile?: Turnstile;
  }
}

async function loadTurnstile() {
  if (window.turnstile) return window.turnstile;
  const script = document.createElement("script");
  script.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(reject, 15000);
    script.onload = () => {
      clearTimeout(timer);
      resolve();
    };
    script.onerror = () => {
      clearTimeout(timer);
      reject();
    };
    document.head.append(script);
  }).catch(() => {
    script.remove();
    throw new Error("Turnstile unavailable");
  });
  if (!window.turnstile) throw new Error("Turnstile unavailable");
  return window.turnstile;
}

export async function verificationToken(container: HTMLElement) {
  const sitekey = process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY;
  if (!sitekey && process.env.NODE_ENV === "development") return "local-preview";
  if (!sitekey) throw new Error("Missing Turnstile site key");
  const api = await loadTurnstile();
  let widget: string | undefined;
  let timer: number | undefined;
  try {
    return await new Promise<string>((resolve, reject) => {
      timer = window.setTimeout(reject, 120000);
      widget = api.render(container, {
        sitekey,
        action: "waitlist",
        appearance: "interaction-only",
        retry: "never",
        callback: resolve,
        "error-callback": reject,
        "timeout-callback": reject,
      });
    });
  } finally {
    window.clearTimeout(timer);
    if (widget !== undefined) api.remove(widget);
  }
}
