// Firebase 存取：用使用者自己的 Firebase 身分讀 Firestore，而不是服務帳戶。
//
// 為什麼不用服務帳戶：Admin 權限會繞過 firestore.rules，連接器一旦有漏洞就能讀寫所有人的資料。
// 改用使用者授權時拿到的 Firebase refresh token 換 ID token，Firestore 照樣套用
// firestore.rules —— 只讀得到 users/{這個 uid}/ 與共用行情，跟 App 本身的權限一樣。
//
// 唯讀是在這一層強制的：這個模組只發 GET、:runQuery、:batchGet 三種請求，
// 沒有任何寫入、更新或刪除的程式路徑。
import { createRemoteJWKSet, jwtVerify } from "jose";

const JWKS = createRemoteJWKSet(
  new URL("https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com"),
);

// 授權頁送回來的 ID token：驗簽章、發行者、對象，並要求是剛登入的（10 分鐘內），
// 避免拿一顆舊的、外流的 token 來完成授權。
export async function verifyFreshIdToken(idToken, projectId, now = Date.now()) {
  const { payload } = await jwtVerify(idToken, JWKS, {
    issuer: `https://securetoken.google.com/${projectId}`,
    audience: projectId,
    algorithms: ["RS256"],
  });
  if (!payload.sub) throw new Error("ID token 缺少使用者");
  if (!payload.auth_time || now / 1000 - payload.auth_time > 600) throw new Error("登入已超過 10 分鐘，請重新登入");
  return { uid: payload.sub, email: payload.email ?? null, emailVerified: payload.email_verified === true };
}

// refresh token → 短效 ID token。API key 是公開的 Firebase web key（web/firebase-config.js），不是密鑰。
export async function exchangeRefreshToken(refreshToken, apiKey, referer, fetchImpl = fetch) {
  const res = await fetchImpl(`https://securetoken.googleapis.com/v1/token?key=${encodeURIComponent(apiKey)}`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", ...(referer ? { Referer: referer } : {}) },
    body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: refreshToken }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.id_token) {
    const code = body?.error?.message || res.status;
    throw new Error(`無法取得 Firebase 憑證（${code}）。若改過密碼或停用帳號，請在 Claude 重新連接此連接器。`);
  }
  return { idToken: body.id_token, uid: body.user_id };
}

// Firestore REST 的值格式 → 一般 JS 值
export function decodeValue(v) {
  if (v === undefined || v === null) return null;
  if ("nullValue" in v) return null;
  if ("stringValue" in v) return v.stringValue;
  if ("booleanValue" in v) return v.booleanValue;
  if ("integerValue" in v) return Number(v.integerValue);
  if ("doubleValue" in v) return Number(v.doubleValue);
  if ("timestampValue" in v) return v.timestampValue;
  if ("referenceValue" in v) return v.referenceValue;
  if ("bytesValue" in v) return v.bytesValue;
  if ("geoPointValue" in v) return v.geoPointValue;
  if ("arrayValue" in v) return (v.arrayValue.values || []).map(decodeValue);
  if ("mapValue" in v) return decodeFields(v.mapValue.fields || {});
  return null;
}

export const decodeFields = (fields = {}) => Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, decodeValue(v)]));
const docId = (name) => name.slice(name.lastIndexOf("/") + 1);

export class FirestoreReader {
  constructor({ projectId, idToken, uid, fetchImpl = fetch }) {
    this.base = `https://firestore.googleapis.com/v1/projects/${projectId}/databases/(default)/documents`;
    this.root = `projects/${projectId}/databases/(default)/documents`;
    this.idToken = idToken;
    this.uid = uid;
    // 包成箭頭函式：Workers 的 fetch 若被當成 this.fetch() 呼叫會丟 Illegal invocation。
    this.fetch = (...args) => fetchImpl(...args);
  }

