
(function () {
  "use strict";

  const CONFIG = {
    manifestURL: "https://mi-app-updates.pages.dev/manifest.json",
    appId: "fix-piano",
    currentVersion: "1.0.0",
    timeout: 30000
  };

  const STORAGE_KEY = "fixpiano_ota_installed";
  let callbackCounter = 0;

  function bridgeReady() {
    return !!(
      window.iappyx &&
      iappyx.httpClient &&
      iappyx.storage &&
      typeof iappyx.storage.saveFile === "function"
    );
  }

  function nativeRequest(url) {
    return new Promise((resolve, reject) => {
      const id = "ota_" + (++callbackCounter);

      window._iappyxCb = window._iappyxCb || {};

      const timer = setTimeout(() => {
        delete window._iappyxCb[id];
        reject(new Error("Tiempo de espera agotado"));
      }, CONFIG.timeout);

      window._iappyxCb[id] = function (result) {
        clearTimeout(timer);
        delete window._iappyxCb[id];

        if (!result || !result.ok || result.status >= 400) {
          reject(new Error("Error descargando: " + url));
          return;
        }

        resolve(result.body);
      };

      try {
        iappyx.httpClient.request(
          JSON.stringify({
            url: url,
            method: "GET",
            timeout: CONFIG.timeout
          }),
          id
        );
      } catch (error) {
        clearTimeout(timer);
        delete window._iappyxCb[id];
        reject(error);
      }
    });
  }

  async function sha256(content) {
    if (!crypto.subtle) {
      throw new Error("SHA-256 no disponible en este WebView");
    }

    const bytes = new TextEncoder().encode(content);
    const digest = await crypto.subtle.digest("SHA-256", bytes);

    return Array.from(new Uint8Array(digest))
      .map(b => b.toString(16).padStart(2, "0"))
      .join("");
  }

  function compareVersions(a, b) {
    const A = String(a).split(".").map(Number);
    const B = String(b).split(".").map(Number);

    for (let i = 0; i < Math.max(A.length, B.length); i++) {
      const x = A[i] || 0;
      const y = B[i] || 0;

      if (x > y) return 1;
      if (x < y) return -1;
    }

    return 0;
  }

  function executeModule(code) {
    const script = document.createElement("script");
    script.textContent = code;
    document.head.appendChild(script);
  }

  async function activateCached() {
    let installed = iappyx.load(STORAGE_KEY);

    if (!installed) return;

    try {
      installed = JSON.parse(installed);

      for (const file of installed.files || []) {
        const code = iappyx.storage.loadFile(file.name);

        if (code) executeModule(code);
      }
    } catch (error) {
      console.error("[OTA] Error activando módulos:", error);
    }
  }

  async function checkUpdate() {
    const body = await nativeRequest(CONFIG.manifestURL);
    const manifest = JSON.parse(body);

    if (manifest.appId !== CONFIG.appId) {
      throw new Error("Manifiesto de otra aplicación");
    }

    if (compareVersions(manifest.minimumClientVersion, CONFIG.currentVersion) > 0) {
      throw new Error("Esta actualización necesita una versión más reciente del APK");
    }

    if (compareVersions(manifest.version, CONFIG.currentVersion) <= 0) {
      return { updated: false, message: "No hay actualizaciones nuevas" };
    }

    if (!Array.isArray(manifest.files)) {
      throw new Error("Lista de archivos inválida");
    }

    const downloaded = [];

    for (const file of manifest.files) {
      if (!file.name || !file.url || !/^[a-f0-9]{64}$/i.test(file.sha256)) {
        throw new Error("Entrada de archivo inválida");
      }

      const code = await nativeRequest(file.url);
      const actualHash = await sha256(code);

      if (actualHash.toLowerCase() !== file.sha256.toLowerCase()) {
        throw new Error("Hash incorrecto: " + file.name);
      }

      downloaded.push({
        name: file.name,
        code: code
      });
    }

    // Guardar solo después de verificar todos los archivos.
    for (const file of downloaded) {
      iappyx.storage.saveFile(file.name, file.code);
    }

    iappyx.save(STORAGE_KEY, JSON.stringify({
      version: manifest.version,
      files: downloaded.map(file => ({ name: file.name }))
    }));

    // Activar los módulos descargados.
    for (const file of downloaded) {
      executeModule(file.code);
    }

    return {
      updated: true,
      version: manifest.version
    };
  }

  async function start() {
    let attempts = 0;

    while (!bridgeReady() && attempts < 60) {
      await new Promise(resolve => setTimeout(resolve, 500));
      attempts++;
    }

    if (!bridgeReady()) {
      console.error("[OTA] Puente iappyxOS no disponible");
      return;
    }

    await activateCached();

    try {
      const result = await checkUpdate();
      console.log("[OTA]", result.message || result);
    } catch (error) {
      console.error("[OTA]", error.message);
    }
  }

  window.FixPianoOTA = {
    start,
    checkUpdate,
    activateCached
  };

  start();
})();
