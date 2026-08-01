const SIGNALING_URL = '/signaling';

let localConnection, dataChannel;
let activeSession = null;
let isManuallyConnecting = !1;
let peerId = null;
let mediaSendQueue = [];
let isSendingFile = !1;
let pingIntervalId = null;
let mediaChannels = [];
let mediaReceivingChunks = {};
let lastPingReceivedTime = Date.now();
let pendingDpChunks = new Map();
let remoteProfileDp = null;

const DEFAULT_SEARCH_TIMEOUT = 120;
const MIN_SEARCH_TIMEOUT = 30;
const MAX_SEARCH_TIMEOUT = 300;
const SEARCH_INTERVAL = 3000;
const ANSWER_POLL_INTERVAL = 4000;
const CHUNK_TIMEOUT = 5000;
const MAX_RETRIES = 5;
const NUM_MEDIA_CHANNELS = 3;
const PING_INTERVAL = 10000;
const CHUNK_SIZE = 65536;
const BUFFER_THRESHOLD = 262144;
const ACK_TIMEOUT = 20000;

function getSearchTimeout() {
  const seconds = parseInt(localStorage.getItem("wl_searchTimeout"), 10);
  if (isNaN(seconds)) return DEFAULT_SEARCH_TIMEOUT * 1000;
  const clamped = Math.min(MAX_SEARCH_TIMEOUT, Math.max(MIN_SEARCH_TIMEOUT, seconds));
  return clamped * 1000;
}

let secureEnabled = !1;
let isUsingRelay = !1;

const ENCODE_DECODE_URL = SIGNALING_URL;

/* ---- Profile helpers (Name + Connection Key + Display Picture from localStorage) ---- */
const PROFILE_DP_KEY = "wl_profileDp";
const DP_MAX_BYTES = 200 * 1024;
const DP_RENDER_SIZE = 400;

function getProfileDp() {
  return localStorage.getItem(PROFILE_DP_KEY) || "";
}

function getProfile() {
  const name = (localStorage.getItem("peerName") || "").trim();
  const peerId = (localStorage.getItem("peerIds") || "").trim();
  if (
    name.length >= 3 &&
    peerId.length >= 3 &&
    !/\s/.test(name) &&
    !/\s/.test(peerId)
  ) {
    return { name: name, peerId: peerId, dp: getProfileDp() || null };
  }
  return null;
}

function getPeerName() {
  const profile = getProfile();
  return profile ? profile.name : "";
}

function getPeerId() {
  const profile = getProfile();
  return profile ? profile.peerId : "";
}

// Persistent per-user token. An offer stored by THIS browser always carries
// this id, so a browser can never mistake an offer it created for a peer's.
function getOwnSenderId() {
  let id = localStorage.getItem("wl_senderId");
  if (!id) {
    id = "wl-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 10);
    localStorage.setItem("wl_senderId", id);
  }
  return id;
}

const WL_DEFAULT_BLUE = "#2563EB";
const WL_DEFAULT_CYAN = "#06B6D4";
let wlCustomThemeColor = null;
let wlSecureSyncActive = !1;

let fileReader = new FileReader();
let currentFile = null;
let retryCounts = new Map();
let activeTransfers = new Map();
const receivedTransfers = new Map();
let nextTransferIndex = 1;
const receiverTransferIndexMap = new Map();
let pendingSendBatch = [];
let ackSafetyTimeouts = new Map();
let currentReceivingMessageId = null;
let cancelledTransfers = new Set();

