import { useEffect, useState } from "react";
import { Smartphone } from "lucide-react";

const subscriptionPath = "/api/family/push-subscriptions";
const unavailable = "지금은 알림 기능을 사용할 수 없어요.";

function browserSupport() {
  const appleMobile = /iPad|iPhone|iPod/.test(navigator.userAgent) ||
    (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  if (appleMobile && !matchMedia("(display-mode: standalone)").matches && !navigator.standalone) return "install";
  if (window.isSecureContext && "serviceWorker" in navigator && "PushManager" in window && "Notification" in window) return "supported";
  return "unsupported";
}

function decodeKey(key) {
  return Uint8Array.from(atob(key.replace(/-/g, "+").replace(/_/g, "/")), (letter) => letter.charCodeAt(0));
}

async function currentSubscription() {
  const registration = await navigator.serviceWorker.getRegistration("/");
  return registration?.pushManager?.getSubscription();
}

export async function unsubscribeBrowserPush() {
  try {
    if ("serviceWorker" in navigator) await (await currentSubscription())?.unsubscribe();
  } catch {}
}

export function PushSettings({ request, saving, onBusy }) {
  const [state, setState] = useState(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    const support = browserSupport();
    if (support !== "supported") {
      setState({ support });
      return;
    }
    const controller = new AbortController();
    async function refresh() {
      try {
        const [config, subscription] = await Promise.all([
          request(subscriptionPath, { signal: controller.signal }),
          currentSubscription(),
        ]);
        if (!controller.signal.aborted) {
          setState({ ...config, support, permission: Notification.permission, subscribed: !!subscription });
        }
      } catch {
        if (!controller.signal.aborted) setState({ support, permission: Notification.permission });
      }
    }
    void refresh();
    return () => controller.abort();
  }, [request]);

  async function change(enabled) {
    if (pending || saving) return;
    setPending(true);
    onBusy(true);
    setError("");
    try {
      if (enabled) {
        const permission = Notification.permission === "granted"
          ? "granted" : await Notification.requestPermission();
        setState((current) => ({ ...current, permission }));
        if (permission !== "granted") return;
        const registration = await navigator.serviceWorker.register("/sw.js", { updateViaCache: "none" });
        const active = registration.active ? registration : await navigator.serviceWorker.ready;
        let subscription = await active.pushManager.getSubscription();
        const key = decodeKey(state.publicKey);
        if (subscription && new Uint8Array(subscription.options.applicationServerKey).toString() !== key.toString()) {
          await subscription.unsubscribe();
          subscription = null;
        }
        subscription ??= await active.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
        await request(subscriptionPath, { method: "POST", body: subscription.toJSON() });
        setState((current) => ({ ...current, registered: true, subscribed: true }));
      } else {
        await request(subscriptionPath, { method: "DELETE" });
        setState((current) => ({ ...current, registered: false, subscribed: false }));
        await unsubscribeBrowserPush();
      }
    } catch (failure) {
      setError(failure.message || "알림 설정을 변경하지 못했어요.");
    } finally {
      onBusy(false);
      setPending(false);
    }
  }

  const enabled = state?.registered && state.subscribed && state.permission === "granted";
  let message;
  if (!state) message = "알림 설정을 불러오는 중이에요.";
  else if (state.support === "install") message = "Safari에서 공유 → 홈 화면에 추가를 선택한 뒤, 홈 화면 아이콘으로 열어 알림을 켜 주세요. iOS 16.4 이상에서 사용할 수 있어요.";
  else if (state.support === "unsupported") message = "이 브라우저에서는 웹 푸시를 지원하지 않아요.";
  else if (state.permission === "denied") message = "알림이 차단됐어요. 브라우저나 기기의 알림 설정에서 허용해 주세요.";
  else if (!state.publicKey) message = unavailable;
  else message = enabled ? "켜짐 · 이 기기에서 새 추천 알림을 받아요." : "꺼짐 · 새 이유식 추천이 저장되면 알림을 받을 수 있어요.";

  return <section className="card settings-card settings-after">
    <div className="section-title"><h2>휴대폰 알림</h2><Smartphone className="accent" size={21} aria-hidden="true" /></div>
    <p role="status">{message}</p>
    {error && <p className="error" role="alert">{error}</p>}
    {state?.publicKey && state.permission !== "denied" && !enabled &&
      <button type="button" className="primary-button full" disabled={pending || saving} onClick={() => change(true)}>이 기기에서 알림 받기</button>}
    {state?.registered &&
      <button type="button" className="text-button" disabled={pending || saving} onClick={() => change(false)}>이 기기의 알림 끄기</button>}
  </section>;
}
