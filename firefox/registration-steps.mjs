import { getPath, hostAllowed, template } from "./program/values.mjs";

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
      const selectors = [...new Set([selector, ...(Array.isArray(step.confirm_selectors) ? step.confirm_selectors : [])].map((value) => `${value || ""}`.trim()).filter(Boolean))].slice(0, 5);
      if (!selector || selectors.length < 1) throw fail("В сценарии не указан селектор password-поля.", "FATAL");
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
        for (const target of selectors) await driver.setPasswordValue(target, entry.secret);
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
      const mailSearchStartedAt = new Date(now()).toISOString();
      const deadline = now() + timeoutMs;
      let result = { status: "awaiting_owner", detected_by: "timeout" };
      const details = getPath(interpreter.vars, step.details || "form") || {};
      if (details.status && details.status !== "filled") {
        const captchaOnly = details.status === "blocked" && /captcha/iu.test(`${details.reason || ""}`)
          && Array.isArray(details.filled) && details.filled.length > 0 && (!Array.isArray(details.missing) || details.missing.length === 0);
        if (!captchaOnly) {
          interpreter.vars[step.into || "owner_result"] = { status: "needs_owner", reason: `${details.reason || "Форма регистрации не заполнена автоматически."}`.slice(0, 500) };
          return;
        }
      }
      const item = interpreter.vars?.item && typeof interpreter.vars.item === "object" ? interpreter.vars.item : {};
      const ownerActions = (Array.isArray(details.owner_actions) ? details.owner_actions : []).filter((value) => typeof value === "string").slice(0, 12);
      if (details.status === "blocked" && /captcha/iu.test(`${details.reason || ""}`) && !ownerActions.some((value) => /финальн|отправ|submit/iu.test(value)))
        ownerActions.push("Нажмите финальную кнопку отправки формы.");
      await ownerHandoff.begin({ site: new URL(origin).hostname, url: before, timeout_minutes: Math.ceil(timeoutMs / 60_000),
        owner_actions: ownerActions,
        filled: (Array.isArray(details.filled) ? details.filled : []).filter((value) => typeof value === "string").slice(0, 20),
        contact_id: Number(item.contact_id || item.id) || null, generation: Number(item.audience_generation) || 1, step_path: interpreter.currentStep?.path || "await_owner" });
      try {
        while (now() < deadline) {
          interpreter.checkStop?.();
          const action = ownerHandoff.action();
          if (action === "done") {
            const ownerTurn = ownerHandoff.ownerTurn?.();
            result = { status: "done", detected_by: "owner", started_at: mailSearchStartedAt, ...(ownerTurn ? { owner_turn: ownerTurn } : {}) };
            break;
          }
          if (action === "skip") { result = { status: "skipped", detected_by: "owner" }; break; }
          const current = await driver.url();
          if (current !== before) { result = { status: "done", detected_by: "url", started_at: mailSearchStartedAt }; break; }
          if (successText) {
            const text = `${await driver.pageText() || ""}`.toLocaleLowerCase();
            if (text.includes(successText)) { result = { status: "done", detected_by: "success_text", started_at: mailSearchStartedAt }; break; }
          }
          interpreter.checkStop?.();
          await interpreter.human.wait(Math.min(pollMs, Math.max(1, deadline - now())));
        }
      } finally {
        await ownerHandoff.end();
      }
      interpreter.vars[step.into || "owner_result"] = { ...result };
    },

    async email_confirm_wait(step, interpreter) {
      const owner = getPath(interpreter.vars, step.owner_result || "owner_result") || {};
      if (owner.status === "skipped") {
        interpreter.vars[step.into || "email_result"] = { status: "skipped", reason: "Владелец пропустил эту площадку." };
        return;
      }
      if (owner.status !== "done") {
        interpreter.vars[step.into || "email_result"] = { status: "needs_owner", reason: owner.status === "awaiting_owner"
          ? "Владелец не завершил регистрацию за отведённое время." : owner.reason || "Регистрация ещё не передана владельцем." };
        return;
      }
      if (typeof interpreter.api?.emailConfirm !== "function") {
        interpreter.vars[step.into || "email_result"] = { status: "needs_owner", reason: "Исполнитель не поддерживает чтение подтверждения почты." };
        return;
      }
      const item = interpreter.vars?.item && typeof interpreter.vars.item === "object" ? interpreter.vars.item : {};
      const contactId = Number(item.contact_id || item.id) || 0;
      if (!contactId) {
        interpreter.vars[step.into || "email_result"] = { status: "failed", reason: "Не найдена строка текущей площадки." };
        return;
      }
      const timeoutMs = Math.max(1, Math.min(60, Number(step.timeout_minutes) || 10)) * 60_000;
      const pollMs = Math.max(5, Math.min(120, Number(step.poll_seconds) || 20)) * 1000;
      const startedAt = typeof owner.started_at === "string" && Number.isFinite(Date.parse(owner.started_at))
        ? owner.started_at : new Date(now()).toISOString();
      const deadline = now() + timeoutMs;
      let transientError = "";
      while (now() < deadline) {
        interpreter.checkStop?.();
        let boardUrl = "";
        try { boardUrl = await driver.url(); } catch {}
        let result;
        try {
          result = await interpreter.api.emailConfirm({ contact_id: contactId, generation: Number(item.audience_generation) || 1, board_url: boardUrl,
            started_at: startedAt, from_hint: template(step.from_hint || "", interpreter.vars).trim(),
            subject_hint: template(step.subject_hint || "", interpreter.vars).trim(), step_path: interpreter.currentStep?.path || "email_confirm_wait" });
        } catch (error) { transientError = `${error?.message || error}`.slice(0, 240); }
        if (result?.error) { transientError = `${result.error}`.slice(0, 240); result = null; }
        else if (result?.status) transientError = "";
        if (result?.status === "needs_owner" || result?.status === "link_not_found" || result?.status === "failed") {
          interpreter.vars[step.into || "email_result"] = { status: result.status, reason: result.reason || "Не удалось проверить подтверждающее письмо." };
          return;
        }
        if (result?.status === "link_found") {
          const link = `${result.confirmation_link || ""}`;
          let target;
          try { target = new URL(link); } catch {}
          if (!target || target.protocol !== "https:" || target.username || target.password || !hostAllowed(target.href, interpreter.job?.domains || job?.domains || [])) {
            interpreter.vars[step.into || "email_result"] = { status: "link_not_found", reason: "Ядро вернуло ссылку подтверждения вне сайтов задания." };
            return;
          }
          try {
            await driver.goto(link, { timeout: 45000 });
            await interpreter.human.wait(Math.min(1500, pollMs));
            const page = `${await driver.pageText() || ""}`.toLocaleLowerCase();
            const expected = template(step.success_text || "", interpreter.vars).trim().toLocaleLowerCase();
            const expiredOrNegative = /(?:\b(?:not|isn't|isnt|never|unverified|unconfirmed|expired|expiry|expires|invalid)\b.{0,70}\b(?:account|email|e-mail|address|link|activation)|\b(?:account|email|e-mail|address|link|activation)\b.{0,70}\b(?:not|isn't|isnt|never|unverified|unconfirmed|expired|expiry|expires|invalid)\b|(?:не\s+(?:подтвержд|проверен|актив)|(?:срок|ссылка).{0,50}(?:ист[её]к|недейств)|просроченн)|(?:не\s+(?:підтвердж|перевір|актив)|(?:термін|посилан).{0,50}(?:минув|закінчив|простроч)|недійсн))/iu.test(page);
            const positive = /(?:\b(?:account|email|e-mail|address)\b.{0,50}\b(?:active|activated|confirmed|verified)\b|\b(?:active|activated|confirmed|verified)\b.{0,50}\b(?:account|email|e-mail|address)\b|(?:аккаунт|почт[а-яё]*|адрес).{0,50}(?:активирован|активна|активен|подтвержд[её]н[а-яё]*|проверен[а-яё]*)|(?:акаунт|електронн[а-яіїєґ ]*пошт[а-яіїєґ]*|адрес).{0,50}(?:активован[а-яіїєґ]*|підтверджен[а-яіїєґ]*|перевірен[а-яіїєґ]*))/iu.test(page);
            const success = !expiredOrNegative && (expected ? page.includes(expected) : positive);
            interpreter.vars[step.into || "email_result"] = success
              ? { status: "registered", reason: "Почта подтверждена, сайт показывает успешную активацию.", received_at: result.received_at || null, activation_success: true }
              : { status: "needs_owner", reason: "Ссылка открыта, но сайт не показал подтверждение успешной активации.", received_at: result.received_at || null, activation_success: false };
          } catch (error) {
            interpreter.vars[step.into || "email_result"] = { status: "failed", reason: `Не удалось открыть ссылку подтверждения: ${`${error?.message || error}`.slice(0, 180)}` };
          }
          return;
        }
        interpreter.checkStop?.();
        await interpreter.human.wait(Math.min(pollMs, Math.max(1, deadline - now())));
      }
      interpreter.vars[step.into || "email_result"] = transientError
        ? { status: "failed", reason: `Почтовый ящик не ответил: ${transientError}` }
        : { status: "email_not_received", reason: `Письмо подтверждения не пришло за ${Math.ceil(timeoutMs / 60_000)} минут.` };
    },

    async await_email(step, interpreter) {
      if (typeof interpreter.api?.awaitEmail !== "function") {
        interpreter.vars[step.into || "email_result"] = { status: "needs_owner", reason: "Исполнитель не поддерживает ожидание почты." };
        return;
      }
      // Saved registration programs used `mailbox` for the selected address before account IDs were added.
      const legacyMailbox = typeof step.mailbox === "string" ? step.mailbox.trim() : "";
      const accountId = Math.trunc(Number(step.account_id ?? step.mailbox) || 0);
      const mailboxAddress = !step.account_id && accountId < 1 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(legacyMailbox)
        ? legacyMailbox : "";
      if ((!Number.isSafeInteger(accountId) || accountId < 1) && !mailboxAddress) {
        interpreter.vars[step.into || "email_result"] = { status: "failed", reason: "Выберите подключённый почтовый ящик для шага." };
        return;
      }
      const timeoutMs = Math.max(1, Math.min(60, Number(step.timeout) || 10)) * 60_000;
      const pollMs = 15_000;
      const siteUrl = await driver.url();
      const deadline = now() + timeoutMs;
      let result;
      while (now() < deadline) {
        interpreter.checkStop?.();
        result = await interpreter.api.awaitEmail({ ...(mailboxAddress ? { mailbox_address: mailboxAddress } : { account_id: accountId }),
          from_contains: template(step.from_contains || "", interpreter.vars).trim(),
          subject_contains: template(step.subject_contains || "", interpreter.vars).trim(), body_regex: step.body_regex || "",
          timeout: Math.max(1, Math.min(60, Number(step.timeout) || 10)), site_url: siteUrl,
          step_path: interpreter.currentStep?.path || "await_email" });
        if (result?.status === "matched") {
          const value = `${result.value || ""}`;
          interpreter.protectEmailValue?.(value);
          interpreter.vars[step.into || "email_result"] = { status: "matched", kind: result.kind, value };
          return;
        }
        if (result?.status === "needs_owner" || result?.status === "owner_needed" || result?.status === "failed") {
          interpreter.vars[step.into || "email_result"] = { status: result.status, mailbox: result.mailbox || null,
            sender: result.sender || null, reason: `${result.reason || "Проверьте ожидающее письмо."}`.slice(0, 300) };
          return;
        }
        interpreter.checkStop?.();
        await interpreter.human.wait(Math.min(pollMs, Math.max(1, deadline - now())));
      }
      try {
        const finalResult = await interpreter.api.awaitEmail({ ...(mailboxAddress ? { mailbox_address: mailboxAddress } : { account_id: accountId }),
          from_contains: template(step.from_contains || "", interpreter.vars).trim(),
          subject_contains: template(step.subject_contains || "", interpreter.vars).trim(), body_regex: step.body_regex || "",
          timeout: Math.max(1, Math.min(60, Number(step.timeout) || 10)), site_url: siteUrl,
          step_path: interpreter.currentStep?.path || "await_email" });
        if (finalResult?.status === "matched" && typeof finalResult.value === "string") {
          const value = finalResult.value.trim();
          if (value.length >= 4 && value.length <= 2048 && !/[\r\n\x00-\x1f]/.test(value)) {
            interpreter.protectEmailValue?.(value);
            interpreter.vars[step.into || "email_result"] = { status: "matched", kind: finalResult.kind, value };
            return;
          }
        }
        if (["needs_owner", "owner_needed", "failed"].includes(finalResult?.status)) result = finalResult;
      } catch {}
      interpreter.vars[step.into || "email_result"] = { status: "owner_needed", mailbox: result?.mailbox || null,
        sender: result?.sender || null, reason: result?.reason || "Письмо не найдено в выбранном ящике." };
    },
  };
}
