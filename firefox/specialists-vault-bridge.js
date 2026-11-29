// Stores specialist site logins in the existing encrypted extension vault. Only an opaque
// reference is posted to kra.name; credentials never enter a Laravel request or page log.
(() => {
  const ext = globalThis.browser ?? globalThis.chrome;
  if (!ext?.runtime?.sendMessage) return;
  const locale = (document.documentElement?.lang || "ru").split("-")[0];
  const messages = {
    ru: {
      fields: "Укажите HTTPS-домен, логин и пароль.",
      account: "Логин должен быть не длиннее 254 символов.",
      vault_missing: "Сначала создайте локальный PasswordVault в расширении AI Worker.",
      vault_locked: "Откройте AI Worker → Пароли и разблокируйте хранилище, затем повторите подключение.",
      invalid_origin: "Укажите точный HTTPS-домен сайта без протокола и пути.",
      invalid_entry: "Проверьте логин и пароль.",
      unavailable: "Откройте эту страницу в браузере с подключённым расширением AI Worker и повторите попытку.",
    },
    en: {
      fields: "Enter an HTTPS domain, login, and password.",
      account: "The login must be 254 characters or fewer.",
      vault_missing: "Create a local PasswordVault in the AI Worker extension first.",
      vault_locked: "Open AI Worker → Passwords and unlock the vault, then try again.",
      invalid_origin: "Enter the exact HTTPS site domain without a protocol or path.",
      invalid_entry: "Check the login and password.",
      unavailable: "Open this page in a browser with the AI Worker extension connected, then try again.",
    },
    uk: {
      fields: "Укажіть HTTPS-домен, логін і пароль.",
      account: "Логін має містити не більше 254 символів.",
      vault_missing: "Спочатку створіть локальний PasswordVault у розширенні AI Worker.",
      vault_locked: "Відкрийте AI Worker → Паролі та розблокуйте сховище, а потім повторіть спробу.",
      invalid_origin: "Укажіть точний HTTPS-домен сайту без протоколу та шляху.",
      invalid_entry: "Перевірте логін і пароль.",
      unavailable: "Відкрийте цю сторінку у браузері з підключеним розширенням AI Worker і повторіть спробу.",
    },
  }[locale] || {
    fields: "Enter an HTTPS domain, login, and password.",
    account: "The login must be 254 characters or fewer.",
    vault_missing: "Create a local PasswordVault in the AI Worker extension first.",
    vault_locked: "Unlock the AI Worker vault and try again.",
    invalid_origin: "Enter the exact HTTPS site domain without a protocol or path.",
    invalid_entry: "Check the login and password.",
    unavailable: "Open this page in a browser with the AI Worker extension connected, then try again.",
  };

  const feedback = (form, message, error = false) => {
    let node = form.querySelector("[data-vault-feedback]");
    if (!node) {
      node = document.createElement("p");
      node.dataset.vaultFeedback = "1";
      node.className = "hint";
      form.append(node);
    }
    node.textContent = message;
    node.setAttribute("role", error ? "alert" : "status");
  };
  const originFor = (value) => {
    const domain = String(value || "").trim().toLowerCase();
    if (!domain || domain.includes("://") || domain.includes("/") || domain.includes("@")) return null;
    try {
      const origin = "https://" + domain;
      const url = new URL(origin);
      return url.origin === origin ? origin : null;
    } catch { return null; }
  };

  document.addEventListener("submit", async (event) => {
    const form = event.target?.closest?.("form[data-specialist-vault-login]");
    if (!form) return;
    event.preventDefault();
    if (form.dataset.vaultReady !== "1") { feedback(form, messages.unavailable, true); return; }
    if (form.dataset.busy === "1") return;
    form.dataset.busy = "1";
    const submit = form.querySelector("button[type=submit],button:not([type])");
    if (submit) submit.disabled = true;
    let secret = "";
    try {
      const domainInput = form.querySelector("[data-vault-domain]");
      const accountInput = form.querySelector("[data-vault-login]");
      const passwordInput = form.querySelector("[data-vault-password]");
      const origin = originFor(domainInput?.value);
      const account = String(accountInput?.value || "").trim();
      secret = String(passwordInput?.value || "");
      let credentialRef = form.dataset.vaultCredentialRef || "";
      if (!credentialRef) {
        if (!origin || !account || !secret) throw new Error(messages.fields);
        if (account.length > 254) throw new Error(messages.account);
        const stored = await ext.runtime.sendMessage({
          cmd: "vault_entry_store",
          origin,
          account,
          label: (String(form.dataset.siteName || "AI Worker") + " · " + String(form.dataset.roleKey || "specialist")).slice(0, 80),
          secret,
        });
        if (!stored?.ok || !stored.credential_ref) throw new Error(messages[stored?.code] || messages.unavailable);
        credentialRef = stored.credential_ref;
        form.dataset.vaultCredentialRef = credentialRef;
        if (accountInput) { accountInput.value = ""; accountInput.required = false; }
        if (passwordInput) { passwordInput.value = ""; passwordInput.required = false; }
      }
      secret = "";
      const body = new URLSearchParams();
      const csrf = form.querySelector('[name="_token"]')?.value;
      if (csrf) body.set("_token", csrf);
      body.set("site_domain", domainInput?.value || "");
      body.set("vault_credential_ref", credentialRef);
      if (form.querySelector('[name="tenant_wide"]')?.checked) body.set("tenant_wide", "1");
      const response = await fetch(form.dataset.postUrl, {
        method: "POST",
        credentials: "same-origin",
        headers: { "Accept": "application/json", "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8", "X-Requested-With": "XMLHttpRequest" },
        body,
      });
      const result = await response.json();
      if (!response.ok || !result?.ok) throw new Error(result?.message || messages.unavailable);
      document.dispatchEvent(new CustomEvent("aiworker:specialist-vault-saved", {
        detail: { roleKey: String(form.dataset.roleKey || ""), message: String(result.message || "") },
      }));
    } catch (error) {
      feedback(form, String(error?.message || messages.unavailable), true);
      if (submit) submit.disabled = false;
    } finally {
      secret = "";
      form.dataset.busy = "0";
    }
  }, true);

  for (const form of document.querySelectorAll("form[data-specialist-vault-login]")) {
    form.dataset.vaultReady = "1";
    const submit = form.querySelector("[data-vault-submit]");
    if (submit) submit.disabled = false;
  }
  document.dispatchEvent(new CustomEvent("aiworker:specialist-vault-ready"));
})();
