// 前端取得 Cloudflare Turnstile token（explicit render，不加套件）。
// 需要互動時 widget 會浮在右下角；拿到 token 或失敗後移除。
const SCRIPT_SRC = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";

type TurnstileApi = {
  render: (el: HTMLElement, opts: Record<string, unknown>) => string;
  remove: (id: string) => void;
};

let scriptLoading: Promise<TurnstileApi | null> | null = null;

function loadScript(): Promise<TurnstileApi | null> {
  const w = window as unknown as { turnstile?: TurnstileApi };
  if (w.turnstile) return Promise.resolve(w.turnstile);
  if (!scriptLoading) {
    scriptLoading = new Promise((resolve) => {
      const s = document.createElement("script");
      s.src = SCRIPT_SRC;
      s.async = true;
      s.onload = () => resolve(w.turnstile ?? null);
      s.onerror = () => {
        scriptLoading = null; // 失敗不快取，下次重試
        resolve(null);
      };
      document.head.appendChild(s);
    });
  }
  return scriptLoading;
}

export async function getTurnstileToken(timeoutMs = 60_000): Promise<string | null> {
  const sitekey = process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY;
  if (!sitekey || typeof window === "undefined") return null;
  const api = await loadScript();
  if (!api) return null;
  const box = document.createElement("div");
  box.style.cssText = "position:fixed;right:16px;bottom:16px;z-index:9999";
  document.body.appendChild(box);
  let id: string | null = null;
  try {
    return await new Promise<string | null>((resolve) => {
      const timer = setTimeout(() => resolve(null), timeoutMs);
      const done = (v: string | null) => {
        clearTimeout(timer);
        resolve(v);
      };
      id = api.render(box, {
        sitekey,
        callback: (t: string) => done(t),
        "error-callback": () => done(null),
        "expired-callback": () => done(null),
      });
    });
  } finally {
    if (id) api.remove(id);
    box.remove();
  }
}
