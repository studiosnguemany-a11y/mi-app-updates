/* =========================================================
   Fix Piano — Sistema de ID, Claves Base64 y 5 Interfaces
   Archivo: pro-keys.js
   ========================================================= */
(function () {
  const SECRET_SALT = "FP2027_PRO_KEY_v1";
  const STORAGE_ID = "fp_user_id";
  const STORAGE_NAME = "fp_user_name";
  const STORAGE_PRO = "fp_pro_license";
  const STORAGE_UI = "fp_active_ui";

  const UI_LIST = [
    { id: "kawaii", name: "Kawaii 3D", tag: "GRATIS", free: true, desc: "Bordes mullidos y píldora flotante." },
    { id: "arcade", name: "Cyber Arcade", tag: "PRO", free: false, desc: "Biselado neón angular estilo retro." },
    { id: "vinyl", name: "Vinyl Editorial", tag: "PRO", free: false, desc: "Minimalista negro/crema estilo álbum." },
    { id: "bento", name: "Glass Bento OS", tag: "PRO", free: false, desc: "Cuadrícula 2 columnas + isla dinámica." },
    { id: "comic", name: "Pop Manga", tag: "PRO", free: false, desc: "Bordes negros 3px y sombras sólidas." }
  ];

  // Fecha local en formato YYYY-MM-DD
  function todayISO() {
    const d = new Date();
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, "0");
    const day = String(d.getDate()).padStart(2, "0");
    return `${y}-${m}-${day}`;
  }

  // Firma ligera para evitar edición casual del Base64
  function makeChecksum(str) {
    let h = 2166136261;
    const full = str + "|" + SECRET_SALT;
    for (let i = 0; i < full.length; i++) {
      h ^= full.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return (h >>> 0).toString(36).toUpperCase().padStart(6, "0").slice(0, 6);
  }

  function decodeBase64UTF8(b64) {
    const bin = atob(b64.trim());
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new TextDecoder().decode(bytes);
  }

  // Genera un ID único usando el nombre del jugador (ej: FP-LUIS-4829)
  function generateID(name) {
    const clean = (name || "USER")
      .toUpperCase()
      .normalize("NFD").replace(/[\u0300-\u036f]/g, "")
      .replace(/[^A-Z0-9]/g, "")
      .slice(0, 6) || "USER";
    const rand = String(Math.floor(1000 + Math.random() * 9000));
    return `FP-${clean}-${rand}`;
  }

  function getOrCreateID(playerName) {
    let id = localStorage.getItem(STORAGE_ID);
    if (!id) {
      const savedName = playerName || localStorage.getItem(STORAGE_NAME) || "USER";
      id = generateID(savedName);
      localStorage.setItem(STORAGE_ID, id);
    }
    return id;
  }

  function setPlayerNameAndRefreshID(name) {
    if (!name) return getOrCreateID();
    localStorage.setItem(STORAGE_NAME, name);
    const id = generateID(name);
    localStorage.setItem(STORAGE_ID, id);
    return id;
  }

  // Estado actual del plan Pro temporal
  function getProStatus() {
    try {
      const raw = localStorage.getItem(STORAGE_PRO);
      if (!raw) return { active: false };
      const lic = JSON.parse(raw);
      const today = todayISO();
      // Verifica que sea del mismo ID y no haya pasado su fecha de fin
      if (lic.id !== getOrCreateID()) return { active: false, reason: "id_mismatch" };
      if (lic.end && today > lic.end) {
        return { active: false, expired: true, end: lic.end };
      }
      return { active: true, id: lic.id, start: lic.start, end: lic.end };
    } catch (e) {
      return { active: false };
    }
  }

  function isProActive() {
    return getProStatus().active === true;
  }

  // Valida y activa una clave Base64 generada en generador-claves.html
  // Formato interno antes de Base64: ID|INICIO(YYYY-MM-DD)|FIN(YYYY-MM-DD)|CHECKSUM
  function activateKey(base64Key) {
    if (!base64Key || typeof base64Key !== "string") {
      return { ok: false, msg: "Pega una clave válida." };
    }
    let decoded = "";
    try {
      decoded = decodeBase64UTF8(base64Key);
    } catch (e) {
      return { ok: false, msg: "La clave no está en formato Base64 válido." };
    }

    const parts = decoded.split("|");
    if (parts.length !== 4) {
      return { ok: false, msg: "Estructura de clave incorrecta." };
    }

    const [keyID, startDate, endDate, checksum] = parts;
    const body = `${keyID}|${startDate}|${endDate}`;
    if (makeChecksum(body) !== checksum) {
      return { ok: false, msg: "Clave alterada o firma inválida." };
    }

    const myID = getOrCreateID();
    if (keyID !== myID) {
      return { ok: false, msg: `Esta clave pertenece a otro ID (${keyID}). Tu ID es ${myID}.` };
    }

    const today = todayISO();
    if (startDate !== today) {
      return {
        ok: false,
        msg: `La fecha de inicio de la clave (${startDate}) no coincide con hoy (${today}).`
      };
    }

    const license = { id: keyID, start: startDate, end: endDate, key: base64Key.trim() };
    localStorage.setItem(STORAGE_PRO, JSON.stringify(license));
    return {
      ok: true,
      msg: `Plan Pro activado para ID ${myID} hasta ${endDate}.`,
      license
    };
  }

  // Gestión de las 5 interfaces
  function getActiveUI() {
    const saved = localStorage.getItem(STORAGE_UI) || "kawaii";
    const found = UI_LIST.find(u => u.id === saved) || UI_LIST[0];
    if (!found.free && !isProActive()) return "kawaii";
    return found.id;
  }

  function applyUI(uiId) {
    const found = UI_LIST.find(u => u.id === uiId) || UI_LIST[0];
    if (!found.free && !isProActive()) {
      document.body.setAttribute("data-ui", "kawaii");
      return { ok: false, msg: "Esta interfaz es exclusiva del plan Pro." };
    }
    localStorage.setItem(STORAGE_UI, found.id);
    document.body.setAttribute("data-ui", found.id);
    return { ok: true, ui: found.id, name: found.name };
  }

  function renderUISelector(container) {
    if (!container) return;
    const pro = isProActive();
    const current = getActiveUI();
    container.innerHTML = "";
    const grid = document.createElement("div");
    grid.className = "ui-picker-grid";
    UI_LIST.forEach(item => {
      const btn = document.createElement("button");
      btn.type = "button";
      const locked = !item.free && !pro;
      btn.className = `ui-picker-card${current === item.id ? " active" : ""}${locked ? " locked" : ""}`;
      btn.innerHTML = `
        <div style="font-weight:800;font-size:14px;">${item.name}</div>
        <div style="font-size:11px;opacity:.8;margin-top:2px;">${item.tag}${locked ? " 🔒" : ""}</div>
        <div style="font-size:11px;opacity:.7;margin-top:4px;">${item.desc}</div>
      `;
      btn.onclick = () => {
        const res = applyUI(item.id);
        if (!res.ok) alert(res.msg);
        renderUISelector(container);
      };
      grid.appendChild(btn);
    });
    container.appendChild(grid);
  }

  // Exponer API global
  window.FixPianoPro = {
    UI_LIST,
    todayISO,
    getID: getOrCreateID,
    setPlayerNameAndRefreshID,
    getProStatus,
    isProActive,
    activateKey,
    getActiveUI,
    applyUI,
    renderUISelector
  };

  // Aplicar interfaz automáticamente al cargar
  document.addEventListener("DOMContentLoaded", () => {
    applyUI(getActiveUI());
  });
})();
