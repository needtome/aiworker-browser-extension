/** Popup copy for attachment permission requests in the browser UI language. */
export function attachmentPermissionText(language, domains) {
  const lang = `${language || "ru"}`.toLowerCase().split(/[-_]/)[0];
  const hosts = (domains || []).join(", ");
  const messages = {
    ru: `Для чтения вложения вашему ИИ нужен доступ только к ${hosts}. Разрешите этот сайт кнопкой ниже, затем повторите attachment_read.`,
    en: `To read this attachment, your AI needs access only to ${hosts}. Grant this site below, then retry attachment_read.`,
    uk: `Щоб прочитати вкладення, вашому ШІ потрібен доступ лише до ${hosts}. Надайте доступ до цього сайту кнопкою нижче, а потім повторіть attachment_read.`,
  };
  return messages[lang] || messages.ru;
}