$(document).ready(() => {
  $("#peerIdSubmit").click(async function (e) {
    e.preventDefault();
    if (activeSession && activeSession.active) {
      showAlert("A connection attempt is already in progress.");
      return;
    }
    const profile = getProfile();
    if (!profile) {
      showAlert("Please set up your profile first.");
      window.openProfileModal();
      return;
    }
    isManuallyConnecting = !0;
    peerId = profile.peerId;
    $("#connectionStatusPanel").removeClass("d-none");
    updateConnectionStatus("Searching...", "5", !1);
    startConnection(peerId);
  });

  $("#media-input-group").change((event) => {
    const file = event.target.files[0];
    if (file) {
      currentFile = file;
    } else {
      currentFile = null;
    }
  });

  $("#btn-send-media").click(() => {
    if (!currentFile) {
      showAlert("No file is selected!");
      $("#media-input").click();
      return;
    }

    const queueId = `queue-${Date.now()}`;
    const fileToSend = {
      file: currentFile,
      queueId: queueId,
    };

    if (isSendingFile || mediaSendQueue.length > 0) {
      showQueuedProgress(queueId, currentFile.name);
    }

    currentFile = null;
    $("#chat-file").val("");
    mediaSendQueue.push(fileToSend);

    if (!isSendingFile) {
      processNextFileInQueue();
    }
  });

  $("#reloadBtn").click(function () {
    location.reload();
  });

  $("#btn-send-text").click(async () => {
    const name = getPeerName() || "Peer";
    const rawMessage = $("#chat-message").val();
    const messageId = Date.now().toString();

    if (!rawMessage || !dataChannel || dataChannel.readyState !== "open") {
      console.warn("Cannot send text, dataChannel state:", dataChannel ? dataChannel.readyState : "undefined");
      showAlert("Please wait until the connection is established before sending a message.");
      return;
    }

    const maxInline = secureEnabled ? 2000 : 4000;
    if (rawMessage.length > maxInline) {
      sendTextAsFile(rawMessage);
      $("#chat-message").val("").focus();
      return;
    }

    try {
      let payload;
      if (secureEnabled) {
        const dictionary = Math.floor(Math.random() * 10) + 1;
        const shift = Math.floor(Math.random() * 30) + 1;
        const encrypted = await callEncode(dictionary, shift, rawMessage);
        if (!encrypted) {
          showAlert("Encryption failed — check console for details. Message not sent.");
          return;
        }
        payload = JSON.stringify({
          type: "text",
          message: encrypted,
          encrypted: !0,
          messageId,
          sender: name
        });
      } else {
        payload = JSON.stringify({
          type: "text",
          message: rawMessage,
          encrypted: !1,
          messageId,
          sender: name
        });
      }

      dataChannel.send(payload);
      displayMessage(name, rawMessage, !0, "text", null, messageId, "sent");
      $("#chat-message").val("").focus();
    } catch (error) {
      console.error("Error sending text message:", error);
      showAlert("Failed to send message. Please try again.");
    }
  });

  /* Header tap no longer cleans up signaling — cleanup now lives on Refresh. */

  /* ---- Profile Modal ---- */
  let profileCallback = null;

  window.openProfileModal = function (callback) {
    profileCallback = callback || null;
    $("#profileNameInput").val(localStorage.getItem("peerName") || "");
    $("#profileKeyInput").val(localStorage.getItem("peerIds") || "");
    $("#profile-error").addClass("d-none").text("");
    renderDpAvatar(document.getElementById("profileDpAvatar"), getProfileDp());
    $("#profileModal").modal("show");
  };

  window.ensureProfile = function (callback) {
    if (getProfile()) {
      if (typeof callback === "function") callback();
      return;
    }
    window.openProfileModal(callback);
  };

  $("#profileSaveBtn").click(function () {
    const name = $("#profileNameInput").val().trim();
    const key = $("#profileKeyInput").val().trim();
    const errEl = $("#profile-error");

    if (!name || name.length < 3) {
      errEl.text("Name must be at least 3 characters long.").removeClass("d-none");
      return;
    }
    if (!key || key.length < 3) {
      errEl.text("Connection Key must be at least 3 characters long.").removeClass("d-none");
      return;
    }
    if (/\s/.test(name)) {
      errEl.text("Name cannot contain spaces.").removeClass("d-none");
      return;
    }
    if (/\s/.test(key)) {
      errEl.text("Connection Key cannot contain spaces.").removeClass("d-none");
      return;
    }

    localStorage.setItem("peerName", name);
    localStorage.setItem("peerIds", key);
    $("#profileModal").modal("hide");
    showAlert("Profile saved.", !1);
    syncProfileWithPeer();

    const cb = profileCallback;
    profileCallback = null;
    if (typeof cb === "function") {
      setTimeout(cb, 250);
    }
  });

  /* ---- Display Picture (profile photo: pick, crop, compress, preview) ---- */

  function renderDpAvatar(avatarEl, dataUrl) {
    if (!avatarEl) return;
    avatarEl.querySelectorAll("img").forEach(function (im) {
      im.remove();
    });
    avatarEl.querySelectorAll("i").forEach(function (ic) {
      ic.remove();
    });
    if (dataUrl) {
      const el = document.createElement("img");
      el.src = dataUrl;
      el.alt = "Display picture";
      el.draggable = false;
      avatarEl.appendChild(el);
    } else {
      avatarEl.insertAdjacentHTML("afterbegin", '<i class="fas fa-user"></i>');
    }
  }

  /* ---- Freehand crop editor (canvas-based) ---- */
  const dpStageEl = document.getElementById("dpCropStage");
  const dpStageCanvas = document.getElementById("dpCropCanvas");
  const dpStageCtx = dpStageCanvas.getContext("2d");
  const dpPreviewCanvas = document.getElementById("dpCropPreviewCanvas");
  const dpPreviewCtx = dpPreviewCanvas.getContext("2d");
  const DP_CROP_HANDLE = 14;
  const DP_CROP_MIN_BOX = 40;

  let cropSrc = null;
  let cropW = 0;
  let cropH = 0;
  let cropStage = 0;
  let cropScale = 1;
  let cropMinScale = 1;
  let cropVx = 0;
  let cropVy = 0;
  let cropBox = { x: 0, y: 0, w: 0, h: 0 };
  const cropTouches = new Map();
  let cropGesture = null;
  let cropPinch = null;

  function dpCropLocalPoint(e) {
    const rect = dpStageCanvas.getBoundingClientRect();
    return { x: e.clientX - rect.left, y: e.clientY - rect.top };
  }

  function dpCropClampView() {
    const maxX = Math.max(0, cropW - cropStage / cropScale);
    const maxY = Math.max(0, cropH - cropStage / cropScale);
    cropVx = Math.min(Math.max(cropVx, 0), maxX);
    cropVy = Math.min(Math.max(cropVy, 0), maxY);
  }

  function dpCropClampBox() {
    cropBox.w = Math.max(DP_CROP_MIN_BOX, Math.min(cropBox.w, cropStage));
    cropBox.h = Math.max(DP_CROP_MIN_BOX, Math.min(cropBox.h, cropStage));
    cropBox.x = Math.min(Math.max(cropBox.x, 0), Math.max(0, cropStage - cropBox.w));
    cropBox.y = Math.min(Math.max(cropBox.y, 0), Math.max(0, cropStage - cropBox.h));
  }

  function dpCropSetScale(newScale, anchorX, anchorY) {
    const maxScale = cropMinScale * 10;
    newScale = Math.min(Math.max(newScale, cropMinScale), maxScale);
    const srcX = cropVx + anchorX / cropScale;
    const srcY = cropVy + anchorY / cropScale;
    cropScale = newScale;
    cropVx = srcX - anchorX / cropScale;
    cropVy = srcY - anchorY / cropScale;
    dpCropClampView();
  }

  function dpCropSyncSlider() {
    $("#dpCropZoom").val(Math.max(1, +(cropScale / cropMinScale).toFixed(2)));
  }

  function dpCropFit() {
    cropMinScale = Math.max(cropStage / cropW, cropStage / cropH);
    cropScale = cropMinScale;
    cropVx = cropW / 2 - cropStage / (2 * cropScale);
    cropVy = cropH / 2 - cropStage / (2 * cropScale);
    dpCropClampView();
    const side = Math.round(cropStage * 0.72);
    cropBox = {
      x: Math.round((cropStage - side) / 2),
      y: Math.round((cropStage - side) / 2),
      w: side,
      h: side,
    };
    dpCropClampBox();
  }

  function dpCropInit(img) {
    cropSrc = document.createElement("canvas");
    cropSrc.width = img.naturalWidth;
    cropSrc.height = img.naturalHeight;
    cropSrc.getContext("2d").drawImage(img, 0, 0);
    cropW = cropSrc.width;
    cropH = cropSrc.height;
  }

  function dpCropRender() {
    if (!cropSrc) return;
    const S = cropStage;
    dpStageCtx.setTransform(1, 0, 0, 1, 0, 0);
    dpStageCtx.clearRect(0, 0, S, S);
    dpStageCtx.save();
    dpStageCtx.imageSmoothingEnabled = true;
    dpStageCtx.setTransform(cropScale, 0, 0, cropScale, -cropVx * cropScale, -cropVy * cropScale);
    dpStageCtx.drawImage(cropSrc, 0, 0);
    dpStageCtx.restore();

    const b = cropBox;
    dpStageCtx.fillStyle = "rgba(0,0,0,0.55)";
    dpStageCtx.fillRect(0, 0, S, b.y);
    dpStageCtx.fillRect(0, b.y + b.h, S, S - b.y - b.h);
    dpStageCtx.fillRect(0, b.y, b.x, b.h);
    dpStageCtx.fillRect(b.x + b.w, b.y, S - b.x - b.w, b.h);

    dpStageCtx.strokeStyle = "#ffffff";
    dpStageCtx.lineWidth = 2;
    dpStageCtx.strokeRect(b.x + 1, b.y + 1, b.w - 2, b.h - 2);

    dpStageCtx.fillStyle = "#ffffff";
    dpStageCtx.strokeStyle = "#2563EB";
    dpStageCtx.lineWidth = 2;
    const hs = 12;
    const es = 8;
    const handles = [
      [b.x, b.y, hs],
      [b.x + b.w / 2, b.y, es],
      [b.x + b.w, b.y, hs],
      [b.x + b.w, b.y + b.h / 2, es],
      [b.x + b.w, b.y + b.h, hs],
      [b.x + b.w / 2, b.y + b.h, es],
      [b.x, b.y + b.h, hs],
      [b.x, b.y + b.h / 2, es],
    ];
    for (const h of handles) {
      dpStageCtx.fillRect(h[0] - h[2] / 2, h[1] - h[2] / 2, h[2], h[2]);
      dpStageCtx.strokeRect(h[0] - h[2] / 2, h[1] - h[2] / 2, h[2], h[2]);
    }

    const sw = b.w / cropScale;
    const sh = b.h / cropScale;
    const sx = cropVx + b.x / cropScale;
    const sy = cropVy + b.y / cropScale;
    if (sw > 0 && sh > 0 && sx >= 0 && sy >= 0 && sx + sw <= cropW && sy + sh <= cropH) {
      const pvW = dpPreviewCanvas.width;
      const pvH = dpPreviewCanvas.height;
      const fit = Math.max(pvW / sw, pvH / sh);
      const dw = sw * fit;
      const dh = sh * fit;
      dpPreviewCtx.clearRect(0, 0, pvW, pvH);
      dpPreviewCtx.imageSmoothingEnabled = true;
      dpPreviewCtx.drawImage(cropSrc, sx, sy, sw, sh, (pvW - dw) / 2, (pvH - dh) / 2, dw, dh);
    }
  }

  function dpCropHandleList(b) {
    return [
      [b.x, b.y, "tl"],
      [b.x + b.w / 2, b.y, "t"],
      [b.x + b.w, b.y, "tr"],
      [b.x + b.w, b.y + b.h / 2, "r"],
      [b.x + b.w, b.y + b.h, "br"],
      [b.x + b.w / 2, b.y + b.h, "b"],
      [b.x, b.y + b.h, "bl"],
      [b.x, b.y + b.h / 2, "l"],
    ];
  }

  function dpCropHitTest(p) {
    const hs = DP_CROP_HANDLE;
    const b = cropBox;
    for (const h of dpCropHandleList(b)) {
      if (Math.abs(p.x - h[0]) <= hs && Math.abs(p.y - h[1]) <= hs) {
        return { mode: "resize", handle: h[2] };
      }
    }
    if (p.x >= b.x && p.x <= b.x + b.w && p.y >= b.y && p.y <= b.y + b.h) {
      return { mode: "move" };
    }
    return { mode: "pan" };
  }

  dpStageCanvas.addEventListener("pointerdown", function (e) {
    if (!cropSrc) return;
    dpStageCanvas.setPointerCapture(e.pointerId);
    cropTouches.set(e.pointerId, dpCropLocalPoint(e));
    if (cropTouches.size === 2) {
      const pts = Array.from(cropTouches.values());
      cropPinch = {
        dist: Math.max(1, Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y)),
        scale: cropScale,
      };
      cropGesture = null;
      dpStageCanvas.classList.add("dragging");
    } else if (cropTouches.size === 1) {
      const hit = dpCropHitTest(dpCropLocalPoint(e));
      cropGesture = {
        mode: hit.mode,
        handle: hit.handle || null,
        startX: e.clientX,
        startY: e.clientY,
        boxStart: { x: cropBox.x, y: cropBox.y, w: cropBox.w, h: cropBox.h },
        vxStart: cropVx,
        vyStart: cropVy,
        scaleStart: cropScale,
      };
      if (hit.mode !== "resize") dpStageCanvas.classList.add("dragging");
    }
  });

  dpStageCanvas.addEventListener("pointermove", function (e) {
    if (!cropSrc) return;
    if (cropTouches.has(e.pointerId)) cropTouches.set(e.pointerId, dpCropLocalPoint(e));

    if (cropPinch && cropTouches.size >= 2) {
      const pts = Array.from(cropTouches.values());
      const dist = Math.max(1, Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y));
      const mid = { x: (pts[0].x + pts[1].x) / 2, y: (pts[0].y + pts[1].y) / 2 };
      dpCropSetScale(cropPinch.scale * (dist / cropPinch.dist), mid.x, mid.y);
      dpCropSyncSlider();
      dpCropRender();
      return;
    }

    if (!cropGesture) return;
    const dx = e.clientX - cropGesture.startX;
    const dy = e.clientY - cropGesture.startY;
    const g = cropGesture;
    if (g.mode === "pan") {
      cropVx = g.vxStart - dx / cropScale;
      cropVy = g.vyStart - dy / cropScale;
      dpCropClampView();
    } else if (g.mode === "move") {
      cropBox.x = g.boxStart.x + dx;
      cropBox.y = g.boxStart.y + dy;
      dpCropClampBox();
    } else if (g.mode === "resize") {
      const b0 = g.boxStart;
      const movesL = g.handle === "tl" || g.handle === "l" || g.handle === "bl";
      const movesT = g.handle === "tl" || g.handle === "t" || g.handle === "tr";
      const movesR = g.handle === "tr" || g.handle === "r" || g.handle === "br";
      const movesB = g.handle === "bl" || g.handle === "b" || g.handle === "br";
      let l = movesL ? b0.x + dx : b0.x;
      let t = movesT ? b0.y + dy : b0.y;
      let r = movesR ? b0.x + b0.w + dx : b0.x + b0.w;
      let bottom = movesB ? b0.y + b0.h + dy : b0.y + b0.h;
      if (r - l < DP_CROP_MIN_BOX) {
        if (movesR) r = l + DP_CROP_MIN_BOX;
        else l = r - DP_CROP_MIN_BOX;
      }
      if (bottom - t < DP_CROP_MIN_BOX) {
        if (movesB) bottom = t + DP_CROP_MIN_BOX;
        else t = bottom - DP_CROP_MIN_BOX;
      }
      cropBox = { x: l, y: t, w: r - l, h: bottom - t };
      dpCropClampBox();
    }
    dpCropRender();
  });

  function dpCropPointerEnd(e) {
    cropTouches.delete(e.pointerId);
    if (cropTouches.size < 2) cropPinch = null;
    cropGesture = null;
    dpStageCanvas.classList.remove("dragging");
    try { dpStageCanvas.releasePointerCapture(e.pointerId); } catch (err) {}
  }
  dpStageCanvas.addEventListener("pointerup", dpCropPointerEnd);
  dpStageCanvas.addEventListener("pointercancel", dpCropPointerEnd);

  dpStageEl.addEventListener("wheel", function (e) {
    if (!cropSrc) return;
    e.preventDefault();
    const p = dpCropLocalPoint(e);
    const factor = e.deltaY < 0 ? 1.1 : 1 / 1.1;
    dpCropSetScale(cropScale * factor, p.x, p.y);
    dpCropSyncSlider();
    dpCropRender();
  }, { passive: false });

  function openDpCrop() {
    if (!cropSrc) return;
    $("#dpCropModal").modal("show");
  }

  $("#dpCropModal").on("shown.bs.modal", function () {
    if (!cropSrc) return;
    cropTouches.clear();
    cropGesture = null;
    cropPinch = null;
    const size = Math.max(220, Math.min(dpStageEl.clientWidth, window.innerHeight - 300));
    dpStageEl.style.height = size + "px";
    cropStage = size;
    dpStageCanvas.width = size;
    dpStageCanvas.height = size;
    dpPreviewCanvas.width = 96;
    dpPreviewCanvas.height = 96;
    dpCropFit();
    dpCropSyncSlider();
    dpCropRender();
  });

  $("#dpCropZoom").on("input", function () {
    if (!cropSrc) return;
    const val = parseFloat(this.value) || 1;
    dpCropSetScale(cropMinScale * val, cropStage / 2, cropStage / 2);
    dpCropRender();
  });

  $("#dpCropRotateBtn").on("click", function () {
    if (!cropSrc) return;
    const canvas = document.createElement("canvas");
    canvas.width = cropH;
    canvas.height = cropW;
    const ctx = canvas.getContext("2d");
    ctx.translate(canvas.width, 0);
    ctx.rotate(Math.PI / 2);
    ctx.drawImage(cropSrc, 0, 0);
    cropSrc = canvas;
    cropW = cropSrc.width;
    cropH = cropSrc.height;
    dpCropFit();
    dpCropSyncSlider();
    dpCropRender();
  });

  $("#profileDpPickBtn").on("click", function () {
    $("#profileDpInput").trigger("click");
  });

  $("#profileDpInput").on("change", function () {
    const file = this.files[0];
    this.value = "";
    if (!file) return;
    if (!/^image\/(jpeg|png|webp)$/i.test(file.type)) {
      showAlert("Please choose a JPG, PNG or WEBP image.");
      return;
    }
    if (file.size > 25 * 1024 * 1024) {
      showAlert("Image is too large (max 25 MB).");
      return;
    }
    const reader = new FileReader();
    reader.onload = function (e) {
      const img = new Image();
      img.onload = function () {
        dpCropInit(img);
        openDpCrop();
      };
      img.onerror = function () {
        showAlert("Could not read that image. Try another one.");
      };
      img.src = e.target.result;
    };
    reader.readAsDataURL(file);
  });

  function compressDp(sourceImg, sx, sy, sw, sh) {
    return new Promise(function (resolve) {
      let canvasW = DP_RENDER_SIZE;
      let quality = 0.85;
      const canvas = document.createElement("canvas");
      const ctx = canvas.getContext("2d");
      const prefix = "data:image/jpeg;base64,";
      let best = null;
      for (;;) {
        canvas.width = canvasW;
        canvas.height = canvasW;
        ctx.clearRect(0, 0, canvasW, canvasW);
        ctx.fillStyle = "#ffffff";
        ctx.fillRect(0, 0, canvasW, canvasW);
        const fit = Math.max(canvasW / sw, canvasW / sh);
        const dw = sw * fit;
        const dh = sh * fit;
        ctx.drawImage(sourceImg, sx, sy, sw, sh, (canvasW - dw) / 2, (canvasW - dh) / 2, dw, dh);
        const dataUrl = canvas.toDataURL("image/jpeg", quality);
        const bytes = Math.floor((dataUrl.length - prefix.length) * 3 / 4);
        if (bytes <= DP_MAX_BYTES) {
          best = dataUrl;
          break;
        }
        if (quality > 0.55) {
          quality -= 0.05;
          continue;
        }
        if (canvasW > 256) {
          canvasW -= 32;
          quality = 0.85;
          continue;
        }
        best = dataUrl;
        break;
      }
      resolve(best);
    });
  }

  $("#dpCropApplyBtn").on("click", function () {
    if (!cropSrc) return;
    const sw = cropBox.w / cropScale;
    const sh = cropBox.h / cropScale;
    let sx = cropVx + cropBox.x / cropScale;
    let sy = cropVy + cropBox.y / cropScale;
    sx = Math.max(0, Math.min(sx, cropW - sw));
    sy = Math.max(0, Math.min(sy, cropH - sh));
    const btn = this;
    btn.disabled = true;
    compressDp(cropSrc, sx, sy, sw, sh).then(function (dataUrl) {
      btn.disabled = false;
      localStorage.setItem(PROFILE_DP_KEY, dataUrl);
      $("#dpCropModal").modal("hide");
      renderDpAvatar(document.getElementById("profileDpAvatar"), dataUrl);
      syncProfileWithPeer();
      showAlert("Display picture updated.", !1);
    });
  });

  $("#profileDpAvatar").on("click", function () {
    const dataUrl = getProfileDp();
    if (!dataUrl) return;
    showProfileImagePreview(dataUrl, !0);
  });

  $("#chatAvatar").on("click", function (e) {
    if (!remoteProfileDp) return;
    e.stopPropagation();
    showImagePreview(remoteProfileDp, "display-picture.jpg", null);
  });

  $(document).on("click", ".cancel-upload-btn", function () {
    var messageId = $(this).data("mid");
    if (messageId) cancelFileTransfer(messageId);
  });

  /* ---- Secure Toggle ---- */
  function toggleSecure() {
    const newState = !secureEnabled;
    setSecureState(newState, !1);
    sendSecureState(newState);
  }
  $("#secureToggleBtn").on("click", toggleSecure);

  /* ---- Override reload to reset navbar ---- */
  const origReloadClick = $("#reloadBtn").off("click");
  $("#reloadBtn").on("click", function () {
    updateNavbarForHome();
    location.reload();
  });

  /* ---- 3-Tap Gesture: Enable Developer Mode ---- */
  var devTapCount = 0, devTapTimer = null;
  $(document).on("click", ".landing-logo-text", function () {
    devTapCount++;
    if (devTapTimer) clearTimeout(devTapTimer);
    devTapTimer = setTimeout(function () { devTapCount = 0; }, 2000);
    if (devTapCount >= 3) {
      devTapCount = 0;
      var current = isDevModeEnabled();
      if (current) {
        resetDeveloperSettings();
      } else {
        localStorage.setItem("wl_devMode", "true");
      }
      setDevMenuVisibility(!current);
      showAlert(current ? "Developer Mode Disabled" : "Developer Mode Enabled", !1);
    }
  });

  /* ---- Theme Initialization ---- */
  loadTheme();
  initDevMode();
  applySecureSyncTheme();
  applyHomepageCustomization();
  applyAiChatVisibility();

  /* ---- Chat window 3-dot menu items ---- */
  $("#chatProfileItem").on("click", function (e) {
    e.preventDefault();
    window.openProfileModal();
  });
  $("#chatReloadItem").on("click", function () {
    updateNavbarForHome();
    location.reload();
  });

  /* ---- PostMessage listener (developer page cross-tab sync) ---- */
  window.addEventListener("message", function (e) {
    if (e.data && e.data.type === "wl_devModeChanged") {
      setDevMenuVisibility(e.data.enabled);
    }
    if (e.data && e.data.type === "wl_secureSyncChanged") {
      applySecureSyncTheme();
    }
    if (e.data && e.data.type === "wl_customizationsChanged") {
      applyHomepageCustomization();
      applyChatHeaderCustomization();
      applyAiChatVisibility();
      applySecureSyncTheme();
    }
  });

  /* ---- Header/3-dot menu must never stay visible on the chat window ----
     Any code path that opens the chat (WebRTC, Jarvis, etc.) switches the
     navbar automatically by observing the chat section's visibility. */
  const wlChatSection = document.getElementById("chat-section");
  if (wlChatSection) {
    new MutationObserver(function () {
      if (wlChatSection.classList.contains("d-none")) {
        updateNavbarForHome();
      } else {
        updateNavbarForChat();
      }
    }).observe(wlChatSection, { attributes: true, attributeFilter: ["class"] });
  }
});

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function clearPingInterval() {
  if (pingIntervalId) {
    clearInterval(pingIntervalId);
    pingIntervalId = null;
  }
}

// ---------------------------------------------------------------------------
// Connection lifecycle
//
// A single session owns at most ONE RTCPeerConnection and ONE chat DataChannel.
// Role resolution (offerer vs answerer) is deterministic: we poll the offer
// slot until a winner is decided. "Connected" is ONLY ever reported when the
// chat DataChannel is actually open — SDP exchange and ICE completion alone
// never open the chat UI.
// ---------------------------------------------------------------------------

async function startConnection(peerId) {
  // Never allow two simultaneous attempts. Tear down any previous one.
  if (activeSession && activeSession.active) {
    await cancelConnection();
  }
  if (localConnection) {
    try { localConnection.close(); } catch (e) {}
    localConnection = null;
  }
  clearPingInterval();

  const session = {
    peerId,
    active: !0,
    cancelled: !1,
    connected: !1,
    pc: null,
    chatChannel: null,
    searchInterval: null,
    answerInterval: null,
    connectTimeout: null,
    offerTimestamp: null,
    startTime: Date.now(),
    timeout: getSearchTimeout(),
  };
  activeSession = session;

  session.stopPolling = function () {
    if (session.searchInterval) {
      clearInterval(session.searchInterval);
      session.searchInterval = null;
    }
    if (session.answerInterval) {
      clearInterval(session.answerInterval);
      session.answerInterval = null;
    }
    if (session.connectTimeout) {
      clearTimeout(session.connectTimeout);
      session.connectTimeout = null;
    }
  };

  session.closePC = function () {
    if (session.pc) {
      try { session.pc.close(); } catch (e) {}
      if (localConnection === session.pc) localConnection = null;
      session.pc = null;
    }
  };

  isManuallyConnecting = !0;
  $("#connectionStatusPanel").removeClass("d-none");
  updateConnectionStatus("Searching...", "5", !1);

  // Remove any leftover own answer so we can never consume it as an offerer.
  const staleAnswer = await fetchSDP(peerId, "answer");
  if (staleAnswer && staleAnswer.senderId === getOwnSenderId()) {
    console.log(`🧹 Found stale own answer for peerId: ${peerId}, deleting it`);
    await cleanupSignalingData(peerId, "answer");
  }
  if (!session.active || session.cancelled) return;

  await resolveSession(session);
}

