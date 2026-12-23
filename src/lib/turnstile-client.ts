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
    scriptLoading = new Promise<TurnstileApi | null>((resolve) => {
      const s = document.createElement("script");
      s.src = SCRIPT_SRC;
      s.async = true;
      s.onload = () => resolve(w.turnstile ?? null);
      s.onerror = () => {
        s.remove();
        resolve(null);
      };
      document.head.appendChild(s);
    }).then((api) => {
      if (!api) scriptLoading = null; // 失敗不快取，下次重試
      return api;
    });
  }
  return scriptLoading as Promise<TurnstileApi | null>;
}

/** 在期限內等 promise，逾時回 null。 */
function withDeadline<T>(p: Promise<T | null>, ms: number): Promise<T | null> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), Math.max(0, ms));
    p.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      () => {
        clearTimeout(timer);
        resolve(null);
      }
    );
  });
}

export async function getTurnstileToken(timeoutMs = 60_000): Promise<string | null> {
  const sitekey = process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY;
  if (!sitekey || typeof window === "undefined") return null;
  // 60 秒期限涵蓋「載入腳本＋使用者完成驗證」整段
  const deadline = Date.now() + timeoutMs;
  const api = await withDeadline(loadScript(), timeoutMs);
  if (!api) {
    // 逾時：放掉這次載入，下次呼叫重新載入（腳本若稍後才載好，window.turnstile 會直接被用到）
    scriptLoading = null;
    return null;
  }
  const box = document.createElement("div");
  box.style.cssText = "position:fixed;right:16px;bottom:16px;z-index:9999";
  document.body.appendChild(box);
  let id: string | null = null;
  try {
    return await new Promise<string | null>((resolve) => {
      const timer = setTimeout(() => resolve(null), Math.max(0, deadline - Date.now()));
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
