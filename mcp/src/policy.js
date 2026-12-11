// 授權政策：誰可以連、授權可以送到哪裡。不依賴 Workers 執行環境，方便在 Node 測試。
import { OWNER_UID } from "../../web/firebase-config.js";

export const SCOPE = "portfolio:read";
const list = (value) => String(value || "").split(",").map((s) => s.trim()).filter(Boolean);

// 留空 = 只有 App 擁有者（web/firebase-config.js 的 OWNER_UID，與 firestore.rules 同一個）。
export const allowedUids = (env) => (list(env.ALLOWED_UIDS).length ? list(env.ALLOWED_UIDS) : [OWNER_UID]);

// 只把存取權交給明確列出的 callback（預設是 Claude）。DCR 是開放註冊，
// 少了這一層，任何人都能註冊一個 client 再騙你授權給它。沒設定就全部拒絕。
export const redirectAllowed = (env, uri) => list(env.ALLOWED_REDIRECT_URIS).includes(uri);