// Decide this session's role by examining the (single) offer slot.
// Only ONE polling decision path runs at a time — never a search loop and an
// answer loop simultaneously.
async function resolveSession(session) {
  let attempts = 0;
  while (session.active && !session.cancelled && attempts < 5) {
    attempts++;
    const existingOffer = await fetchSDP(session.peerId, "offer");
    if (!session.active || session.cancelled) return;

    if (existingOffer) {
      // A leftover offer we created ourselves must never be joined.
      if (existingOffer.senderId && existingOffer.senderId === getOwnSenderId()) {
        console.log(`🧹 Found stale own offer for peerId: ${session.peerId}, deleting it`);
        await cleanupSignalingData(session.peerId, "offer");
        continue;
      }
      console.log(`✅ Incoming offer found for peerId: ${session.peerId}, joining as answerer`);
      await handleIncomingOffer(existingOffer, session);
      return;
    }

    console.log(`🔄 No offer found for peerId: ${session.peerId}, becoming offerer`);
    await setupOfferer(session);
    return;
  }
  if (session.active && !session.cancelled) {
    endSession(session, "Connection failed. Please try again.", !0);
  }
}

async function handleIncomingOffer(offerEntry, session) {
  if (!session.active || session.cancelled) return;
  if (offerEntry.senderId && offerEntry.senderId === getOwnSenderId()) {
    console.log(`⏭️ Ignoring own offer for peerId: ${session.peerId}`);
    return;
  }

  session.stopPolling();
  session.closePC();

  try {
    await setupAnswerer(offerEntry, session);
    if (!session.active || session.cancelled) return;
    // Answer submitted; connection completes only when the DataChannel opens.
    updateConnectionStatus("Connecting...", "85", !1);
    scheduleConnectTimeout(session);
  } catch (error) {
    console.error("❌ Error joining incoming offer:", error);
    if (!session.cancelled) endSession(session, "Connection failed. Please try again.", !0);
  }
}

async function setupOfferer(session) {
  console.log(`🔄 Setting up offerer for peerId: ${session.peerId}`);
  const offerDelay = 100 + Math.floor(Math.random() * 401);
  console.log(`⏳ Delaying offer creation by ${offerDelay}ms to reduce collisions`);
  await sleep(offerDelay);
  if (!session.active || session.cancelled) {
    console.log(`⏭️ Session no longer active, aborting offer setup`);
    return;
  }

  const pc = createPeerConnection(session);
  session.pc = pc;
  localConnection = pc;
  mediaChannels = [];

  dataChannel = pc.createDataChannel("chat");
  session.chatChannel = dataChannel;
  setupDataChannel(dataChannel, session);

  for (let i = 0; i < NUM_MEDIA_CHANNELS; i++) {
    const channel = pc.createDataChannel(`media-${i}`);
    setupMediaDataChannel(channel, i);
    mediaChannels.push(channel);
  }

  updateConnectionStatus("Offer Creating...", "10", !1);

  try {
    console.log("🔄 Creating offer...");
    const offer = await pc.createOffer();
    console.log("✅ Offer created successfully");
    await pc.setLocalDescription(offer);
    console.log("⏳ Waiting for ICE gathering to complete...");
    await waitForIceGathering(pc);
    console.log("✅ ICE gathering completed");

    if (!session.active || session.cancelled) {
      session.closePC();
      return;
    }

    console.log(`📤 Submitting offer SDP for peerId: ${session.peerId}`);
    const submitResult = await submitSDP(session.peerId, "offer", JSON.stringify(pc.localDescription));
    if (!session.active || session.cancelled) {
      session.closePC();
      return;
    }

    if (submitResult && submitResult.skipped) {
      // Someone else won the offer slot first. Close our attempt and resolve
      // the correct role against the stored offer (peer's → answerer).
      console.log(`⏭️ Offer for peerId: ${session.peerId} already exists, not overwriting. Resolving role.`);
      session.closePC();
      await resolveSession(session);
      return;
    }

    session.offerTimestamp = Date.now();
    console.log("✅ Offer SDP submitted successfully!");
    updateConnectionStatus("Waiting for peer...", "70", !1);

    session.answerInterval = setInterval(() => pollAnswer(session), ANSWER_POLL_INTERVAL);
    pollAnswer(session);
  } catch (error) {
    console.error("Error setting up offerer:", error);
    if (!session.cancelled) endSession(session, "Failed to establish connection. Please try again.", !0);
  }
}

async function pollAnswer(session) {
  if (!session.active || session.cancelled) return;
  if (Date.now() - session.startTime > session.timeout) {
    console.log(`⏰ Connection timeout reached (${session.timeout / 1000}s), stopping polling`);
    endSession(session, "Connection timed out. No peer found. Returning to Ready.", !0);
    return;
  }

  const answerEntry = await fetchSDP(session.peerId, "answer");
  if (!session.active || session.cancelled) return;
  if (!answerEntry) return;

  // Never consume an answer we created ourselves.
  if (answerEntry.senderId === getOwnSenderId()) {
    console.log(`⏭️ Ignoring own answer for peerId: ${session.peerId}, deleting it`);
    await cleanupSignalingData(session.peerId, "answer");
    return;
  }

  // An answer older than our offer is stale (mismatched SDP from a previous
  // attempt) and must never be applied to the current PeerConnection.
  if (answerEntry.timestamp && session.offerTimestamp && answerEntry.timestamp < session.offerTimestamp) {
    console.log(`⏭️ Stale answer for peerId: ${session.peerId}, ignoring`);
    return;
  }

  console.log(`✅ Answer SDP found for peerId: ${session.peerId}`);
  session.stopPolling();
  try {
    const sdp = JSON.parse(answerEntry.sdp);
    const pc = session.pc;
    if (!pc) return;
    await pc.setRemoteDescription(new RTCSessionDescription(sdp));
    if (!session.active || session.cancelled) return;
    updateConnectionStatus("Connecting...", "85", !1);
    scheduleConnectTimeout(session);
  } catch (error) {
    console.error("❌ Failed to set remote description (answer):", error);
    if (!session.cancelled) endSession(session, "Connection failed. Please try again.", !0);
  }
}

async function setupAnswerer(offerEntry, session) {
  const pc = createPeerConnection(session);
  session.pc = pc;
  localConnection = pc;
  mediaChannels = [];

  pc.ondatachannel = (event) => {
    const channel = event.channel;

    if (channel.label === "chat") {
      dataChannel = channel;
      session.chatChannel = channel;
      setupDataChannel(channel, session);
    } else if (channel.label.startsWith("media-")) {
      const index = parseInt(channel.label.split("-")[1]);
      if (!isNaN(index)) {
        mediaChannels[index] = channel;
        setupMediaDataChannel(channel, index);
      }
    }
  };

  try {
    console.log("Parsing and setting remote offer...");
    const offerSDP = JSON.parse(offerEntry.sdp);
    await pc.setRemoteDescription(new RTCSessionDescription(offerSDP));
    if (session.cancelled || !session.active) return;
    console.log("✅ Remote description (offer) set successfully");
    console.log("🔄 Creating answer...");
    const answer = await pc.createAnswer();
    console.log("✅ Answer created successfully");
    await pc.setLocalDescription(answer);
    console.log("⏳ Waiting for ICE gathering to complete...");
    await waitForIceGathering(pc);
    if (session.cancelled || !session.active) return;
    console.log("✅ ICE gathering completed");
    console.log(`📤 Submitting answer SDP for peerId: ${offerEntry.peerId}`);
    await submitSDP(offerEntry.peerId, "answer", JSON.stringify(pc.localDescription));
    if (session.cancelled || !session.active) return;
    console.log("✅ Answer SDP submitted successfully!");
    console.log(`🗑️ Cleaning up offer data after submitting answer`);
    await cleanupSignalingData(offerEntry.peerId, "offer");
  } catch (error) {
    console.error("❌ Error setting up answerer:", error);
    throw error;
  }
}

function scheduleConnectTimeout(session) {
  if (session.connectTimeout) clearTimeout(session.connectTimeout);
  const remaining = session.timeout - (Date.now() - session.startTime);
  if (remaining <= 0) {
    endSession(session, "Connection timed out. No peer found. Returning to Ready.", !0);
    return;
  }
  session.connectTimeout = setTimeout(() => {
    if (!session.active || session.cancelled || session.connected) return;
    endSession(session, "Connection timed out. No peer found. Returning to Ready.", !0);
  }, remaining);
}

// The ONLY place the chat UI may open: the chat DataChannel is open.
function handleConnected(session, channel) {
  if (!session || !session.active || session.cancelled) return;
  if (session.connected) return;
  if (session.chatChannel && session.chatChannel !== channel) return;
  session.connected = !0;
  session.stopPolling();
  updateConnectionStatus("Connected Successfully!", "100", !0);
  setChatStatus("Online");
  console.log(`🎉 Connection established successfully for peerId: ${session.peerId}`);
  console.log(`🗑️ Cleaning up signaling data after successful connection`);
  deletePeerFromSheet(session.peerId);
  isManuallyConnecting = !1;

  clearPingInterval();
  pingIntervalId = setInterval(() => {
    if (dataChannel && dataChannel.readyState === "open") {
      dataChannel.send(JSON.stringify({ type: "ping", timestamp: Date.now() }));
    }
  }, PING_INTERVAL);

  try {
    sendProfileHandshake(channel);
  } catch (e) {
    console.error("Failed to send profile handshake:", e);
  }

  transitionToChat();
  updateConnectionBanner();
}

// Sends the profile handshake exactly once when the chat DataChannel opens.
// The Base64 DP can exceed the DataChannel's max message size, so it is sent
// as a sequence of small chunk messages right after the username message.
// Ordered, reliable DataChannels preserve order, so chunks reassemble in order.
function sendProfileHandshake(channel) {
  if (!channel || channel.readyState !== "open") return;
  const name = truncateName(getPeerName() || "Peer");
  const dp = getProfileDp();
  if (!dp) {
    channel.send(JSON.stringify({ type: "username", name, dp: null }));
    return;
  }
  const CHUNK = 16384;
  const dpId = "dp" + Date.now().toString(36);
  const total = Math.ceil(dp.length / CHUNK);
  channel.send(JSON.stringify({ type: "username", name, dpMeta: { id: dpId, total: total, chunk: CHUNK } }));
  for (let i = 0; i < total; i++) {
    channel.send(JSON.stringify({
      type: "dpchunk",
      id: dpId,
      index: i,
      data: dp.slice(i * CHUNK, (i + 1) * CHUNK),
    }));
  }
}

// Re-sends the current profile (name + DP) over an active chat channel.
// Used both at connect time and whenever the user changes their profile so
// the peer sees updates immediately without reconnecting or refreshing.
function syncProfileWithPeer() {
  if (dataChannel && dataChannel.readyState === "open") {
    try {
      sendProfileHandshake(dataChannel);
    } catch (e) {
      console.error("Failed to sync profile with peer:", e);
    }
  }
}

// Renders the remote peer's display picture into the chat header and keeps
// the latest value in remoteProfileDp so it can be previewed on click.
function renderRemoteDp(dataUrl) {
  remoteProfileDp = dataUrl || null;
  const avatar = document.getElementById("chatAvatar");
  if (!avatar) return;
  const img = avatar.querySelector("img.chat-avatar-img");
  if (dataUrl) {
    if (!img) {
      const icon = avatar.querySelector("i");
      if (icon) icon.remove();
      const el = document.createElement("img");
      el.className = "chat-avatar-img";
      el.alt = "";
      el.draggable = false;
      avatar.appendChild(el);
    }
    avatar.querySelector("img.chat-avatar-img").src = dataUrl;
  } else {
    if (img) img.remove();
    if (!avatar.querySelector("i")) {
      avatar.insertAdjacentHTML("afterbegin", '<i class="fas fa-user"></i>');
    }
  }
}

function endSession(session, message, isError) {
  if (!session || !session.active) return;
  session.active = !1;
  session.cancelled = !0;
  session.stopPolling();
  session.closePC();
  if (activeSession === session) activeSession = null;
  isManuallyConnecting = !1;
  clearPingInterval();
  setChatStatus("Offline");
  $("#connectionStatusPanel").addClass("d-none");
  if (typeof window.stopConnectionCircle === "function") window.stopConnectionCircle();
  deletePeerFromSheet(session.peerId);
  if (message) showAlert(message, isError);
  updateConnectionBanner();
}

function handleDisconnect(session, message) {
  if (!session || !session.active) return;
  const wasConnected = !!session.connected;
  session.active = !1;
  session.cancelled = !0;
  session.stopPolling();
  session.closePC();
  if (activeSession === session) activeSession = null;
  isManuallyConnecting = !1;
  clearPingInterval();
  setChatStatus("Offline");
  if (typeof window.stopConnectionCircle === "function") window.stopConnectionCircle();
  deletePeerFromSheet(session.peerId);
  if (wasConnected) {
    showPeerOfflineModal();
  } else {
    $("#connectionStatusPanel").addClass("d-none");
    showAlert(message || "Connection failed. Please try again.", !0);
  }
  updateConnectionBanner();
}

window.cancelConnection = async function () {
  if (activeSession) {
    const session = activeSession;
    console.log(`❌ Connection attempt cancelled and cleaned up for peerId: ${session.peerId}`);
    session.active = !1;
    session.cancelled = !0;
    session.stopPolling();
    session.closePC();
    if (activeSession === session) activeSession = null;
    clearPingInterval();
    if (typeof window.stopConnectionCircle === "function") window.stopConnectionCircle();
    await deletePeerFromSheet(session.peerId);
  } else {
    if (typeof window.stopConnectionCircle === "function") window.stopConnectionCircle();
  }
  isManuallyConnecting = !1;
  $("#connectionStatusPanel").addClass("d-none");
};

