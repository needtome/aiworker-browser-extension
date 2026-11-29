/** Executed in the handed-over page; never reads control values. */
export function showHandoverFieldInPage(ref) {
  const locator = typeof ref === "string" ? { selector: ref } : (ref || {});
  const selector = String(locator.selector || "");
  let element = null;
  try {
    if (selector.startsWith("xpath=") || /^(\/\/|\.\/|\()/.test(selector)) {
      const matches = document.evaluate(selector.replace(/^xpath=/, ""), document, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null);
      if (matches.snapshotLength === 1) element = matches.snapshotItem(0);
    } else if (selector) {
      const matches = document.querySelectorAll(selector);
      if (matches.length === 1) element = matches[0];
    }
  } catch { }

  if (!element && locator.role && locator.name) {
    const selectors = { button: "button,[role=button]", link: "a[href],[role=link]", textbox: "input:not([type=hidden]),textarea,[contenteditable=true],[role=textbox]",
      combobox: "select,input,[role=combobox]", checkbox: "input[type=checkbox],[role=checkbox]", radio: "input[type=radio],[role=radio]" };
    const matches = [...document.querySelectorAll(selectors[locator.role] || "[role]")].filter((node) => {
      const role = node.getAttribute("role") || ({ A: "link", BUTTON: "button", TEXTAREA: "textbox", SELECT: "combobox",
        INPUT: ["checkbox", "radio"].includes(String(node.type || "").toLowerCase()) ? String(node.type).toLowerCase() : "textbox" }[node.tagName] || "");
      const names = [node.getAttribute("aria-label"), node.getAttribute("name"), node.getAttribute("placeholder"), node.getAttribute("title"),
        ...(node.labels ? [...node.labels].map((label) => label.textContent) : []), node.innerText || node.textContent]
        .map((name) => String(name || "").trim()).filter(Boolean);
      return role === locator.role && names.includes(locator.name);
    });
    if (matches.length === 1) element = matches[0];
  }
  if (!element || !element.getClientRects().length) return false;
  element.scrollIntoView({ block: "center", inline: "center", behavior: "smooth" });
  const old = element.style.outline; element.style.outline = "3px solid #e11d48";
  setTimeout(() => { if (element.isConnected) element.style.outline = old; }, 2500);
  return true;
}