  async #call(url, init = {}) {
    const method = init.method || "GET";
    const readOnly = method === "GET" || (method === "POST" && /:(runQuery|batchGet)$/.test(url));
    if (!readOnly) throw new Error("連接器只允許讀取");
    const res = await this.fetch(url, {
      ...init,
      headers: { Authorization: `Bearer ${this.idToken}`, "Content-Type": "application/json" },
    });
    if (res.status === 404) return null;
    const body = await res.json().catch(() => null);
    if (!res.ok) {
      const msg = body?.[0]?.error?.message || body?.error?.message || res.statusText;
      throw new Error(`Firestore 讀取失敗（${res.status}）：${msg}`);
    }
    return body;
  }

  // 個人資料一律在 users/{uid}/ 底下，路徑由這裡組，呼叫端不能指定別人的 uid。
  userPath(...segments) {
    return ["users", this.uid, ...segments].map(encodeURIComponent).join("/");
  }

  async getUserDoc(collection, id) {
    const body = await this.#call(`${this.base}/${this.userPath(collection, id)}`);
    return body ? { id: docId(body.name), ...decodeFields(body.fields) } : null;
  }

  // assetSnapshots 的 document ID 是 YYYY-MM-DD（台灣日期），照 ID 排序就是照日期。
  // 只用「ID 正序 + ID 範圍」查詢：這是 Firestore 內建索引就支援的，倒序則要另外建索引。
  // 所以先限定日期範圍、全部讀回，再在這裡取最新的 limit 份。
  async latestUserDocs(collection, limit, { from, to } = {}) {
    const today = new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10);
    const end = to || today;
    const back = (days) => new Date(Date.parse(end + "T00:00:00Z") - days * 86400000).toISOString().slice(0, 10);
    // 沒指定起點時先看最近 45 天（每日一份，最多約 46 份）；完全沒有才放寬到 400 天。
    const windows = from ? [from] : [back(Math.max(45, limit + 14)), back(400)];
    for (const start of windows) {
      const docs = await this.#rangeAscending(collection, start, end);
      if (docs.length || start === windows.at(-1)) return docs.reverse().slice(0, limit);
    }
    return [];
  }

  async #rangeAscending(collection, from, to) {
    const ref = (id) => ({ referenceValue: `${this.root}/users/${this.uid}/${collection}/${id}` });
    const bound = (op, id) => ({ fieldFilter: { field: { fieldPath: "__name__" }, op, value: ref(id) } });
    const structuredQuery = {
      from: [{ collectionId: collection }],
      where: { compositeFilter: { op: "AND", filters: [bound("GREATER_THAN_OR_EQUAL", from), bound("LESS_THAN_OR_EQUAL", to)] } },
      orderBy: [{ field: { fieldPath: "__name__" }, direction: "ASCENDING" }],
    };
    const rows = await this.#call(`${this.base}/${this.userPath()}:runQuery`, {
      method: "POST",
      body: JSON.stringify({ structuredQuery }),
    });
    return (rows || []).filter((r) => r.document).map((r) => ({ id: docId(r.document.name), ...decodeFields(r.document.fields) }));
  }

  // 代號名稱：個人 users/{uid}/symbols 優先，其次共用 symbols，跟 App 的 symbolName() 一樣。
  // 產業只看共用 symbols（同步腳本寫入的自動分類），以 Object.defineProperty 掛在不可列舉的 sectors 上，
  // 讓只要名稱的呼叫端照舊拿一個「key → 名稱」的物件。
  async symbolNames(keys) {
    if (!keys.length) return Object.defineProperty({}, "sectors", { value: {} });
    const docs = keys.flatMap((k) => [`${this.root}/users/${this.uid}/symbols/${k}`, `${this.root}/symbols/${k}`]);
    const rows = await this.#call(`${this.base}:batchGet`, { method: "POST", body: JSON.stringify({ documents: docs }) });
    const personal = {};
    const shared = {};
    const sectors = {};
    for (const r of rows || []) {
      if (!r.found) continue;
      const { name, sector } = decodeFields(r.found.fields);
      const isPersonal = r.found.name.includes(`/users/${this.uid}/`);
      if (sector && !isPersonal) sectors[docId(r.found.name)] = sector;
      if (!name) continue;
      (isPersonal ? personal : shared)[docId(r.found.name)] = name;
    }
    return Object.defineProperty({ ...shared, ...personal }, "sectors", { value: sectors });
  }

  async syncStatus() {
    const out = {};
    for (const id of ["sinopac", "schwab"]) {
      const doc = await this.getUserDoc("syncMeta", id);
      if (doc) out[id] = { lastSyncAt: doc.lastSyncAt ?? null, lastSuccess: doc.lastSuccess ?? null, lastError: doc.lastError ?? null };
    }
    return out;
  }

  // 嘉信手動匯入紀錄：只用等值條件（內建單欄索引即可），只取時間與狀態欄位。
  async importRuns(source) {
    const structuredQuery = {
      from: [{ collectionId: "importRuns" }],
      select: { fields: ["source", "status", "startedAt", "endedAt", "error", "audit"].map((fieldPath) => ({ fieldPath })) },
      where: { fieldFilter: { field: { fieldPath: "source" }, op: "EQUAL", value: { stringValue: source } } },
    };
    const rows = await this.#call(`${this.base}/${this.userPath()}:runQuery`, {
      method: "POST",
      body: JSON.stringify({ structuredQuery }),
    });
    return (rows || []).filter((r) => r.document).map((r) => ({ id: docId(r.document.name), ...decodeFields(r.document.fields) }));
  }
}