function createPeerConnection(session) {
  const devMode = isDevModeEnabled();
  const iceServers = [];

  if (!devMode || localStorage.getItem("wl_stunEnabled") !== "false") {
    let savedStuns = [];
    if (devMode) {
      try { savedStuns = JSON.parse(localStorage.getItem("selectedStunServers") || "[]"); } catch (e) { savedStuns = []; }
    }
    const stunServers = savedStuns.length >= 1 ? savedStuns : ["stun:global.stun.twilio.com:3478"];
    stunServers.forEach(function (url) { iceServers.push({ urls: url }); });
  }

  if (!devMode || localStorage.getItem("wl_turnEnabled") !== "false") {
    const savedTurnUrl = devMode ? (localStorage.getItem("turnServerUrl") || "") : "";
    if (savedTurnUrl) {
      const turnConfig = { urls: savedTurnUrl };
      if (devMode) {
        const savedTurnUser = localStorage.getItem("turnServerUser") || "";
        const savedTurnPass = localStorage.getItem("turnServerPass") || "";
        if (savedTurnUser && savedTurnPass) {
          turnConfig.username = savedTurnUser;
          turnConfig.credential = savedTurnPass;
        }
      }
      iceServers.push(turnConfig);
    }
  }

  if (iceServers.length === 0) {
    iceServers.push({ urls: "stun:global.stun.twilio.com:3478" });
  }

  const pc = new RTCPeerConnection({
    iceServers,
    iceCandidatePoolSize: 0,
  });

  isUsingRelay = !1;

  // Status and connection transitions must only ever come from the CURRENT
  // PeerConnection. Old/closing connections are ignored so their terminal
  // events cannot flip the UI back to Offline after we already moved on.
  const isCurrentPc = () => session && session.pc === pc;

  pc.onicecandidate = (e) => {
    if (e.candidate && e.candidate.candidate) {
      if (e.candidate.candidate.indexOf("typ relay") !== -1) {
        isUsingRelay = !0;
      }
    }
  };

  pc.oniceconnectionstatechange = () => {
    if (!isCurrentPc()) return;
    const s = pc.iceConnectionState;
    console.log("ICE connection state:", s);
    if (["connected", "completed"].includes(s)) {
      setChatStatus("Online");
    } else if (["disconnected", "failed", "closed"].includes(s)) {
      setChatStatus("Offline");
    }
  };

  pc.onconnectionstatechange = () => {
    if (!isCurrentPc()) return;
    const s = pc.connectionState;
    console.log("PC connection state:", s);

    if (s === "connected") {
      setChatStatus("Online");
      // Chat may open only once the chat DataChannel is actually open.
      if (session.chatChannel && session.chatChannel.readyState === "open") {
        handleConnected(session, session.chatChannel);
      }
    } else if (["disconnected", "failed", "closed"].includes(s)) {
      if (session.connected) {
        handleDisconnect(session, "Connection lost.");
      } else if (s === "failed") {
        if (!session.cancelled) endSession(session, "Connection failed. Please try again.", !0);
      } else {
        setChatStatus("Offline");
      }
    }
  };

  return pc;
}

function waitForIceGathering(pc) {
  updateConnectionStatus("ICE Gathering...", "80", !1);
  return new Promise((resolve) => {
    if (pc.iceGatheringState === "complete") {
      resolve();
      return;
    }

    let finished = !1;
    const finish = () => {
      if (finished) return;
      finished = !0;
      pc.removeEventListener("icegatheringstatechange", checkState);
      clearTimeout(timeout);
      resolve();
    };
    const checkState = () => {
      if (pc.iceGatheringState === "complete") finish();
    };
    // Guard against a never-completing gather (e.g. blocked STUN).
    const timeout = setTimeout(finish, 8000);

    pc.addEventListener("icegatheringstatechange", checkState);
  });
}

async function submitSDP(peerId, role, sdp) {
  updateConnectionStatus(`Submitting ${role}...`, "90", !1);

  try {
    console.log(`📤 Submitting ${role} SDP for peerId: ${peerId}`);
    console.log(`📦 SDP data: ${sdp.substring(0, 100)}...`);
    const requestBody = { type: role, peerId: peerId, data: sdp, senderId: getOwnSenderId() };
    const response = await fetch(SIGNALING_URL, {
      method: "POST",
      headers: {
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(requestBody),
    });

    if (!response.ok) {
      throw new Error(`HTTP error! status: ${response.status}`);
    }

    const result = await response.json();
    console.log(`✅ Submitted ${role} SDP for peerId: ${peerId}`, result);
    updateConnectionStatus(`${role} Submitted`, "99", !1);
    return result;
  } catch (error) {
    console.error(`❌ Error submitting ${role} SDP:`, error);
    throw error;
  }
}

async function fetchSDP(peerId, role) {
  try {
    console.log(`📥 Fetching ${role} SDP for peerId: ${peerId}`);
    const url = `${SIGNALING_URL}?type=${encodeURIComponent(role)}&peerId=${encodeURIComponent(peerId)}`;
    const response = await fetch(url, {
      method: "GET",
      headers: {
        'Content-Type': 'application/json'
      },
    });

    if (!response.ok) {
      throw new Error(`HTTP error! status: ${response.status}`);
    }

    const result = await response.json();
    console.log(`📦 fetchSDP response:`, result);

    if (result.found) {
      console.log(`✅ Found ${role} SDP for peerId: ${peerId}`);
      console.log(`📦 SDP data: ${result.data.substring(0, 100)}...`);
      const returnData = {
        peerId: result.peerId,
        role: role,
        sdp: result.data,
        senderId: result.senderId || null,
        timestamp: result.timestamp,
        found: !0,
      };
      console.log(`📤 Returning:`, returnData);
      return returnData;
    } else {
      console.log(`❌ No ${role} SDP found for peerId: ${peerId}`);
      console.log(`📤 Returning null`);
      return null;
    }
  } catch (e) {
    console.error(`❌ Failed to fetch ${role} SDP for peerId: ${peerId}:`, e);
    return null;
  }
}

async function callEncode(dictionary, shift, message) {
  try {
    const res = await fetch(ENCODE_DECODE_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'encode', dictionary, shift, message })
    });
    const data = await res.json();
    if (data.encoded !== undefined) return data.encoded;
    console.error('Encode failed:', res.status, data.error, data.details || '');
    throw new Error(data.error || 'Encode failed');
  } catch (e) {
    console.error('Encode error:', e.message);
    return null;
  }
}

async function callDecode(message) {
  try {
    const res = await fetch(ENCODE_DECODE_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'decode', message })
    });
    const data = await res.json();
    if (data.decoded !== undefined) return data.decoded;
    console.error('Decode failed:', res.status, data.error, data.details || '');
    throw new Error(data.error || 'Decode failed');
  } catch (e) {
    console.error('Decode error:', e.message);
    return null;
  }
}

/* ---- Color utilities for theme system ---- */
function hexToHsl(hex) {
  let r = parseInt(hex.slice(1,3),16)/255, g = parseInt(hex.slice(3,5),16)/255, b = parseInt(hex.slice(5,7),16)/255;
  let max=Math.max(r,g,b), min=Math.min(r,g,b), h,s,l=(max+min)/2;
  if(max===min) { h=s=0; } else {
    let d=max-min;
    s=l>0.5?d/(2-max-min):d/(max+min);
    switch(max){case r: h=((g-b)/d+(g<b?6:0))/6; break; case g: h=((b-r)/d+2)/6; break; case b: h=((r-g)/d+4)/6; break;}
  }
  return { h:Math.round(h*360), s:Math.round(s*100), l:Math.round(l*100) };
}

function hslToHex(h,s,l) {
  s/=100; l/=100;
  let c=(1-Math.abs(2*l-1))*s, x=c*(1-Math.abs((h/60)%2-1)), m=l-c/2, r,g,b;
  if(h<60){r=c;g=x;b=0}else if(h<120){r=x;g=c;b=0}else if(h<180){r=0;g=c;b=x}else if(h<240){r=0;g=x;b=c}else if(h<300){r=x;g=0;b=c}else{r=c;g=0;b=x}
  let toHex=(n)=>Math.round((n+m)*255).toString(16).padStart(2,'0');
  return '#'+toHex(r)+toHex(g)+toHex(b);
}

function lightenColor(hex,amt){
  let hsl=hexToHsl(hex);
  hsl.l=Math.min(100,hsl.l+amt);
  return hslToHex(hsl.h,hsl.s,hsl.l);
}

function darkenColor(hex,amt){
  let hsl=hexToHsl(hex);
  hsl.l=Math.max(0,hsl.l-amt);
  return hslToHex(hsl.h,hsl.s,hsl.l);
}

function shiftHue(hex,deg){
  let hsl=hexToHsl(hex);
  hsl.h=(hsl.h+deg+360)%360;
  return hslToHex(hsl.h,hsl.s,hsl.l);
}

/* ---- Theme system ---- */
function applyThemeColor(baseHex) {
  wlCustomThemeColor = baseHex;
  const root = document.documentElement;
  const blue = baseHex || WL_DEFAULT_BLUE;

  let finalBlue = blue, finalCyan = WL_DEFAULT_CYAN;
  if (wlSecureSyncActive) {
    finalBlue = shiftHue(blue, 15);
    finalCyan = shiftHue(WL_DEFAULT_CYAN, 15);
  }

  root.style.setProperty('--wl-blue', finalBlue);
  root.style.setProperty('--wl-blue-light', lightenColor(finalBlue, 8));
  root.style.setProperty('--wl-blue-soft', lightenColor(finalBlue, 42));
  root.style.setProperty('--wl-blue-pale', lightenColor(finalBlue, 62));
  root.style.setProperty('--wl-blue-bg', finalBlue + '14');
  root.style.setProperty('--wl-blue-hover', darkenColor(finalBlue, 10));
  root.style.setProperty('--wl-cyan', finalCyan);
  root.style.setProperty('--wl-cyan-soft', lightenColor(finalCyan, 38));
  root.style.setProperty('--wl-shadow-blue', `0 8px 32px ${finalBlue}29`);

  const picker = document.getElementById('themeColorPicker');
  const value = document.getElementById('themeColorValue');
  if (picker) picker.value = baseHex || WL_DEFAULT_BLUE;
  if (value) value.textContent = baseHex || WL_DEFAULT_BLUE;
}

function resetTheme() {
  localStorage.removeItem('wl_themeColor');
  wlCustomThemeColor = null;
  applyThemeColor(WL_DEFAULT_BLUE);
  const status = document.getElementById('themeSaveStatus');
  if (status) { status.textContent = 'Theme reset to default'; setTimeout(function(){status.textContent='';},2000); }
}

function loadTheme() {
  const saved = localStorage.getItem('wl_themeColor');
  applyThemeColor(saved || WL_DEFAULT_BLUE);
}

/* ---- Developer Mode ---- */
function isDevModeEnabled() {
  return localStorage.getItem('wl_devMode') === 'true';
}

function resetDeveloperSettings() {
  localStorage.setItem("wl_devMode", "false");
  localStorage.removeItem("wl_secureSync");
  localStorage.removeItem("selectedStunServers");
  localStorage.removeItem("wl_stunEnabled");
  localStorage.removeItem("wl_turnEnabled");
  localStorage.removeItem("turnServerUrl");
  localStorage.removeItem("turnServerUser");
  localStorage.removeItem("turnServerPass");
  localStorage.removeItem("wl_chatStatusSize");
  localStorage.removeItem("wl_chatStatusStyle");
  localStorage.removeItem("wl_chatStatusColor");
  localStorage.removeItem("wl_chatOnlineText");
  localStorage.removeItem("wl_chatOfflineText");
  localStorage.removeItem("wl_chatHeaderBg");
  localStorage.removeItem("wl_chatMenuVisible");
  localStorage.removeItem("wl_chatSecureBtnVisible");
  localStorage.removeItem("wl_homeIcon");
  localStorage.removeItem("wl_homeAccent");
  localStorage.removeItem("wl_homeSecondary");
  localStorage.removeItem("wl_readyAnim");
  localStorage.removeItem("wl_aiChatEnabled");
  localStorage.removeItem("gemini_api_key");
}

function setDevMenuVisibility(show) {
  const item = document.getElementById('devMenuItem');
  const divider = document.getElementById('devMenuDivider');
  const chatItem = document.getElementById('chatDevItem');
  const chatDivider = document.getElementById('chatDevMenuDivider');
  if (item) item.classList.toggle('d-none', !show);
  if (divider) divider.classList.toggle('d-none', !show);
  if (chatItem) chatItem.classList.toggle('d-none', !show);
  if (chatDivider) chatDivider.classList.toggle('d-none', !show);
}

function initDevMode() {
  setDevMenuVisibility(isDevModeEnabled());
}

/* ---- Secure Sync Preference ---- */
function isSecureSyncEnabled() {
  return !isDevModeEnabled() || localStorage.getItem('wl_secureSync') !== 'false';
}

function applySecureSyncTheme() {
  wlSecureSyncActive = isSecureSyncEnabled();
  applyThemeColor(wlCustomThemeColor || localStorage.getItem('wl_themeColor') || WL_DEFAULT_BLUE);
}

