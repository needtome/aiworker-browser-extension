import { template } from "./program/values.mjs";

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/u;
const fail = (message, code = "STEP_FAILED") => Object.assign(new Error(message), { code });

async function httpsOrigin(driver) {
  let page;
  try { page = new URL(await driver.url()); } catch { throw fail("Нужна открытая страница сайта регистрации."); }
  if (page.protocol !== "https:" || !page.hostname || page.username || page.password)
    throw fail("Vault работает только на безопасном HTTPS-сайте.");
  return page.origin;
}

/** Browser-only registration operations. Password values remain inside the extension and the page driver. */
export function createRegistrationSteps({ vault, driver, job, ownerHandoff, now = () => Date.now(), pollMs = 800 } = {}) {
  return {
    async vault_generate_password(step, interpreter) {
      if (!vault?.generateUnique || !vault?.appendEntry || !driver?.setPasswordValue)
        throw fail("Откройте и разблокируйте vault расширения, затем повторите.", "FATAL");
      const origin = await httpsOrigin(driver);
      const account = template(step.account || "", interpreter.vars).trim();
      if (!EMAIL.test(account)) throw fail("Укажите email владельца для логина на этом сайте.");
      const selector = `${step.selector || ""}`.trim();
      if (!selector) throw fail("В сценарии не указан селектор password-поля.", "FATAL");
      const contactId = Number(interpreter.vars?.item?.contact_id || interpreter.vars?.item?.id) || 0;
      const operationId = `registration:${Number(job?.task_id) || 0}:${contactId}:${origin}`.slice(0, 120);
      let entry = vault.operationEntry?.(operationId) || null;
      let generated = "";
      try {
        if (!entry) {
          generated = await vault.generateUnique(origin);
          const label = template(step.label || `Регистрация на ${origin}`, interpreter.vars).trim().slice(0, 80) || `Регистрация на ${origin}`;
          const stored = await vault.appendEntry({ origin, account, label, secret: generated, operationId });
          entry = stored?.entry || null;
        }
        if (!entry?.secret) throw fail("Vault не вернул сохранённую запись для сайта.", "FATAL");
        if (entry.origin !== origin || `${entry.account || ""}`.toLocaleLowerCase() !== account.toLocaleLowerCase())
          throw fail("В vault уже есть запись этой операции с другим сайтом или email.", "FATAL");
        await driver.setPasswordValue(selector, entry.secret);
        const credentialRef = entry.credential_ref || await vault.credentialRef(entry);
        interpreter.vars[step.into || "vault"] = { credential_ref: credentialRef, origin, account };
      } finally {
        generated = "";
        entry = null;
      }
    },

    async vault_fill_login(step, interpreter) {
      if (!vault?.find || !driver?.setPasswordValue || !driver?.setValue)
        throw fail("Откройте и разблокируйте vault расширения, затем повторите.", "FATAL");
      const origin = await httpsOrigin(driver);
      const credentialRef = template(step.credential_ref || "", interpreter.vars).trim();
      const account = template(step.account || "", interpreter.vars).trim();
      let found = await vault.find({ origin, ...(credentialRef ? { credential_ref: credentialRef } : { account }) });
      const accountSelector = `${step.account_selector || ""}`.trim();
      const passwordSelector = `${step.password_selector || ""}`.trim();
      if (!accountSelector || !passwordSelector) throw fail("В сценарии не указаны поля логина и пароля.", "FATAL");
      try {
        await driver.setValue(accountSelector, found.entry.account);
        await driver.setPasswordValue(passwordSelector, found.entry.secret);
        interpreter.vars[step.into || "vault"] = { credential_ref: found.credential_ref, origin, account: found.entry.account };
      } finally {
        found = null;
      }
    },

    async await_owner(step, interpreter) {
      if (!ownerHandoff?.begin || !ownerHandoff?.action || !ownerHandoff?.end)
        throw fail("Передача владельцу доступна только в подключённом расширении.", "FATAL");
      const before = await driver.url();
      const origin = await httpsOrigin(driver);
      const timeoutMs = Math.max(1, Math.min(120, Number(step.timeout_minutes) || 20)) * 60_000;
      const successText = template(step.success_text || "", interpreter.vars).trim().toLocaleLowerCase();
      const deadline = now() + timeoutMs;
      let result = { status: "awaiting_owner", detected_by: "timeout" };
      await ownerHandoff.begin({ site: new URL(origin).hostname, url: before, timeout_minutes: Math.ceil(timeoutMs / 60_000) });
      try {
        while (now() < deadline) {
          interpreter.checkStop?.();
          const action = ownerHandoff.action();
          if (action === "done") { result = { status: "done", detected_by: "owner" }; break; }
          if (action === "skip") { result = { status: "skipped", detected_by: "owner" }; break; }
          const current = await driver.url();
          if (current !== before) { result = { status: "done", detected_by: "url" }; break; }
          if (successText) {
            const text = `${await driver.pageText() || ""}`.toLocaleLowerCase();
            if (text.includes(successText)) { result = { status: "done", detected_by: "success_text" }; break; }
          }
          interpreter.checkStop?.();
          await interpreter.human.wait(Math.min(pollMs, Math.max(1, deadline - now())));
        }
      } finally {
        await ownerHandoff.end();
      }
      interpreter.vars[step.into || "owner_result"] = { ...result };
    },
  };
}
