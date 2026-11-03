# AI Worker — tasks in your browser

Browser extension for [AI Worker (kra.name)](https://kra.name/): it runs your AI employee's web tasks **in your own browser** — with your site logins and your IP, in a separate background tab. Only step results (what the task extracted and saved, and its log) are sent to kra.name — never cookies, passwords or whole pages.

Current version: **0.10.32**.

| Browser | Package |
|---|---|
| Chrome, Edge, Brave, Opera, Yandex Browser | [aiworker-chrome.zip](https://github.com/needtome/aiworker-browser-extension/releases/latest/download/aiworker-chrome.zip) · folder [chrome/](chrome/) |
| Firefox | [aiworker-firefox.zip](https://github.com/needtome/aiworker-browser-extension/releases/latest/download/aiworker-firefox.zip) · folder [firefox/](firefox/) |

## Install

**Chrome / Edge / other Chromium browsers**
1. Download `aiworker-chrome.zip` and unzip it into a folder you will keep (do not delete it — the browser loads the extension from it).
2. Open `chrome://extensions` (Edge: `edge://extensions`) and turn on **Developer mode**.
3. Click **Load unpacked** and choose the unzipped folder.

**Firefox**
1. Download `aiworker-firefox.zip`.
2. Open `about:debugging#/runtime/this-firefox` → **Load Temporary Add-on…** and choose the zip (or `manifest.json` inside the unzipped folder). Firefox keeps such an add-on until restart; the signed version will be published on addons.mozilla.org.

## Connect

Open your AI Worker panel → **Браузеры / Browsers** → **Подключить браузер / Connect browser**. If the extension is not picked up automatically, copy the pairing code from that page into the extension popup. After that the browser receives your tasks on its own; disconnect it in the same section at any time.

---

## Установка (RU)

Скачайте пакет для своего браузера (Chrome, Edge и другие на Chromium — `aiworker-chrome.zip`, Firefox — `aiworker-firefox.zip`), распакуйте в постоянную папку, откройте `chrome://extensions` / `edge://extensions`, включите «Режим разработчика» и нажмите «Загрузить распакованное». Затем в панели AI Worker → «Браузеры» → «Подключить браузер»; если расширение не подхватилось само — введите код из панели в окне расширения.

License: MIT.