function setupDataChannel(channel, session) {
  // Handlers must be attached exactly once per channel — a chat channel is
  // never set up twice, so no duplicate onopen/onmessage/onclose can exist.
  if (channel._wlSetupDone) return;
  channel._wlSetupDone = !0;

  channel.onopen = () => {
    console.log("Data channel opened for peerId:", session ? session.peerId : peerId);
    if (!session) session = activeSession;
    if (!session || !session.active || session.cancelled) return;
    if (session.chatChannel && session.chatChannel !== channel) return;
    // The chat UI may ONLY open here — a real, open DataChannel.
    handleConnected(session, channel);
  };

  channel.onmessage = (e) => {
    if (e.data instanceof ArrayBuffer) {
      const view = new Uint32Array(e.data, 0, 4);
      const [transferIndex, majorIndex, chunkIndex, totalChunks] = view;
      const messageId = receiverTransferIndexMap.get(transferIndex);

      if (!messageId) {
        console.warn("Received chunk for unknown transferIndex:", transferIndex);
        return;
      }

      const transfer = receivedTransfers.get(messageId);

      if (!transfer) {
        console.warn("Received chunk but no file info available yet.");
        return;
      }

      const chunkData = e.data.slice(16);
      transfer.buffers.push(chunkData);
      transfer.receivedBytes += chunkData.byteLength;
      transfer.expectedChunk++;
      updateProgressBar(messageId, (transfer.receivedBytes / transfer.fileInfo.fileSize) * 100);

      if (transfer.receivedBytes >= transfer.fileInfo.fileSize) {
        clearTimeout(transfer.timeoutId);

        try {
          const blob = new Blob(transfer.buffers, {
            type: transfer.fileInfo.fileType || "application/octet-stream",
          });
          const url = URL.createObjectURL(blob);
          displayMessage(
            transfer.fileInfo.name,
            transfer.fileInfo.fileName,
            !1,
            "file",
            url,
            messageId,
            "delivered",
            transfer.fileInfo.fileType,
            transfer.fileInfo.fileSize
          );
        } catch (err) {
          console.error(`Error reconstructing file ${transfer.fileInfo.fileName}:`, err);
          showAlert("Failed to reconstruct received file.");
        }

        hideProgressBar(messageId);
        receivedTransfers.delete(messageId);
        retryCounts.delete(messageId);
        if (transfer.transferIndex) receiverTransferIndexMap.delete(transfer.transferIndex);
        if (currentReceivingMessageId === messageId) currentReceivingMessageId = null;
        try { dataChannel.send(JSON.stringify({ type: "file_ack", messageId })); } catch (e) {}
        var nextWaiting = document.querySelector('[data-status="waiting"]');
        if (nextWaiting) {
          var nextMid = nextWaiting.getAttribute('data-message-id');
          nextWaiting.setAttribute('data-status', 'receiving');
          showProgressBar(nextMid, !1);
        }
      } else {
        clearTimeout(transfer.timeoutId);
        transfer.timeoutId = setTimeout(() => {
          const retryCount = retryCounts.get(messageId) || 0;

          if (retryCount < MAX_RETRIES) {
            console.warn(`Resend request: ${messageId} [${majorIndex}-${transfer.expectedChunk}]`);
            retryCounts.set(messageId, retryCount + 1);
            dataChannel.send(JSON.stringify({
              type: "resend_request",
              messageId,
              majorIndex,
              chunkIndex: transfer.expectedChunk,
            }));
          } else {
            showAlert(`Failed to receive all chunks for ${transfer.fileInfo.fileName}.`);
            hideProgressBar(messageId);
            receivedTransfers.delete(messageId);
            retryCounts.delete(messageId);
            if (transfer.transferIndex) receiverTransferIndexMap.delete(transfer.transferIndex);
          }
        }, CHUNK_TIMEOUT);
      }
    } else {
      const msg = JSON.parse(e.data);

      if (msg.type === "text") {
        const sender = msg.sender || msg.name || "Peer";
        (async () => {
          let displayText = msg.message;
          let encryptedMeta = null;

          if (msg.encrypted) {
            if (secureEnabled) {
              var decoded = await callDecode(msg.message);
              if (decoded !== null) {
                displayText = decoded;
              } else {
                displayText = "[Decryption failed — message cannot be displayed]";
              }
            } else {
              encryptedMeta = msg.messageId;
            }
          }
          displayMessage(sender, displayText, !1, "text", null, msg.messageId, "delivered", null, null, encryptedMeta);
        })();
      } else if (msg.type === "secure_state") {
        setSecureState(msg.enabled, !0);
      } else if (msg.type === "location") {
        displayMessage(msg.name || "Peer", msg, !1, "location", null, msg.messageId, "delivered");
      } else if (msg.type === "file") {
        receivedTransfers.set(msg.messageId, {
          fileInfo: {
            name: msg.name,
            messageId: msg.messageId,
            fileName: msg.fileName,
            fileSize: msg.fileSize,
            fileType: msg.fileType,
            useSingleChannel: msg.useSingleChannel || !1,
          },
          buffers: [],
          receivedBytes: 0,
          expectedChunk: 0,
          lastChunkTime: Date.now(),
          timeoutId: null,
          transferIndex: msg.transferIndex || null,
        });

        if (msg.transferIndex) {
          receiverTransferIndexMap.set(msg.transferIndex, msg.messageId);
        }

        if (!msg.useSingleChannel) {
          mediaReceivingChunks[msg.messageId] = {
            fileInfo: {
              name: msg.name,
              fileName: msg.fileName,
              fileSize: msg.fileSize,
              fileType: msg.fileType,
            },
            parts: new Array(NUM_MEDIA_CHANNELS),
            bytesReceived: 0,
            expectedSize: msg.fileSize,
            completed: !1,
            transferIndex: msg.transferIndex || null,
          };
        }

        var isSender = !1;
        var isWaiting = currentReceivingMessageId !== null && currentReceivingMessageId !== msg.messageId;
        var statusLabel = isWaiting ? 'Waiting...' : 'Receiving...';
        var placeholderHtml = '<div class="chat-message other px-3" data-message-id="' + msg.messageId + '" data-status="' + (isWaiting ? 'waiting' : 'receiving') + '">' +
          '<div class="message py-1 d-flex align-items-center" style="font-size:12px;font-weight:450;">' +
          '<div class="file-icon-box" style="width:40px;height:40px;min-width:40px;border-radius:6px;background:#f0f0f0;display:flex;align-items:center;justify-content:center;"><i class="fas fa-file text-dark fs-4"></i></div>' +
          '<div class="file-text-block ms-2">' +
          '<div class="file-name" style="font-size: 13px; font-weight: 500;">' + (msg.fileName || 'Receiving file...') + '</div>' +
          '<div class="file-name file-status" style="font-size: 10px;font-weight:500;">' + statusLabel + '</div>' +
          '</div></div></div>';
        $("#chat-display").append(placeholderHtml);

        if (!isWaiting) {
          currentReceivingMessageId = msg.messageId;
          showProgressBar(msg.messageId, isSender);
        }
        console.log(`Received file metadata for ${msg.fileName}`);
      } else if (msg.type === "resend_request") {
        if (cancelledTransfers.has(msg.messageId)) return;
        console.log(`🔁 Resend request for ${msg.messageId} [${msg.majorIndex}-${msg.chunkIndex}]`);
        resendFileChunk(msg.messageId, msg.majorIndex, msg.chunkIndex);
      } else if (msg.type === "file_ack") {
        if (cancelledTransfers.has(msg.messageId)) {
          cancelledTransfers.delete(msg.messageId);
          return;
        }
        console.log(`✅ Received file_ack for messageId: ${msg.messageId}`);
        if (ackSafetyTimeouts.has(msg.messageId)) {
          clearTimeout(ackSafetyTimeouts.get(msg.messageId));
          ackSafetyTimeouts.delete(msg.messageId);
        }
        hideProgressBar(msg.messageId);
        $("#chat-file").val("");
        $("#btn-toggle-back").click();
        currentFile = null;
        activeTransfers.delete(msg.messageId);
        retryCounts.delete(msg.messageId);
        isSendingFile = !1;
        processNextFileInQueue();
      } else if (msg.type === "file_cancel") {
        console.log("Received file_cancel for messageId:", msg.messageId);
        var rTransfer = receivedTransfers.get(msg.messageId);
        var mcTransfer = mediaReceivingChunks[msg.messageId];
        if (!rTransfer && !mcTransfer) return;
        if (rTransfer) {
          clearTimeout(rTransfer.timeoutId);
          receivedTransfers.delete(msg.messageId);
          retryCounts.delete(msg.messageId);
          if (rTransfer.transferIndex) receiverTransferIndexMap.delete(rTransfer.transferIndex);
        }
        if (mcTransfer) {
          if (mcTransfer.resendIntervalId) clearInterval(mcTransfer.resendIntervalId);
          delete mediaReceivingChunks[msg.messageId];
          if (mcTransfer.transferIndex) receiverTransferIndexMap.delete(mcTransfer.transferIndex);
        }
        hideProgressBar(msg.messageId);
        var target = document.querySelector('[data-message-id="' + msg.messageId + '"]');
        if (target) {
          target.removeAttribute("data-status");
          var ov = target.querySelector(".upload-overlay");
          if (ov) { ov.remove(); target.classList.remove("file-uploading"); }
          var statusEl = target.querySelector(".file-status");
          if (statusEl) {
            statusEl.innerHTML = '<i class="fas fa-exclamation-triangle text-danger me-1"></i> Cancelled';
            statusEl.style.color = "#dc3545";
          }
          var downloadBtn = target.querySelector('a[download]');
          if (downloadBtn) {
            downloadBtn.removeAttribute("href");
            downloadBtn.classList.add("disabled", "text-muted");
            downloadBtn.innerHTML = '<i class="fas fa-ban me-2"></i>Cancelled';
          }
        }
        if (currentReceivingMessageId === msg.messageId) {
          currentReceivingMessageId = null;
          var nextWaiting = document.querySelector('[data-status="waiting"]');
          if (nextWaiting) {
            var nextMid = nextWaiting.getAttribute("data-message-id");
            nextWaiting.setAttribute("data-status", "receiving");
            showProgressBar(nextMid, false);
          }
        }
      } else if (msg.type === "username") {
        console.log("Received peer username:", msg.name);
        $("#chatPeerName").text(msg.name).addClass("text-capitalize");
        pendingDpChunks.clear();
        if (msg.dpMeta && msg.dpMeta.total > 0) {
          pendingDpChunks.set(msg.dpMeta.id, {
            total: msg.dpMeta.total,
            parts: new Array(msg.dpMeta.total),
          });
        } else {
          renderRemoteDp(msg.dp || null);
        }
      } else if (msg.type === "dpchunk") {
        const rec = pendingDpChunks.get(msg.id);
        if (!rec || msg.index == null || msg.index < 0 || msg.index >= rec.total) return;
        rec.parts[msg.index] = msg.data;
        let complete = true;
        for (let i = 0; i < rec.total; i++) {
          if (rec.parts[i] == null) {
            complete = false;
            break;
          }
        }
        if (complete) {
          pendingDpChunks.delete(msg.id);
          renderRemoteDp(rec.parts.join(""));
        }
      } else if (msg.type === "ping") {
        console.log(`📡 Ping received from peer at ${new Date(
          msg.timestamp
        ).toLocaleTimeString()}`);
        setChatStatus("Online");
        lastPingReceivedTime = Date.now();
      }
    }
  };

  channel.onerror = (error) => {
    console.error("Data channel error:", error);

    for (const [messageId, transfer] of receivedTransfers.entries()) {
      hideProgressBar(messageId);
      showAlert(`Transfer error for ${transfer.fileInfo.fileName}. Please try again.`);
      clearTimeout(transfer.timeoutId);
      retryCounts.delete(messageId);
      if (transfer.transferIndex) receiverTransferIndexMap.delete(transfer.transferIndex);
    }

    receivedTransfers.clear();
    pendingSendBatch = [];
    ackSafetyTimeouts.forEach(function(t) { clearTimeout(t); });
    ackSafetyTimeouts.clear();
    cancelledTransfers.clear();
    isSendingFile = !1;
    currentReceivingMessageId = null;
  };

  channel.onclose = () => {
    console.log("Data channel closed for peerId:", session ? session.peerId : peerId);
    if (!session) session = activeSession;
    if (!session || !session.active) return;
    handleDisconnect(session, "Connection lost.");
  };
}

function setupMediaDataChannel(channel, index) {
  channel.onmessage = (e) => {
    const data = new Uint8Array(e.data);
    const metadata = new Uint32Array(data.slice(0, 16).buffer);
    const transferIndex = metadata[0];
    const majorIndex = metadata[1];
    const chunkIndex = metadata[2];
    const totalChunks = metadata[3];
    const payload = data.slice(16);

    const messageId = receiverTransferIndexMap.get(transferIndex);

    if (!messageId) {
      console.warn("Received multi-channel chunk for unknown transferIndex:", transferIndex);
      return;
    }

    const transfer = mediaReceivingChunks[messageId];

    if (!transfer) {
      console.warn("Received chunk but no file info available yet for messageId:", messageId);
      return;
    }

    if (!transfer.parts[majorIndex]) {
      transfer.parts[majorIndex] = new Array(totalChunks).fill(null);
    }

    if (!transfer.parts[majorIndex][chunkIndex]) {
      transfer.parts[majorIndex][chunkIndex] = payload;
      transfer.bytesReceived += payload.byteLength;
    }

    if (!transfer.lastReceivedTime) transfer.lastReceivedTime = {};
    transfer.lastReceivedTime[`${majorIndex}-${chunkIndex}`] = Date.now();

    if (!transfer.resendIntervalId) {
      transfer.resendIntervalId = setInterval(() => {
        const allChunksPresent = transfer.parts.every(
          (part) => part && part.every((c) => c)
        );

        if (!allChunksPresent) {
          for (let m = 0; m < transfer.parts.length; m++) {
            if (!Array.isArray(transfer.parts[m])) continue;

            for (let c = 0; c < transfer.parts[m].length; c++) {
              if (!transfer.parts[m][c]) {
                console.warn(`⏳ Missing chunk detected: [${m}-${c}] for messageId ${messageId}`);
                dataChannel.send(JSON.stringify({
                  type: "resend_request",
                  messageId,
                  majorIndex: m,
                  chunkIndex: c,
                }));
                return;
              }
            }
          }
        }
      }, CHUNK_TIMEOUT);
    }

    updateProgressBar(messageId, (transfer.bytesReceived / transfer.expectedSize) * 100);

    const isComplete =
      transfer.parts.length === 3 &&
      transfer.parts.every(
        (part) =>
          Array.isArray(part) &&
          part.length === totalChunks &&
          part.every((chunk) => chunk !== null && chunk !== undefined)
      );

    if (!isComplete) {
      console.warn(`❗ File assembly attempted before all chunks arrived. Parts:`, transfer.parts);
      return;
    }

    clearInterval(transfer.resendIntervalId);
    delete transfer.resendIntervalId;
    transfer.completed = !0;

    const blobParts = transfer.parts.flat();
    const finalBlob = new Blob(blobParts, { type: transfer.fileInfo.fileType });
    const url = URL.createObjectURL(finalBlob);

    displayMessage(
      transfer.fileInfo.name,
      transfer.fileInfo.fileName,
      !1,
      "file",
      url,
      messageId,
      "delivered",
      transfer.fileInfo.fileType,
      transfer.fileInfo.fileSize
    );
    hideProgressBar(messageId);
    delete mediaReceivingChunks[messageId];
    if (transfer.transferIndex) receiverTransferIndexMap.delete(transfer.transferIndex);
    if (currentReceivingMessageId === messageId) currentReceivingMessageId = null;
    try { dataChannel.send(JSON.stringify({ type: "file_ack", messageId })); } catch (e) {}
    var nextWaiting = document.querySelector('[data-status="waiting"]');
    if (nextWaiting) {
      var nextMid = nextWaiting.getAttribute('data-message-id');
      nextWaiting.setAttribute('data-status', 'receiving');
      showProgressBar(nextMid, !1);
    }
  };

  channel.onerror = (err) => {
    console.error("Media channel error (index " + index + "):", err);
    if (activeSession) {
      handleDisconnect(activeSession, "Connection lost.");
    } else {
      setChatStatus("Offline");
    }
  };

  channel.onopen = () => {
    console.log("Media data channel " + index + " opened");
  };
}

