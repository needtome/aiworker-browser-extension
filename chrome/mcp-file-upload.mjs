const UPLOAD_WORDS = /(?:загруз|выбрать|добав|картин|изображ|фото|облож|перетащ|\b(?:upload(?:ed)?|choose\s+files?|add\s+image|photo|image|picture|file|drop)\b)/i;
const DROPZONE_WORDS = /(?:drop[\s_-]?(?:zone|area)|drag[\s_-]?drop|file[\s_-]?drop|upload[\s_-]?area|перетащ|област[ьи].{0,20}(?:файл|загруз))/i;

export function isUploadTargetRef(ref) {
  const tag = `${ref?.tag || ""}`.toLowerCase();
  if (tag === "input" && `${ref?.type || ""}`.toLowerCase() === "file") return true;
  if (tag === "label") return true;
  return UPLOAD_WORDS.test(`${ref?.name || ref?.label || ""}`)
    && (ref?.role === "button" || ["button", "div", "span", "a"].includes(tag));
}

/** Runs in the page world. Probe mode never opens a picker or dispatches events. */
export const MCP_FILE_UPLOAD = async (args = {}) => {
  const fail = (code) => ({ error: code, code, stage: code });
  const uploadWords = /(?:загруз|выбрать|добав|картин|изображ|фото|облож|перетащ|\b(?:upload(?:ed)?|choose\s+files?|add\s+image|photo|image|picture|file|drop)\b)/i;
  const dropzoneWords = /(?:drop[\s_-]?(?:zone|area)|drag[\s_-]?drop|file[\s_-]?drop|upload[\s_-]?area|перетащ|област[ьи].{0,20}(?:файл|загруз))/i;
  const mode = args.mode || "insert";
  if (location.href !== args.expectedUrl || location.origin !== args.expectedOrigin) return fail("navigation_changed");

  const all = document.querySelectorAll(args.selector || "*");
  const target = all[Number(args.index) || 0];
  if (!target?.isConnected) return fail("not_file_input");
  const targetName = `${target.innerText || target.textContent || ""} ${target.getAttribute?.("aria-label") || ""} ${target.getAttribute?.("title") || ""}`;
  const win = document.defaultView || globalThis;
  const isFileInput = (element) => element?.isConnected && element.tagName === "INPUT"
    && `${element.getAttribute("type") || ""}`.toLowerCase() === "file";
  const fileInputs = (root) => root ? [...root.querySelectorAll('input[type="file"]')].filter(isFileInput) : [];
  const one = (items) => {
    const unique = [...new Set(items.filter(isFileInput))];
    return unique.length === 1 ? unique[0] : null;
  };
  const relatedInputFrom = (items) => {
    const image = /(?:картин|изображ|фото|облож|image|photo|picture)/i.test(targetName);
    const video = /(?:видео|ролик|video)/i.test(targetName);
    const audio = /(?:аудио|звук|audio)/i.test(targetName);
    const hint = image ? /image\//i : video ? /video\//i : audio ? /audio\//i : null;
    if (!hint) return one(items);
    const matches = [...new Set(items.filter(isFileInput))].filter((input) => hint.test(input.accept || ""));
    return matches.length === 1 ? matches[0] : null;
  };
  const labelInput = (label) => label?.tagName === "LABEL"
    ? (isFileInput(label.control) ? label.control : one(fileInputs(label))) : null;
  const markedUploadContainer = (element) => /(?:upload|drop|file|image|photo|картин|файл|загруз)/i
    .test(`${element.id || ""} ${element.className || ""} ${element.getAttribute?.("data-testid") || ""} ${element.getAttribute?.("data-dropzone") || ""}`);
  const relatedInput = () => {
    if (isFileInput(target)) return target;

    const labels = new Set();
    if (target.tagName === "LABEL") labels.add(target);
    const enclosingLabel = target.closest?.("label");
    if (enclosingLabel) labels.add(enclosingLabel);
    if (target.id) for (const label of document.querySelectorAll("label[for]")) if (label.htmlFor === target.id) labels.add(label);
    for (const label of labels) {
      const input = labelInput(label);
      if (input) return input;
    }

    for (const id of `${target.getAttribute?.("aria-controls") || ""} ${target.getAttribute?.("data-target") || ""}`.match(/[A-Za-z][\w:.-]*/g) || []) {
      const input = document.getElementById(id);
      if (isFileInput(input)) return input;
    }

    for (let ancestor = target.parentElement, depth = 0; ancestor && depth < 6; ancestor = ancestor.parentElement, depth++) {
      if (!markedUploadContainer(ancestor)) continue;
      const input = relatedInputFrom(fileInputs(ancestor));
      if (input) return input;
    }

    const form = target.closest?.("form");
    return relatedInputFrom(fileInputs(form));
  };
  const dropZone = () => {
    for (let element = target, depth = 0; element && depth < 7; element = element.parentElement, depth++) {
      const markers = `${element.id || ""} ${element.className || ""} ${element.getAttribute?.("data-testid") || ""} ${element.getAttribute?.("data-dropzone") || ""} ${element.getAttribute?.("aria-label") || ""}`;
      if (dropzoneWords.test(markers)) return element;
    }
    return null;
  };

  const input = relatedInput();
  const zone = dropZone();
  const canActivate = uploadWords.test(targetName) && target.tagName !== "INPUT"
    && !(target.tagName === "BUTTON" && target.form && target.type === "submit");
  const method = input ? "input" : zone ? "drop" : canActivate ? "click" : null;
  if (mode === "probe") return method ? { method } : fail("not_file_input");
  if (mode !== "insert" || !method) return fail("not_file_input");

  let bytes;
  try {
    const binary = atob(args.data_base64 || "");
    bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  } catch { return fail("bad_type"); }
  if (!bytes.length || bytes.length !== Number(args.size)) return fail("readback_mismatch");

  const selectedFile = () => new win.File([bytes], args.name, { type: args.mime });
  const readFile = async (file) => {
    let actualHash = null;
    try {
      const digest = await crypto.subtle.digest("SHA-256", await file.arrayBuffer());
      actualHash = [...new Uint8Array(digest)].map((v) => v.toString(16).padStart(2, "0")).join("");
    } catch { /* SubtleCrypto is not exposed on every page origin. */ }
    const readback = { name: file.name, size: file.size, mime: file.type || "", sha256: actualHash };
    if (readback.name !== args.name || readback.size !== Number(args.size) || readback.mime !== args.mime
      || (actualHash && actualHash !== args.sha256)) return { ...fail("readback_mismatch"), readback };
    return { readback, hash_verified: actualHash !== null };
  };
  const assign = async (fileInput) => {
    if (!isFileInput(fileInput)) return fail("not_file_input");
    try {
      const Transfer = win.DataTransfer || globalThis.DataTransfer;
      if (typeof Transfer !== "function") return fail("cancelled");
      const file = selectedFile(), transfer = new Transfer();
      transfer.items.add(file);
      fileInput.files = transfer.files;
      const selected = fileInput.files?.[0];
      if (!selected) return fail("cancelled");
      fileInput.dispatchEvent(new win.Event("input", { bubbles: true, composed: true }));
      fileInput.dispatchEvent(new win.Event("change", { bubbles: true, composed: true }));
      return await readFile(selected);
    } catch (error) { return fail(error?.name === "AbortError" ? "cancelled" : "cancelled"); }
  };
  const dispatchDrop = async (dropTarget) => {
    try {
      const Transfer = win.DataTransfer || globalThis.DataTransfer;
      if (typeof Transfer !== "function") return fail("cancelled");
      const file = selectedFile(), transfer = new Transfer();
      transfer.items.add(file);
      try { transfer.effectAllowed = "copy"; transfer.dropEffect = "copy"; } catch { }
      for (const type of ["dragenter", "dragover", "drop"]) {
        let event;
        try { event = new win.DragEvent(type, { bubbles: true, cancelable: true, composed: true, dataTransfer: transfer }); }
        catch {
          event = new win.Event(type, { bubbles: true, cancelable: true, composed: true });
          Object.defineProperty(event, "dataTransfer", { value: transfer });
        }
        dropTarget.dispatchEvent(event);
      }
      const result = await readFile(file);
      return result.error ? result : { ...result, delivery: "drop" };
    } catch (error) { return fail(error?.name === "AbortError" ? "cancelled" : "cancelled"); }
  };

  if (input) return assign(input);
  if (method === "drop") return dispatchDrop(zone);

  let prototype = win.HTMLInputElement?.prototype;
  while (prototype && !Object.hasOwn(prototype, "click")) prototype = Object.getPrototypeOf(prototype);
  const descriptor = prototype && Object.getOwnPropertyDescriptor(prototype, "click");
  if (!descriptor || typeof descriptor.value !== "function" || !descriptor.configurable) return fail("not_file_input");
  const inputPrototype = win.HTMLInputElement?.prototype;
  const showPickerDescriptor = inputPrototype && Object.getOwnPropertyDescriptor(inputPrototype, "showPicker");
  let clickedInput = null, addedInputs = [];
  const originalClick = descriptor.value;
  const originalShowPicker = showPickerDescriptor?.value;
  const captureClick = (event) => {
    if (!isFileInput(event.target)) return;
    clickedInput = event.target;
    event.preventDefault();
  };
  const observer = win.MutationObserver ? new win.MutationObserver((records) => {
    for (const record of records) for (const node of record.addedNodes || []) {
      if (isFileInput(node)) addedInputs.push(node);
      if (node.querySelectorAll) addedInputs.push(...fileInputs(node));
    }
  }) : null;
  try {
    Object.defineProperty(prototype, "click", { ...descriptor, value: function (...clickArgs) {
      if (`${this?.getAttribute?.("type") || ""}`.toLowerCase() === "file") { clickedInput = this; return; }
      return originalClick.apply(this, clickArgs);
    } });
    if (showPickerDescriptor?.configurable && typeof originalShowPicker === "function") {
      Object.defineProperty(inputPrototype, "showPicker", { ...showPickerDescriptor, value: function (...pickerArgs) {
        if (`${this?.getAttribute?.("type") || ""}`.toLowerCase() === "file") { clickedInput = this; return; }
        return originalShowPicker.apply(this, pickerArgs);
      } });
    }
    document.addEventListener("click", captureClick, true);
    observer?.observe(document.documentElement, { childList: true, subtree: true });
    target.click();
    await Promise.resolve();
  } catch { return fail("not_file_input"); }
  finally {
    observer?.disconnect();
    document.removeEventListener("click", captureClick, true);
    if (showPickerDescriptor?.configurable && typeof originalShowPicker === "function") Object.defineProperty(inputPrototype, "showPicker", showPickerDescriptor);
    Object.defineProperty(prototype, "click", descriptor);
  }

  const dynamicInput = isFileInput(clickedInput) ? clickedInput : one(addedInputs);
  if (dynamicInput) return assign(dynamicInput);
  const fallbackZone = zone || dropZone();
  return fallbackZone ? dispatchDrop(fallbackZone) : fail("not_file_input");
};
