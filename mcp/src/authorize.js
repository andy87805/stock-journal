// /authorize：使用者在這裡用 stock-journal 的 Firebase 帳號登入並同意授權。
//
// 密碼只在瀏覽器裡交給 Firebase（Google 的登入 API），不會送到這個 Worker：
// 帳密輸入框沒有 name 屬性，表單送出時只帶 Firebase 回傳的 ID token 與 refresh token。
// Worker 驗證 ID token 後，把 refresh token 放進 OAuth grant 的 props，
// 由 workers-oauth-provider 以只有 Claude 持有的 access token 才能解開的金鑰加密保存。
import { AuthorizationError, CimdFetchError } from "@cloudflare/workers-oauth-provider";
import { firebaseConfig } from "../../web/firebase-config.js";
import { exchangeRefreshToken, verifyFreshIdToken } from "./firebase.js";
import { SCOPE, allowedUids, redirectAllowed } from "./policy.js";
const FIREBASE_SDK = "https://www.gstatic.com/firebasejs/10.14.1";

const escape = (value) => String(value ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function page(title, body, { status = 200, headers = new Headers(), nonce = "", formAction = "" } = {}) {
  headers.set("Content-Type", "text/html; charset=utf-8");
  headers.set("Cache-Control", "no-store");
  headers.set("X-Frame-Options", "DENY");
  headers.set("Referrer-Policy", "no-referrer");
  headers.set(
    "Content-Security-Policy",
    [
      "default-src 'none'",
      `script-src 'nonce-${nonce}' https://www.gstatic.com`,
      `style-src 'nonce-${nonce}'`,
      "connect-src https://identitytoolkit.googleapis.com https://securetoken.googleapis.com https://www.googleapis.com",
      // 送出後會 302 到 Claude 的 callback；瀏覽器把表單後的轉址也算在 form-action 裡。
      `form-action 'self' ${formAction}`.trim(),
      "frame-ancestors 'none'",
      "base-uri 'none'",
    ].join("; "),
  );
  return new Response(
    `<!doctype html><html lang="zh-Hant"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escape(title)}</title><style nonce="${nonce}">
body{font-family:system-ui,-apple-system,"PingFang TC","Noto Sans TC",sans-serif;max-width:28rem;margin:3rem auto;padding:0 1.25rem;line-height:1.6;color:#1d1d1f}
h1{font-size:1.3rem}.box{border:1px solid #d2d2d7;border-radius:12px;padding:1rem 1.25rem;margin:1rem 0}
label{display:block;margin:.75rem 0 .25rem;font-size:.9rem}input{width:100%;box-sizing:border-box;padding:.6rem;border:1px solid #c7c7cc;border-radius:8px;font-size:1rem}
.row{display:flex;gap:.75rem;margin-top:1.25rem}button{flex:1;padding:.7rem;border-radius:8px;border:0;font-size:1rem;cursor:pointer}
.ok{background:#0a84ff;color:#fff}.no{background:#e5e5ea}.warn{color:#b3261e}.muted{color:#6e6e73;font-size:.85rem}#err{min-height:1.5em}
</style></head><body>${body}</body></html>`,
    { status, headers },
  );
}

const errorPage = (message, status = 400) =>
  page("無法授權", `<h1>無法授權</h1><p>${escape(message)}</p><p class="muted">請回到 Claude 重新連接。</p>`, { status });

function consentBody(details, handle, nonce) {
  const origin = details.clientDomain
    ? `由 <strong>${escape(details.clientDomain)}</strong> 發布。`
    : "此應用程式是自行註冊的，名稱未經驗證。";
  return `<h1>允許「${escape(details.clientName)}」讀取你的 stock-journal？</h1>
<div class="box">
  <p>${origin}授權結果會送到 <strong>${escape(details.redirectHost)}</strong>。</p>
  ${details.redirectIsLoopback ? '<p class="warn"><strong>這會把存取權交給你電腦上的程式。</strong>只有在你剛從那個程式發起連線時才繼續。</p>' : ""}
  <p>可存取（唯讀）：持股、現金與選擇權估值、曝險與資產快照。<br>無法下單、修改或刪除任何資料。</p>
</div>
<form id="f" method="post">
  <input type="hidden" name="handle" value="${escape(handle)}">
  <input type="hidden" name="decision" value="approve">
  <input type="hidden" name="idToken"><input type="hidden" name="refreshToken">
  <label for="email">stock-journal 帳號 Email</label><input id="email" type="email" autocomplete="username" required>
  <label for="pw">密碼</label><input id="pw" type="password" autocomplete="current-password" required>
  <p id="err" class="warn" role="alert"></p>
  <div class="row"><button class="no" type="button" id="deny">拒絕</button><button class="ok" type="submit" id="ok">登入並允許</button></div>
  <p class="muted">密碼只會交給 Firebase 驗證，不會傳到這個連接器。</p>
</form>
<script type="module" nonce="${nonce}">
import { initializeApp } from "${FIREBASE_SDK}/firebase-app.js";
import { initializeAuth, inMemoryPersistence, signInWithEmailAndPassword } from "${FIREBASE_SDK}/firebase-auth.js";
const auth = initializeAuth(initializeApp(${JSON.stringify({ apiKey: firebaseConfig.apiKey, authDomain: firebaseConfig.authDomain, projectId: firebaseConfig.projectId })}), { persistence: inMemoryPersistence });
const f = document.getElementById("f"), err = document.getElementById("err"), ok = document.getElementById("ok");
document.getElementById("deny").onclick = () => { f.decision.value = "deny"; f.submit(); };
f.addEventListener("submit", async (e) => {
  e.preventDefault(); err.textContent = ""; ok.disabled = true;
  try {
    const { user } = await signInWithEmailAndPassword(auth, document.getElementById("email").value, document.getElementById("pw").value);
    f.idToken.value = await user.getIdToken(true);
    f.refreshToken.value = user.refreshToken;
    f.submit();
  } catch (x) {
    ok.disabled = false;
    err.textContent = /invalid-credential|wrong-password|user-not-found/.test(x.code || "") ? "帳號或密碼錯誤" : "登入失敗：" + (x.code || x.message);
  }
});
</script>`;
}

export async function handleAuthorize(request, env) {
  const oauth = env.OAUTH_PROVIDER;
  try {
    if (request.method === "GET") {
      const authRequest = await oauth.parseAuthRequest(request);
      if (!redirectAllowed(env, authRequest.redirectUri)) {
        return errorPage(`不允許的 redirect URI：${authRequest.redirectUri}。如需允許，請加入 wrangler.jsonc 的 ALLOWED_REDIRECT_URIS。`);
      }
      const details = await oauth.describeConsent(authRequest);
      const consent = await oauth.beginConsent(authRequest);
      const nonce = crypto.randomUUID().replaceAll("-", "");
      return page("授權 stock-journal", consentBody(details, consent.handle, nonce), {
        headers: consent.headers,
        nonce,
        formAction: new URL(authRequest.redirectUri).origin,
      });
    }

    if (request.method !== "POST") return new Response("Method Not Allowed", { status: 405 });
    const form = await request.formData();
    const handle = String(form.get("handle") || "");
    if (form.get("decision") !== "approve") {
      const denied = await oauth.denyConsent(request, handle);
      return new Response(null, { status: 302, headers: denied.headers });
    }

    // 先驗身分再消耗 handle：登入失敗時使用者還能在同一頁重試。
    let identity;
    try {
      identity = await verifyFreshIdToken(String(form.get("idToken") || ""), firebaseConfig.projectId);
    } catch (e) {
      return errorPage(`登入驗證失敗：${e.message}`, 401);
    }
    if (!allowedUids(env).includes(identity.uid)) return errorPage("這個帳號沒有使用此連接器的權限。", 403);
    const refreshToken = String(form.get("refreshToken") || "");
    const exchanged = await exchangeRefreshToken(refreshToken, firebaseConfig.apiKey, new URL(request.url).origin + "/").catch(() => null);
    if (!exchanged || exchanged.uid !== identity.uid) return errorPage("Firebase 憑證與登入身分不符。", 401);

    const approved = await oauth.approveConsent(request, handle, { scope: [SCOPE] });
    if (!redirectAllowed(env, approved.request.redirectUri)) return errorPage("不允許的 redirect URI。");
    const { redirectTo } = await oauth.completeAuthorization({
      request: approved.request,
      userId: identity.uid,
      metadata: { label: identity.email || identity.uid },
      scope: [SCOPE],
      props: { uid: identity.uid, firebaseRefreshToken: refreshToken },
    });
    approved.headers.set("Location", redirectTo);
    return new Response(null, { status: 302, headers: approved.headers });
  } catch (error) {
    if (error instanceof AuthorizationError && error.redirectTo) return Response.redirect(error.redirectTo, 302);
    if (error instanceof AuthorizationError) return errorPage(error.description || "授權請求無效或已過期。");
    if (error instanceof CimdFetchError) return errorPage("無法驗證這個應用程式。");
    throw error;
  }
}