function sendFileChunks(messageId) {
  const transfer = activeTransfers.get(messageId);
  if (!transfer) return;

  if (transfer.useSingleChannel) {
    const channel = dataChannel;

    if (!channel) {
      console.warn("No open media channel available.");
      showAlert("No media channel available to send the file.");
      return;
    }

    const totalChunks = Math.ceil(transfer.file.size / CHUNK_SIZE);
    let sentChunks = 0;
    let progressUpdated = 0;
    let currentChunk = 0;

    const sendChunk = () => {
      if (!activeTransfers.get(messageId) || activeTransfers.get(messageId)?.cancelled) {
        return;
      }

      if (currentChunk >= totalChunks) {
        console.log("✅ File sending complete (single channel) for messageId:", messageId);
        var cb = document.querySelector('#progress-' + messageId + ' .cancel-upload-btn');
        if (cb) cb.remove();
        updateProgressBar(messageId, 99);
        var progressEl = document.querySelector('#progress-' + messageId + ' .progress-percentage');
        if (progressEl) progressEl.textContent = 'Finalizing...';
        ackSafetyTimeouts.set(messageId, setTimeout(() => {
          console.warn("ACK timeout for messageId:", messageId);
          ackSafetyTimeouts.delete(messageId);
          hideProgressBar(messageId);
          activeTransfers.delete(messageId);
          retryCounts.delete(messageId);
          isSendingFile = !1;
          processNextFileInQueue();
        }, ACK_TIMEOUT));
        return;
      }

      if (channel.bufferedAmount > 4 * 1024 * 1024) {
        setTimeout(sendChunk, 100);
        return;
      }

      const start = currentChunk * CHUNK_SIZE;
      const end = Math.min(start + CHUNK_SIZE, transfer.file.size);
      const slice = transfer.file.slice(start, end);
      const reader = new FileReader();

      reader.onload = () => {
        try {
          const meta = new Uint32Array([transfer.transferIndex, 0, currentChunk, totalChunks]);
          const data = new Uint8Array(reader.result);
          const combined = new Uint8Array(meta.byteLength + data.byteLength);
          combined.set(new Uint8Array(meta.buffer), 0);
          combined.set(data, meta.byteLength);
          channel.send(combined.buffer);
          sentChunks++;
          const percentage = (sentChunks / totalChunks) * 100;

          if (percentage - progressUpdated >= 1) {
            progressUpdated = percentage;
            updateProgressBar(messageId, percentage);
          }

          currentChunk++;
          setTimeout(sendChunk, 0);
        } catch (err) {
          console.error("❌ Error sending chunk:", err);
          hideProgressBar(messageId);
          showAlert("Failed to send chunk.");
          activeTransfers.delete(messageId);
          retryCounts.delete(messageId);
          isSendingFile = !1;
          processNextFileInQueue();
        }
      };

      reader.onerror = () => {
        console.error("❌ FileReader error during send");
        hideProgressBar(messageId);
        showAlert("Failed to read file chunk.");
        activeTransfers.delete(messageId);
        retryCounts.delete(messageId);
        isSendingFile = !1;
        processNextFileInQueue();
      };

      reader.readAsArrayBuffer(slice);
    };

    sendChunk();
    return;
  }

  const file = transfer.file;
  const fileSize = file.size;
  const chunkSize = CHUNK_SIZE;
  const numChannels = mediaChannels.length;
  const partSize = Math.ceil(fileSize / numChannels);
  const chunkParts = [];

  for (let i = 0; i < numChannels; i++) {
    const start = i * partSize;
    const end = Math.min(start + partSize, fileSize);
    chunkParts[i] = [];

    for (let offset = start; offset < end; offset += chunkSize) {
      const slice = file.slice(offset, Math.min(offset + chunkSize, end));
      chunkParts[i].push(slice);
    }
  }

  transfer.chunkParts = chunkParts;
  const totalSubChunks = chunkParts.flat().length;
  let totalSentChunks = 0;
  let progressUpdated = 0;

  chunkParts.forEach((partChunks, majorIndex) => {
    let subIndex = 0;

    const sendNext = () => {
      if (subIndex >= partChunks.length) return;

      if (!activeTransfers.get(messageId) || activeTransfers.get(messageId)?.cancelled) {
        return;
      }

      const channel = mediaChannels[majorIndex];

      if (!channel || channel.readyState !== "open") {
        console.warn(`Channel ${majorIndex} not ready`);
        setTimeout(sendNext, 100);
        return;
      }

      if (channel.bufferedAmount > 4 * 1024 * 1024) {
        setTimeout(sendNext, 100);
        return;
      }

      const reader = new FileReader();

      reader.onload = () => {
        try {
          const meta = new Uint32Array([transfer.transferIndex, majorIndex, subIndex, partChunks.length]);
          const data = new Uint8Array(reader.result);
          const combined = new Uint8Array(meta.byteLength + data.byteLength);
          combined.set(new Uint8Array(meta.buffer), 0);
          combined.set(data, meta.byteLength);
          channel.send(combined.buffer);
          totalSentChunks++;
          const percentage = (totalSentChunks / totalSubChunks) * 100;

          if (percentage - progressUpdated >= 1) {
            progressUpdated = percentage;
            updateProgressBar(messageId, percentage);
          }

          subIndex++;
          setTimeout(sendNext, 0);
        } catch (err) {
          console.error("❌ Send error:", err);
          hideProgressBar(messageId);
          showAlert("Failed to send chunk");
          activeTransfers.delete(messageId);
          retryCounts.delete(messageId);
          isSendingFile = !1;
          processNextFileInQueue();
        }
      };

      reader.onerror = () => {
        console.error("❌ FileReader error");
        hideProgressBar(messageId);
        showAlert("Failed to read chunk");
        activeTransfers.delete(messageId);
        retryCounts.delete(messageId);
        isSendingFile = !1;
        processNextFileInQueue();
      };

      reader.readAsArrayBuffer(partChunks[subIndex]);
    };

    sendNext();
  });

  const checkComplete = setInterval(() => {
    if (!activeTransfers.get(messageId) || activeTransfers.get(messageId)?.cancelled) {
      clearInterval(checkComplete);
      return;
    }
    if (totalSentChunks >= totalSubChunks) {
      clearInterval(checkComplete);
      var cb = document.querySelector('#progress-' + messageId + ' .cancel-upload-btn');
      if (cb) cb.remove();
      console.log("✅ File sending complete for messageId:", messageId);
      updateProgressBar(messageId, 99);
      var progressEl = document.querySelector('#progress-' + messageId + ' .progress-percentage');
      if (progressEl) progressEl.textContent = 'Finalizing...';
      ackSafetyTimeouts.set(messageId, setTimeout(() => {
        console.warn("ACK timeout for messageId:", messageId);
        ackSafetyTimeouts.delete(messageId);
        hideProgressBar(messageId);
        activeTransfers.delete(messageId);
        retryCounts.delete(messageId);
        isSendingFile = !1;
        processNextFileInQueue();
      }, ACK_TIMEOUT));
    }
  }, 300);
}

function updateProgressBarCancelled(messageId) {
  var el = document.getElementById("progress-" + messageId);
  if (!el) return;
  var bar = el.querySelector(".progress-bar");
  if (bar) {
    bar.className = "progress-bar bg-danger";
    bar.style.width = "100%";
    bar.style.fontSize = "16px";
    bar.style.lineHeight = "30px";
    var span = bar.querySelector("span");
    if (span) span.innerHTML = '<i class="fas fa-times-circle me-2"></i>Cancelled';
  }
  var cancelBtn = el.querySelector(".cancel-upload-btn");
  if (cancelBtn) cancelBtn.remove();
}

function cancelFileTransfer(messageId) {
  var transfer = activeTransfers.get(messageId);
  if (!transfer) return;
  transfer.cancelled = true;
  activeTransfers.delete(messageId);
  retryCounts.delete(messageId);
  cancelledTransfers.add(messageId);
  if (ackSafetyTimeouts.has(messageId)) {
    clearTimeout(ackSafetyTimeouts.get(messageId));
    ackSafetyTimeouts.delete(messageId);
  }
  updateProgressBarCancelled(messageId);
  try {
    dataChannel.send(JSON.stringify({ type: "file_cancel", messageId: messageId }));
  } catch (e) {
    console.warn("Could not send cancel notification:", e.message);
  }
  isSendingFile = false;
  processNextFileInQueue();
}

function resendFileChunk(messageId, majorIndex, chunkIndex) {
  const transfer = activeTransfers.get(messageId);

  if (!transfer || !transfer.chunkParts) {
    console.warn(`Cannot resend chunk: missing transfer info or chunkParts`);
    return;
  }

  const partChunks = transfer.chunkParts[majorIndex];

  if (!partChunks || !partChunks[chunkIndex]) {
    console.warn(`Chunk not found for resend: major ${majorIndex}, index ${chunkIndex}`);
    return;
  }

  const channel = mediaChannels[majorIndex];

  if (!channel || channel.readyState !== "open") {
    console.warn(`Channel ${majorIndex} not ready for resend`);
    setTimeout(() => resendFileChunk(messageId, majorIndex, chunkIndex), 200);
    return;
  }

  const reader = new FileReader();

  reader.onload = () => {
    try {
      const meta = new Uint32Array([transfer.transferIndex, majorIndex, chunkIndex, partChunks.length]);
      const data = new Uint8Array(reader.result);
      const combined = new Uint8Array(meta.byteLength + data.byteLength);
      combined.set(new Uint8Array(meta.buffer), 0);
      combined.set(data, meta.byteLength);
      channel.send(combined.buffer);
      console.log(`✅ Resent chunk [${majorIndex}-${chunkIndex}] for messageId: ${messageId}`);
    } catch (error) {
      console.error(`❌ Resend failed:`, error);
    }
  };

  reader.onerror = () => {
    console.error(`❌ FileReader error during resend for [${majorIndex}-${chunkIndex}]`);
  };

  reader.readAsArrayBuffer(partChunks[chunkIndex]);
}

function showProgressBar(messageId, isSender) {
  const alignClass = isSender ? "self" : "other";
  let fileName = "Unknown File";

  if (isSender) {
    fileName = activeTransfers.get(messageId)?.fileName || "Unknown File";
  } else if (mediaReceivingChunks[messageId]?.fileInfo?.fileName) {
    fileName = mediaReceivingChunks[messageId].fileInfo.fileName;
  } else if (receivedTransfers.get(messageId)?.fileInfo?.fileName) {
    fileName = receivedTransfers.get(messageId).fileInfo.fileName;
  }

  var cancelBtnHtml = isSender ? '<button class="btn btn-sm btn-link text-danger p-0 border-0 cancel-upload-btn" data-mid="' + messageId + '" title="Cancel upload" style="font-size:16px;line-height:1;text-decoration:none;"><i class="fas fa-times-circle"></i></button>' : '';

  $("#chat-display").append(`
    <div class="chat-message ${alignClass} px-3" id="progress-${messageId}">
      <div class="d-flex justify-content-between align-items-center mt-2">
        <div class="file-name" style="font-size: 14px; font-weight: 500;">${truncateName(
          fileName,
          25
        )}</div>
        ${cancelBtnHtml}
      </div>
      <div class="progress mt-2" style="height: 30px;">
        <div class="progress-bar progress-bar-striped progress-bar-animated bg-info" 
             role="progressbar" 
             style="width: 0%; font-size: 16px; line-height: 30px;" 
             aria-valuenow="0" 
             aria-valuemin="0" 
             aria-valuemax="100">
             <span class="progress-percentage">0%</span>
        </div>
      </div>
    </div>
  `);
  $("#chat-display").scrollTop($("#chat-display")[0].scrollHeight);
}

function updateProgressBar(messageId, percentage) {
  const roundedPercentage = Math.min(100, Math.round(percentage));
  $(`#progress-${messageId} .progress-bar`)
    .css("width", `${roundedPercentage}%`)
    .attr("aria-valuenow", roundedPercentage)
    .find(".progress-percentage")
    .text(`${roundedPercentage}%`);
}

function hideProgressBar(messageId) {
  $(`#progress-${messageId}`).remove();
}

function showQueuedProgress(fakeId, fileName) {
  $("#chat-display").append(`
    <div class="chat-message self px-3" id="${fakeId}">
      <div class="file-name mt-2" style="font-size: 14px; font-weight: 500;">${truncateName(
        fileName,
        25
      )}</div>
      <div class="progress mt-2" style="height: 30px;">
        <div class="progress-bar bg-secondary text-white" 
             style="width: 100%; font-size: 14px; line-height: 30px;">
          Queued...
        </div>
      </div>
    </div>
  `);
  $("#chat-display").scrollTop($("#chat-display")[0].scrollHeight);
}

function transitionToChat() {
  $("#ai-btn").addClass("d-none");
  updateNavbarForChat();

  if ($("#chat-section").hasClass("d-none")) {
    $("#login-section").removeClass("d-flex").addClass("d-none");
    $("#chat-section").removeClass("d-none");
    $("#peerIdSubmit").prop("disabled", !1).text("Disconnect");
    console.log("Transitioned to chat UI");
  }
}

