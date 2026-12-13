(() => {
  "use strict";

  const root = "/api/v1/passkeys";
  const $ = (selector, from = document) => from.querySelector(selector);
  const supported = () => Boolean(window.PublicKeyCredential && navigator.credentials && window.isSecureContext);
  const esc = (value) => String(value ?? "").replace(/[&<>\"]/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[char]);

  function bytes(value) {
    const padded = String(value).replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(String(value).length / 4) * 4, "=");
    const binary = atob(padded); const output = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index++) output[index] = binary.charCodeAt(index);
    return output;
  }
  function base64url(value) {
    const data = value instanceof ArrayBuffer ? new Uint8Array(value) : new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    let binary = ""; for (const byte of data) binary += String.fromCharCode(byte);
    return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
  }
  function publicKeyOptions(value, kind) {
    const raw = value?.options ?? value?.publicKey ?? value;
    const native = kind === "create" ? PublicKeyCredential.parseCreationOptionsFromJSON : PublicKeyCredential.parseRequestOptionsFromJSON;
    if (typeof native === "function") return native(raw);
    const copy = structuredClone(raw);
    copy.challenge = bytes(copy.challenge);
    if (copy.user?.id) copy.user.id = bytes(copy.user.id);
    for (const item of copy.excludeCredentials ?? []) item.id = bytes(item.id);
    for (const item of copy.allowCredentials ?? []) item.id = bytes(item.id);
    return copy;
  }
  function credentialJSON(credential) {
    if (typeof credential.toJSON === "function") return credential.toJSON();
    const response = credential.response;
    const output = {
      id: credential.id, rawId: base64url(credential.rawId), type: credential.type,
      response: { clientDataJSON: base64url(response.clientDataJSON) },
      clientExtensionResults: credential.getClientExtensionResults?.() ?? {},
    };
    if ("attestationObject" in response) output.response.attestationObject = base64url(response.attestationObject);
    if ("authenticatorData" in response) {
      output.response.authenticatorData = base64url(response.authenticatorData);
      output.response.signature = base64url(response.signature);
      if (response.userHandle) output.response.userHandle = base64url(response.userHandle);
    }
    return output;
  }
  async function api(path, options = {}) {
    const init = { credentials: "same-origin", ...options, headers: { "content-type": "application/json", ...(options.headers ?? {}) } };
    if (init.body && typeof init.body !== "string") init.body = JSON.stringify(init.body);
    const response = await fetch(`${root}${path}`, init);
    const data = (response.headers.get("content-type") ?? "").includes("application/json") ? await response.json() : {};
    if (!response.ok) throw new Error(data.error || `パスキー操作に失敗しました（${response.status}）`);
    return data;
  }
  function tell(node, message = "", problem = false) {
    if (!node) return; node.textContent = message; node.classList.toggle("is-error", problem); node.hidden = !message;
  }
  function emit(authenticated) { window.dispatchEvent(new CustomEvent("knotplane:auth", { detail: { authenticated } })); }
  function cancel(error) { return error?.name === "NotAllowedError" || error?.name === "AbortError"; }
  function unavailable(reason) { return reason || "このブラウザではパスキーを利用できません。パスワードでログインしてください。"; }

  async function login(button, output) {
    if (!supported()) return tell(output, unavailable(), true);
    button.disabled = true; tell(output, "パスキーを確認しています…");
    try {
      const options = await api("/authentication/options", { method: "POST", body: {} });
      const credential = await navigator.credentials.get({ publicKey: publicKeyOptions(options, "get") });
      if (!credential) throw new Error("パスキーの選択が完了しませんでした。");
      await api("/authentication/verify", { method: "POST", body: { response: credentialJSON(credential) } });
      tell(output, "ログインしました。"); emit(true);
    } catch (error) { tell(output, cancel(error) ? "パスキーの選択を取り消しました。" : error.message, !cancel(error)); }
    finally { button.disabled = false; }
  }

  function dialog(title, content) {
    const overlay = document.createElement("div"); overlay.className = "passkey-dialog-backdrop";
    overlay.innerHTML = `<section class="passkey-dialog" role="dialog" aria-modal="true" aria-labelledby="passkey-dialog-title"><button class="passkey-dialog-close" type="button" aria-label="閉じる">×</button><h2 id="passkey-dialog-title">${esc(title)}</h2>${content}</section>`;
    const close = () => overlay.remove(); overlay.addEventListener("click", (event) => { if (event.target === overlay) close(); }); $(".passkey-dialog-close", overlay).onclick = close;
    document.body.append(overlay); return { overlay, close };
  }
  async function register() {
    if (!supported()) return;
    const modal = dialog("この端末をパスキーで登録", `<p>端末のロック解除で、このControlにログインできるようにします。</p><form data-testid="passkey-register-form"><label>表示名<input name="name" maxlength="80" autocomplete="off" placeholder="例 このMac" /></label><label>現在のパスワード<input name="password" type="password" autocomplete="current-password" required /></label><button class="passkey-primary" data-testid="passkey-register-submit">パスキーを登録</button><output aria-live="polite"></output></form>`);
    const form = $("form", modal.overlay); const output = $("output", form);
    form.onsubmit = async (event) => { event.preventDefault(); const data = new FormData(form); const password = String(data.get("password") ?? ""); const name = String(data.get("name") ?? "").trim(); const submit = $("button", form); submit.disabled = true; tell(output, "端末の確認を待っています…");
      try {
        const options = await api("/registration/options", { method: "POST", body: { password, ...(name ? { name } : {}) } });
        const credential = await navigator.credentials.create({ publicKey: publicKeyOptions(options, "create") });
        if (!credential) throw new Error("パスキーの登録が完了しませんでした。");
        await api("/registration/verify", { method: "POST", body: { response: credentialJSON(credential), ...(name ? { name } : {}) } });
        modal.close(); await refresh(); emit(true);
      } catch (error) { tell(output, cancel(error) ? "端末の確認を取り消しました。" : error.message, !cancel(error)); submit.disabled = false; }
    };
  }
  async function revoke(id, name) {
    const modal = dialog("パスキーを削除", `<p><strong>${esc(name || "このパスキー")}</strong> を削除します。削除後はこの端末ではログインできません。</p><form data-testid="passkey-revoke-form"><label>現在のパスワード<input name="password" type="password" autocomplete="current-password" required /></label><button class="passkey-danger" data-testid="passkey-revoke-submit">削除する</button><output aria-live="polite"></output></form>`);
    const form = $("form", modal.overlay); const output = $("output", form);
    form.onsubmit = async (event) => { event.preventDefault(); const submit = $("button", form); submit.disabled = true;
      try { await api(`/${encodeURIComponent(id)}`, { method: "DELETE", body: { password: String(new FormData(form).get("password") ?? "") } }); modal.close(); await refresh(); }
      catch (error) { tell(output, error.message, true); submit.disabled = false; }
    };
  }
  function time(value) {
    const raw = String(value ?? "");
    const date = new Date(/^\d+$/.test(raw) ? Number(raw) : value);
    return Number.isNaN(date.valueOf()) ? "未使用" : new Intl.DateTimeFormat("ja-JP", { dateStyle: "medium" }).format(date);
  }
  function mountLogin() {
    const mount = $("#passkey-login"); if (!mount || mount.dataset.ready) return; mount.dataset.ready = "true";
    mount.innerHTML = `<div class="passkey-login"><button type="button" class="passkey-primary passkey-login-button" data-testid="passkey-login"><svg class="passkey-key-icon" viewBox="0 0 20 20" aria-hidden="true"><circle cx="7" cy="10" r="3.5"/><path d="M10.5 10H17m-2.2 0v2.2m-3.1-2.2v2.2"/></svg><span>この端末のパスキーでログイン</span></button><div class="passkey-separator"><span>またはパスワード</span></div><p class="passkey-help" hidden></p><output aria-live="polite" data-testid="passkey-login-status" hidden></output></div>`;
    const button = $("button", mount), output = $("output", mount), help = $(".passkey-help", mount);
    if (!supported()) { button.disabled = true; help.hidden = false; help.textContent = unavailable(); }
    button.onclick = () => login(button, output);
  }
  async function mountSettings() {
    const mount = $("#passkey-settings"); if (!mount) return; mount.innerHTML = `<section class="passkey-settings" aria-labelledby="passkey-settings-title"><div><p class="passkey-eyebrow">SIGN-IN</p><h2 id="passkey-settings-title">パスキー</h2><p>登録した端末のロック解除でログインできます。</p></div><button class="passkey-primary" type="button" data-testid="passkey-register">パスキーを追加</button><div class="passkey-list" aria-live="polite"><span class="passkey-loading">読み込み中…</span></div></section>`;
    const registerButton = $("button", mount); registerButton.disabled = !supported(); registerButton.onclick = register;
    if (!supported()) mount.querySelector(".passkey-settings>div>p")?.append(` ${unavailable()}`);
    try {
      const result = await api("", { method: "GET" }); const list = $(".passkey-list", mount); list.replaceChildren();
      if (!Array.isArray(result.passkeys) || !result.passkeys.length) { list.innerHTML = `<p class="passkey-empty">まだパスキーは登録されていません。</p>`; return; }
      for (const item of result.passkeys) { const row = document.createElement("div"); row.className = "passkey-row"; row.innerHTML = `<div><strong>${esc(item.name || "パスキー")}</strong><small>登録 ${esc(time(item.createdAt))}${item.lastUsedAt ? ` · 最終使用 ${esc(time(item.lastUsedAt))}` : ""}</small></div><button type="button" class="passkey-remove" data-testid="passkey-revoke">削除</button>`; $("button", row).onclick = () => revoke(item.id, item.name); list.append(row); }
    } catch (error) { mount.innerHTML = `<section class="passkey-settings passkey-settings-error"><h2>パスキー</h2><p>${esc(error.message)}</p></section>`; }
  }
  async function refresh() { mountLogin(); await mountSettings(); }
  window.KnotplanePasskeys = { refresh };
  window.addEventListener("knotplane:auth", () => void refresh());
  document.addEventListener("DOMContentLoaded", () => void refresh());
})();