function displayMessage(name, content, isSelf, type, file, messageId, status, fileType = null, fileSize = null, encryptedMeta = null) {
  const alignClass = isSelf ? "self" : "other";
  const statusIcon = isSelf
    ? `<span class="status-icon  ms-2" style="color: var(--wl-neon);"><i class="fas fa-check-double"></i></span>`
    : "";
  const timestamp = new Date().toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
  });
  let messageContent = content;

  if (type === "text") {
    messageContent = formatTextMsg(content);
  } else if (type === "location") {
    const obj = typeof content === "string" ? JSON.parse(content) : content;
    const shortUrl = obj.url;
    messageContent = `
      <div class="card shadow-sm border-0">
        <div class="ratio ratio-16x9">
          <iframe class="rounded" src="https://maps.google.com/maps?q=${obj.lat},${obj.lng}&z=15&output=embed" frameborder="0"></iframe>
        </div>
        <div class="p-2">
          <div class="fw-bold mb-1 text-truncate">${shortUrl}</div>
          <a href="${shortUrl}" target="_blank" class="btn btn-sm btn-outline-primary w-100"><i class="fas fa-map-pin me-1"></i> Go to</a>
        </div>
      </div>`;
  } else if (type === "file" && file) {
    const isImage = fileType && fileType.startsWith("image/");
    const isAudio = fileType && fileType.startsWith("audio/");
    const isVideo = fileType && fileType.startsWith("video/");

    const downloadButton = `<a href="${file}" download="${content}" class="btn btn-sm btn-secondary w-100 mt-2 d-block"><i class="fas fa-download me-2"></i>Download</a>`;
    const fileNameDisplay = `<div class="file-name" style="font-size: 13px; font-weight: 500;">${truncateName(
      content,
      25
    )}</div>`;
    const fileSizeAndType = `<div class="file-name" style="font-size: 10px;font-weight:500;">${formatBytes(
      fileSize
    )} • <span class="text-uppercase">${content.slice(
      content.lastIndexOf(".") + 1
    )}</span></div>`;

    if (isImage) {
      messageContent = `
      <div class="image-wrapper" style="width: 220px; height: 220px; overflow: hidden; border-radius: 8px;">
        <img src="${file}" alt="${content}" class="chat-thumb mt-2" style="width: 100%; height: 100%; object-fit: cover; display: block;" />
      </div>
      <br>${fileNameDisplay} ${fileSizeAndType} ${downloadButton}`;
    } else if (isAudio) {
      const containerId = `waveform-${Date.now()}`;
      messageContent = `
          <div class="card shadow-sm rounded-3 p-3 mb-2" style="background-color: #f8f9fa;">
            <div id="${containerId}" class="waveform rounded mb-3" style="width: 100%; height: 80px;"></div>

            <div class="text-center fw-semibold mb-2" style="word-break: break-word;">
              ${fileNameDisplay}
            </div>

            <div class="d-flex justify-content-center">
              <button id="btn-${containerId}" onclick="togglePlayPause('${containerId}')" class="btn btn-outline-primary btn-sm rounded-pill px-4">
                <i id="icon-${containerId}" class="fas fa-play"></i>
              </button>
            </div>
          </div>

          <div class="text-end mb-3">
            ${fileSizeAndType}
            ${downloadButton}
          </div>
        `;
      setTimeout(() => {
        const wavesurfer = WaveSurfer.create({
          container: `#${containerId}`,
          waveColor: "#ccc",
          progressColor: "#0d6efd",
          height: 80,
          responsive: !0,
        });
        wavesurfer.load(file);
        window[`player_${containerId}`] = wavesurfer;
      }, 100);
    } else if (isVideo) {
      messageContent = `
      <div class="plyr-wrapper rounded overflow-hidden mt-2" style="max-width: 100%;">
        <video id="player-${Date.now()}" class="plyr w-100" controls playsinline style="object-fit: contain; min-height: 300px;">
          <source src="${file}" type="video/webm" />
        </video>
      </div>
        <br>${fileNameDisplay} ${fileSizeAndType} ${downloadButton}`;
      setTimeout(() => {
        const players = Plyr.setup("video");
      }, 0);
    } else {
      let fileIconClass = "fa-file text-dark";

      if (fileType === "application/pdf") {
        fileIconClass = "fa-file-pdf text-danger";
      } else if (fileType.includes("word")) {
        fileIconClass = "fa-file-word text-primary";
      } else if (fileType === "application/vnd.ms-excel" || fileType === "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet") {
        fileIconClass = "fa-file-excel text-success";
      } else if (fileType === "application/vnd.ms-powerpoint" || fileType === "application/vnd.openxmlformats-officedocument.presentationml.presentation") {
        fileIconClass = "fa-file-powerpoint text-warning";
      } else if (fileType.includes("zip") || fileType.includes("rar")) {
        fileIconClass = "fa-file-archive text-muted";
      } else if (fileType.includes("text")) {
        fileIconClass = "fa-file-lines text-secondary";
      }

      messageContent = `<i class="fas ${fileIconClass} me-2 fs-4"></i> ${fileNameDisplay} ${fileSizeAndType} ${downloadButton}`;
    }
  }

  try {
    var existing = document.querySelector('[data-message-id="' + messageId + '"]');
    var encryptedAttrs = '';
    if (encryptedMeta) {
      encryptedAttrs = ' data-encrypted="true" data-msg-id="' + encryptedMeta + '"';
    }
    var newBubble = $('<div class="chat-message ' + alignClass + ' px-3" data-message-id="' + messageId + '"' + encryptedAttrs + '>' +
      '<div class="message py-1" style="font-size:12px;font-weight:450;">' + messageContent + '</div>' +
      '<div class="message-meta d-flex justify-content-end border-top border-secondary mt-2">' +
      '<span class="timestamp text-end" style="font-size:10px;">' +
      (isSelf ? '' : '<span class="name" style="font-size:12px;"></span>') + ' ' + timestamp + ' ' + statusIcon +
      '</span></div></div>');

    if (existing) {
      existing.replaceWith(newBubble[0]);
    } else {
      $("#chat-display").append(newBubble);
    }
    $("#chat-display").scrollTop($("#chat-display")[0].scrollHeight);
    console.log(`Displayed message for ${type}: ${content}, fileType: ${
      fileType || "none"
    }`);
  } catch (error) {
    console.error(`Error displaying message for ${content}:`, error);
    showAlert("Failed to display message in UI. Please refresh the page.");
  }
}

function cleanupPeerSignaling() {
  const profile = getProfile();
  if (!profile) {
    showAlert("No profile found to clean up.", !0);
    return;
  }
  console.log(`🗑️ Cleanup requested for connection key: ${profile.peerId}`);
  deletePeerFromSheet(profile.peerId);
  showAlert(`Cleaned up signaling entries for "${profile.peerId}".`, !1);
}

function deletePeerFromSheet(peerId) {
  if (!peerId) {
    console.error("❌ peerId is undefined in deletePeerFromSheet");
    return Promise.resolve();
  }

  console.log(`🗑️ Cleaning up signaling data for peerId: ${peerId}`);
  return fetch(SIGNALING_URL, {
    method: "POST",
    headers: {
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ type: "cleanup", peerId: peerId }),
  }).then((res) => res.json())
    .then((result) => {
      console.log(`✅ Cleaned up signaling data for peerId: ${peerId}`, result);
      return result;
    }).catch((err) => {
      console.error(`❌ Cleanup error for peerId: ${peerId}:`, err);
    });
}

function cleanupSignalingData(peerId, type) {
  if (!peerId) {
    console.error("❌ peerId is undefined in cleanupSignalingData");
    return Promise.resolve();
  }

  console.log(`🗑️ Cleaning up ${type} data for peerId: ${peerId}`);
  return fetch(SIGNALING_URL, {
    method: "POST",
    headers: {
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ type: "cleanup", peerId: peerId, cleanupType: type }),
  }).then((res) => res.json())
    .then((result) => {
      console.log(`✅ Cleaned up ${type} data for peerId: ${peerId}`, result);
      return result;
    }).catch((err) => {
      console.error(`❌ Cleanup error for ${type} peerId: ${peerId}:`, err);
    });
}

function updateConnectionStatus(message, percent, isFinal = !1) {
  $("#connectionStatusPanel").removeClass("d-none");
  $("#connectionStatusText").text(message);
  $("#connectionProgressBar").css("width", percent + "%");

  if (isFinal) {
    $("#connectionProgressBar").removeClass("custom-bg").addClass("bg-success");
    $("#spin-border").addClass("text-success");
  }
}

function showAlert(message, isError = !0) {
  const alertType = isError ? "alert-danger" : "alert-success";
  const alert = $(`
      <div class="alert custom-alert ${alertType} alert-dismissible fade show fixed-top d-flex align-items-center rounded-pill" role="alert" style="top: 10px; left: 50%; transform: translateX(-50%); z-index: 2000;">
        <span class="${
          isError ? "text-danger" : "text-success"
        }">${message}</span>
        <button type="button" class="btn-close" data-bs-dismiss="alert" aria-label="Close"></button>
      </div>
    `);

  $("body").append(alert);

  setTimeout(function () {
    alert.fadeOut(1000, function () {
      $(this).remove();
    });
  }, 4000);
}

function truncateName(name, len = 10) {
  name = name.trim();
  return name.length > len ? name.slice(0, len - 3) + "..." : name;
}

function togglePlayPause(containerId) {
  const player = window[`player_${containerId}`];
  const icon = document.getElementById(`icon-${containerId}`);

  if (!player) return;

  player.playPause();

  if (player.isPlaying()) {
    icon.classList.remove("fa-play");
    icon.classList.add("fa-pause");
  } else {
    icon.classList.remove("fa-pause");
    icon.classList.add("fa-play");
  }
}

function checkRelayFileLimit(fileSize) {
  if (isUsingRelay && fileSize > 50 * 1024 * 1024) {
    showAlert("TURN relay active — file transfers limited to 50 MB.", !0);
    return !1;
  }
  return !0;
}

function sendTextAsFile(text) {
  const file = new File([text], "message.txt", { type: "text/plain" });
  const queueId = `queue-${Date.now()}`;
  if (isSendingFile || mediaSendQueue.length > 0) {
    showQueuedProgress(queueId, file.name);
  }
  mediaSendQueue.push({ file, queueId });
  if (!isSendingFile) {
    processNextFileInQueue();
  }
}

function processNextFileInQueue() {
  if (pendingSendBatch.length > 0) {
    var item = pendingSendBatch.shift();
    const transfer = activeTransfers.get(item.messageId);
    const fileSize = transfer?.fileSize || item.file.size;

    if (!checkRelayFileLimit(fileSize)) {
      isSendingFile = !1;
      if (transfer) activeTransfers.delete(item.messageId);
      processNextFileInQueue();
      return;
    }

    isSendingFile = !0;
    $(`#${item.queueId}`).remove();

    const name = getPeerName() || "Peer";
    const fileUrl = URL.createObjectURL(item.file);
    displayMessage(
      name,
      item.file.name,
      !0,
      "file",
      fileUrl,
      item.messageId,
      "sent",
      transfer?.fileType || item.file.type || "application/octet-stream",
      transfer?.fileSize || item.file.size
    );
    showProgressBar(item.messageId, !0);

    setTimeout(() => { sendFileChunks(item.messageId); }, 100);
    return;
  }

  if (mediaSendQueue.length === 0) {
    isSendingFile = !1;
    return;
  }

  const queuedItem = mediaSendQueue.shift();
  const file = queuedItem.file;
  const queueId = queuedItem.queueId;

  if (!checkRelayFileLimit(file.size)) {
    isSendingFile = !1;
    processNextFileInQueue();
    return;
  }

  isSendingFile = !0;

  if (queueId) {
    $(`#${queueId}`).remove();
  }

  const name = getPeerName() || "Peer";
  const messageId = Date.now().toString();
  const useSingleChannel = file.size < 1024 * 1024;
  currentChunk = 0;
  totalChunks = Math.ceil(file.size / CHUNK_SIZE);
  const chunkParts = [];
  const numChannels = mediaChannels.length;
  const partSize = Math.ceil(file.size / numChannels);

  for (let i = 0; i < numChannels; i++) {
    const start = i * partSize;
    const end = Math.min(start + partSize, file.size);
    chunkParts[i] = [];

    for (let offset = start; offset < end; offset += CHUNK_SIZE) {
      const slice = file.slice(offset, Math.min(offset + CHUNK_SIZE, end));
      chunkParts[i].push(slice);
    }
  }

  const transferIndex = nextTransferIndex++;
  activeTransfers.set(messageId, {
    file,
    fileName: file.name,
    fileSize: file.size,
    fileType: file.type || "application/octet-stream",
    totalChunks: chunkParts.flat().length,
    chunkParts,
    useSingleChannel,
    transferIndex,
  });

  const metadata = {
    type: "file",
    name,
    messageId,
    fileName: file.name,
    fileSize: file.size,
    fileType: file.type || "application/octet-stream",
    useSingleChannel,
    transferIndex,
  };

  try {
    dataChannel.send(JSON.stringify(metadata));
    const fileUrl = URL.createObjectURL(file);
    displayMessage(name, file.name, !0, "file", fileUrl, messageId, "sent", metadata.fileType, metadata.fileSize);
    showProgressBar(messageId, !0);

    setTimeout(() => {
      sendFileChunks(messageId);
    }, 100);
  } catch (error) {
    console.error("Error sending file:", error);
    hideProgressBar(messageId);
    activeTransfers.delete(messageId);
    showAlert("Failed to send file. Please try again.");
    isSendingFile = !1;
    processNextFileInQueue();
  }
}

function updateNavbarForChat() {
  $("#headerActionsHome").addClass("d-none");
  $("#headerIdentityHome").addClass("d-none");
  $("#headerIdentityChat").removeClass("d-none");
  $("#appHeader").addClass("chat-mode");
  // Close any open 3-dot dropdown so it cannot float over the chat window.
  $(".dropdown-menu.show").removeClass("show");
  applyChatHeaderCustomization();
  if (window._wlAiMode) {
    $("#headerActionsChat").addClass("d-none");
  } else {
    $("#headerActionsChat").removeClass("d-none");
  }
}

function updateNavbarForHome() {
  $("#headerActionsHome").removeClass("d-none");
  $("#headerActionsChat").addClass("d-none");
  $("#headerIdentityHome").removeClass("d-none");
  $("#headerIdentityChat").addClass("d-none");
  $("#appHeader").removeClass("chat-mode");
  $("#appHeader")[0].style.removeProperty("--wl-chat-header-bg");
}

/* ---- Chat header status text (customizable online/offline labels) ---- */
function getChatOnlineText() {
  return (localStorage.getItem("wl_chatOnlineText") || "Online").slice(0, 15);
}

function getChatOfflineText() {
  return (localStorage.getItem("wl_chatOfflineText") || "Offline").slice(0, 15);
}

function setChatStatus(text) {
  const isOnline = text === "Online";
  const display = isOnline ? getChatOnlineText() : getChatOfflineText();
  const $row = $("#chatStatusRow");
  $("#status").text(display);
  if ($row.length) {
    $row.toggleClass("online", isOnline);
    $row.toggleClass("offline", !isOnline);
  }
}

/* ---- Chat header customization (Developer Options) ---- */
function applyChatHeaderCustomization() {
  const $row = $("#chatStatusRow");
  if (!$row.length) return;

  const size = localStorage.getItem("wl_chatStatusSize") || "normal";
  const style = localStorage.getItem("wl_chatStatusStyle") || "circle";
  const color = localStorage.getItem("wl_chatStatusColor") || "#10B981";

  $row.removeClass("status-size-small status-size-normal status-size-large status-size-xlarge");
  $row.addClass("status-size-" + size);
  $row.removeClass("status-style-circle status-style-dot status-style-filled status-style-pulse status-style-square");
  $row.addClass("status-style-" + style);
  $row.css("--wl-chat-status-color", color);

  const headerBg = localStorage.getItem("wl_chatHeaderBg") || "";
  if (headerBg) {
    $("#appHeader").css("--wl-chat-header-bg", headerBg);
  } else {
    $("#appHeader")[0].style.removeProperty("--wl-chat-header-bg");
  }

  const menuVisible = localStorage.getItem("wl_chatMenuVisible") === "true";
  $("#chatThreeDot").toggleClass("d-none", !menuVisible);

  const secureVisible = localStorage.getItem("wl_chatSecureBtnVisible") !== "false";
  $("#secureToggleBtn").toggleClass("d-none", !secureVisible);

  // Keep the visible status label in sync with the customized Online/Offline text.
  const isOnline = $row.hasClass("online");
  $("#status").text(isOnline ? getChatOnlineText() : getChatOfflineText());
}

/* ---- Homepage customization (Developer Options) ---- */
function applyHomepageCustomization() {
  const root = document.documentElement;
  const accent = localStorage.getItem("wl_homeAccent") || "#2563EB";
  const secondary = localStorage.getItem("wl_homeSecondary") || "#06B6D4";
  const anim = localStorage.getItem("wl_readyAnim") || "pulse";
  const icon = localStorage.getItem("wl_homeIcon") || "fa-paper-plane";

  root.style.setProperty("--wl-home-accent", accent);
  root.style.setProperty("--wl-home-secondary", secondary);
  root.style.setProperty("--wl-home-blue-soft", lightenColor(accent, 42));
  root.style.setProperty("--wl-home-accent-rgb", hexToRgbString(accent));

  $("#headerHomeIcon").attr("class", "fa-solid " + icon + " header-brand-icon");
  $(".landing-logo-icon i").attr("class", "fa-solid " + icon);
  const $wrapper = $(".connection-circle-wrapper");
  $wrapper.removeClass(function (i, cls) {
    return (cls.match(/\s*ready-anim-\S+/g) || []).join(" ");
  });
  $wrapper.addClass("ready-anim-" + anim);
}

/* ---- AI Chat visibility (Developer Option) ---- */
function applyAiChatVisibility() {
  const enabled = localStorage.getItem("wl_aiChatEnabled") === "true";
  // The AI FAB belongs on the homepage only — never over a chat window.
  const inChat = !$("#chat-section").hasClass("d-none");
  $("#ai-btn").toggleClass("d-none", !enabled || inChat);
}

function hexToRgbString(hex) {
  const h = (hex || "").replace("#", "");
  if (h.length !== 6) return "37, 99, 235";
  const r = parseInt(h.slice(0, 2), 16);
  const g = parseInt(h.slice(2, 4), 16);
  const b = parseInt(h.slice(4, 6), 16);
  return r + ", " + g + ", " + b;
}

function setSecureState(enabled, fromSync) {
  if (fromSync && !isSecureSyncEnabled()) return;
  secureEnabled = enabled;
  applySecureSyncTheme();
  const $btn = $("#secureToggleBtn");
  const $body = $("body");
  const $indicator = $("#secureIndicator");

  if (enabled) {
    $btn.addClass("secure-on");
    $btn.attr("aria-pressed", "true");
    $body.addClass("secure-mode-active");
    $indicator.removeClass("d-none");

    document.querySelectorAll('[data-encrypted="true"]').forEach(function (el) {
      var msgEl = el.querySelector(".message");
      if (!msgEl) return;
      var rawText = msgEl.textContent;
      (async () => {
        var decoded = await callDecode(rawText);
        if (decoded !== null) {
          msgEl.innerHTML = formatTextMsg(decoded);
        }
        el.removeAttribute("data-encrypted");
        el.removeAttribute("data-msg-id");
      })();
    });
  } else {
    $btn.removeClass("secure-on");
    $btn.attr("aria-pressed", "false");
    $body.removeClass("secure-mode-active");
    $indicator.addClass("d-none");
  }
}

function sendSecureState(enabled) {
  if (dataChannel && dataChannel.readyState === "open") {
    dataChannel.send(JSON.stringify({ type: "secure_state", enabled }));
  }
}

function handleIncomingChunk(arrayBuffer, messageId, channelLabel) {
  const transfer = mediaReceivingChunks[messageId];

  if (!transfer || !transfer.fileInfo) {
    console.warn(`⚠️ No fileInfo available for messageId: ${messageId}`);
    return;
  }

  if (!transfer.buffers) {
    transfer.buffers = [];
    transfer.receivedBytes = 0;
  }

  transfer.buffers.push(arrayBuffer);
  transfer.receivedBytes += arrayBuffer.byteLength;

  const receivedSize = transfer.receivedBytes;
  const totalSize = transfer.fileInfo.fileSize;
  updateProgressBar(messageId, (receivedSize / totalSize) * 100);

  if (receivedSize >= totalSize) {
    try {
      const blob = new Blob(transfer.buffers, {
        type: transfer.fileInfo.fileType || "application/octet-stream",
      });
      const url = URL.createObjectURL(blob);

      displayMessage(
        transfer.fileInfo.name,
        transfer.fileInfo.fileName,
        !1,
        "file",
        url,
        messageId,
        "delivered",
        transfer.fileInfo.fileType,
        transfer.fileInfo.fileSize
      );
    } catch (err) {
      console.error(`Error creating blob from chunks for ${messageId}:`, err);
      showAlert("Failed to reconstruct received file.");
    }

    hideProgressBar(messageId);
    delete mediaReceivingChunks[messageId];
  }
}

function showPeerOfflineModal() {
  if ($("#peerOfflineModal").length > 0) return;

  const modalHtml = `
    <div class="modal fade" id="peerOfflineModal" tabindex="-1" aria-labelledby="peerOfflineModalLabel" aria-hidden="true">
      <div class="modal-dialog modal-dialog-centered">
        <div class="modal-content text-center">
          <div class="modal-header">
            <h5 class="modal-title w-100" id="peerOfflineModalLabel">Connection Lost</h5>
          </div>
          <div class="modal-body">
            <p>Your peer seems to be offline or has closed the chat.</p>
          </div>
          <div class="modal-footer justify-content-center">
            <button type="button" class="btn btn-primary" onclick="location.reload()">Reload</button>
          </div>
        </div>
      </div>
    </div>
  `;

  $("body").append(modalHtml);
  const modal = new bootstrap.Modal(document.getElementById("peerOfflineModal"));
  modal.show();
}

function formatTextMsg(text) {
  if (!text) return "";

  text = text.replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

  text = text.replace(/`([^`]+?)`/g, "<code>$1</code>");
  text = text.replace(/\*([^\*]+?)\*/g, "<strong>$1</strong>");
  text = text.replace(/_([^_]+?)_/g, "<em>$1</em>");
  text = text.replace(/~([^~]+?)~/g, "<s>$1</s>");
  text = text.replace(/(https?:\/\/[^\s]+)/g, `<a href="$1" target="_blank" rel="noopener noreferrer">$1</a>`);

  return text.replace(/\n/g, "<br>");
}

function formatBytes(sizeInBytes) {
  const units = ["Bytes", "KB", "MB", "GB", "TB"];

  if (sizeInBytes === 0) return "0 Bytes";

  const i = Math.floor(Math.log(sizeInBytes) / Math.log(1024));
  const size = sizeInBytes / Math.pow(1024, i);

  return `${size < 10 ? size.toFixed(1) : Math.round(size)} ${units[i]}`;
}

function showImagePreview(imageSrc, filename, filesize) {
  setImagePreviewChangeButton(false);
  const modal = document.getElementById('imagePreviewModal');
  const img = document.getElementById('imagePreviewImg');
  const filenameEl = document.getElementById('imagePreviewFilename');

  img.src = imageSrc;
  filenameEl.textContent = filename || 'Image';
  modal.setAttribute('data-current-src', imageSrc);
  modal.setAttribute('data-current-filename', filename || 'Image');
  modal.classList.remove('d-none');
  document.body.style.overflow = 'hidden';
}

// Toggles the extra "Change Photo" button inside the shared image preview.
// It stays hidden for normal chat image previews and is shown only when a
// profile display picture is previewed.
function setImagePreviewChangeButton(show) {
  const btn = document.getElementById('imagePreviewChange');
  if (btn) btn.classList.toggle('d-none', !show);
}

// Reuses the shared image preview modal for a profile display picture.
function showProfileImagePreview(imageSrc, allowChange) {
  showImagePreview(imageSrc, 'display-picture.jpg', null);
  setImagePreviewChangeButton(!!allowChange);
}

function hideImagePreview() {
  const modal = document.getElementById('imagePreviewModal');
  modal.classList.add('d-none');
  document.body.style.overflow = '';
}

function downloadImage() {
  const modal = document.getElementById('imagePreviewModal');
  const imageSrc = modal.getAttribute('data-current-src');
  const filename = modal.getAttribute('data-current-filename');

  if (imageSrc) {
    const link = document.createElement('a');
    link.href = imageSrc;
    link.download = filename || 'image';
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  }
}

$(document).ready(() => {
  $('#imagePreviewClose').click(hideImagePreview);
  $('#imagePreviewDownload').click(downloadImage);

  $('#imagePreviewChange').click(function () {
    hideImagePreview();
    setTimeout(function () {
      const input = document.getElementById('profileDpInput');
      if (input) input.click();
    }, 250);
  });

  $('#imagePreviewModal').click(function (e) {
    if (e.target === this) {
      hideImagePreview();
    }
  });

  $(document).keydown(function (e) {
    if (e.key === 'Escape' && !$('#imagePreviewModal').hasClass('d-none')) {
      hideImagePreview();
    }
  });

  $(document).on('click', '.chat-message img', function (e) {
    e.preventDefault();
    const img = $(this);
    const src = img.attr('src');
    const alt = img.attr('alt') || 'Image';
    let fileSize = null;

    const messageContainer = img.closest('.chat-message');
    const fileSizeElements = messageContainer.find('.file-name, .text-end, .mb-3');

    fileSizeElements.each(function () {
      const text = $(this).text();

      if (text && (text.includes('KB') || text.includes('MB') || text.includes('GB') || text.includes('Bytes'))) {
        const match = text.match(/(\d+(?:\.\d+)?\s*(?:Bytes|KB|MB|GB|TB))/i);

        if (match) {
          fileSize = match[1];
          return !1;
        }
      }
    });

    showImagePreview(src, alt, fileSize);
  });
});

/* ================================================================
   PERSISTENT CONNECTION NAVIGATION LAYER
   Keeps an active WebRTC session alive while the user browses the
   secondary pages (Settings, About, FAQ, ...) by hosting them inside
   a full-viewport iframe. The PeerConnection/DataChannel never unloads
   because index.html itself never navigates away.
   ================================================================ */
let wlPageOverlayOpen = false;

function isConnectionActive() {
  return !!(activeSession && activeSession.active);
}

function wlInternalPageUrl(href) {
  if (!href || typeof href !== "string") return null;
  href = href.trim();
  if (!href || href.charAt(0) === "#" || href.charAt(0) === "/" ||
      /^(https?:|mailto:|tel:|javascript:)/i.test(href)) {
    return null;
  }
  if (!/\.(html?)$/i.test(href)) return null;
  return href;
}

function updateConnectionBanner() {
  const $overlay = $("#wlPageOverlay");
  if (!$overlay.length) return;

  if (!wlPageOverlayOpen || $overlay.hasClass("d-none")) {
    $overlay.addClass("d-none");
    return;
  }

  const channelOpen = !!(dataChannel && dataChannel.readyState === "open");
  const sessionActive = isConnectionActive();

  let state;
  if (channelOpen) state = "connected";
  else if (sessionActive) state = "connecting";
  else state = "disconnected";

  if (state === "disconnected") {
    // The session ended while we were browsing another page.
    closePageOverlay();
    return;
  }

  $("#wlConnBanner")
    .removeClass("wl-conn-connected wl-conn-connecting")
    .addClass("wl-conn-" + state);
  $("#wlConnText").text(state === "connected" ? "Connected" : "Connecting");
}

function openPageOverlay(url) {
  const $overlay = $("#wlPageOverlay");
  const frame = document.getElementById("wlPageFrame");
  if (!$overlay.length || !frame) return;

  $(".modal.show").modal("hide");

  wlPageOverlayOpen = true;
  $overlay.removeClass("d-none").attr("aria-hidden", "false");
  frame.onload = wlSetupIframePage;
  frame.src = url;
  updateConnectionBanner();
}

function closePageOverlay() {
  if (!wlPageOverlayOpen) return;
  wlPageOverlayOpen = false;

  const frame = document.getElementById("wlPageFrame");
  if (frame) {
    frame.onload = null;
    frame.src = "about:blank";
  }
  $("#wlPageOverlay").addClass("d-none").attr("aria-hidden", "true");

  // Returning to the chat re-applies any customizations made on the
  // hosted pages. The navbar itself stays in sync via the MutationObserver.
  if (isConnectionActive()) {
    applyChatHeaderCustomization();
    applyHomepageCustomization();
    applyAiChatVisibility();
  }
  updateConnectionBanner();
}

function wlSetupIframePage() {
  const frame = document.getElementById("wlPageFrame");
  if (!frame || !frame.contentWindow) return;

  // If the hosted page navigated back to the main app, treat it as
  // "Back to Chat" — never run a second copy of the app.
  let path = "";
  try { path = frame.contentWindow.location.pathname || ""; } catch (e) {}
  const page = (path.split("/").pop() || "").toLowerCase();
  if (page === "" || page === "index.html") {
    closePageOverlay();
    return;
  }

  let doc = null;
  try { doc = frame.contentDocument; } catch (e) {}
  if (!doc) return;

  // Intercept the hosted page's "back to app" controls so a full
  // navigation cannot unload the live connection.
  doc.addEventListener("click", function (e) {
    const t = e.target;
    if (!t || !t.closest) return;
    const back = t.closest(".back-icon, a[href$='index.html'], a[href='index.html'], [onclick*='index.html']");
    if (back) {
      e.preventDefault();
      e.stopPropagation();
      closePageOverlay();
    }
  }, true);
}

function disconnectActiveSession() {
  const session = activeSession;
  if (session) {
    session.active = !1;
    session.cancelled = !0;
    if (session.stopPolling) session.stopPolling();
    if (session.closePC) session.closePC();
  }
  if (activeSession === session) activeSession = null;

  if (dataChannel) {
    try { dataChannel.close(); } catch (e) {}
    dataChannel = null;
  }
  (mediaChannels || []).forEach(function (ch) {
    try { ch.close(); } catch (e) {}
  });
  mediaChannels = [];
  if (localConnection) {
    try { localConnection.close(); } catch (e) {}
    localConnection = null;
  }

  clearPingInterval();
  isManuallyConnecting = !1;
  setChatStatus("Offline");
  $("#connectionStatusPanel").addClass("d-none");
  if (typeof window.stopConnectionCircle === "function") window.stopConnectionCircle();

  const pid = session && session.peerId ? session.peerId : peerId;
  if (pid) deletePeerFromSheet(pid);

  closePageOverlay();
  wlReturnToReady();
  updateConnectionBanner();
}

function wlReturnToReady() {
  updateNavbarForHome();
  $("#chat-section").addClass("d-none");
  $("#login-section").removeClass("d-none").addClass("d-flex");

  const circle = document.getElementById("connectionCircle");
  const icon = document.getElementById("connectionCircleIcon");
  const st = document.getElementById("connectionCircleStatus");
  const tmr = document.getElementById("connectionCircleTimer");
  if (circle) circle.classList.remove("searching", "connected");
  if (icon) icon.className = "fas fa-plug connection-icon";
  if (st) st.textContent = "Ready";
  if (tmr) tmr.textContent = "";

  const fill = document.getElementById("fillWater");
  if (fill) fill.style.height = "0%";
  const wrapper = document.querySelector(".connection-circle-wrapper");
  if (wrapper) wrapper.classList.remove("busy");
  const la = document.getElementById("landingActions");
  if (la) la.style.display = "";
  const cancel = document.getElementById("cancelJoinBtn");
  if (cancel) cancel.classList.add("d-none");
}

function wlHandleRefresh() {
  cleanupPeerSignaling();
  location.reload();
}

$(document).ready(function () {
  /* ---- Route internal page links through the hosted overlay ---- */
  $(document).on("click", "a[href]", function (e) {
    if (!isConnectionActive()) return;
    const url = wlInternalPageUrl(this.getAttribute("href"));
    if (!url) return;
    e.preventDefault();
    openPageOverlay(url);
  });

  /* ---- Floating banner controls ---- */
  $("#wlConnBack").on("click", function () {
    closePageOverlay();
  });
  $("#wlConnClose").on("click", function () {
    disconnectActiveSession();
  });

  /* ---- Refresh must never silently kill a live connection ---- */
  $("#reloadBtn").off("click").on("click", wlHandleRefresh);
  $("#chatReloadItem").off("click").on("click", wlHandleRefresh);

  /* ---- Keep the banner in sync with the real connection state ---- */
  setInterval(updateConnectionBanner, 1000);
});
