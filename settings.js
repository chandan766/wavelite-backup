(function () {
  "use strict";

  var WL_DEFAULT_BLUE = "#2563EB";
  var WL_DEFAULT_CYAN = "#06B6D4";

  /* ---- Color utilities (shared with main app) ---- */
  function hexToHsl(hex) {
    let r = parseInt(hex.slice(1, 3), 16) / 255, g = parseInt(hex.slice(3, 5), 16) / 255, b = parseInt(hex.slice(5, 7), 16) / 255;
    let max = Math.max(r, g, b), min = Math.min(r, g, b), h, s, l = (max + min) / 2;
    if (max === min) { h = s = 0; } else {
      let d = max - min;
      s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
      switch (max) { case r: h = ((g - b) / d + (g < b ? 6 : 0)) / 6; break; case g: h = ((b - r) / d + 2) / 6; break; case b: h = ((r - g) / d + 4) / 6; break; }
    }
    return { h: Math.round(h * 360), s: Math.round(s * 100), l: Math.round(l * 100) };
  }

  function hslToHex(h, s, l) {
    s /= 100; l /= 100;
    let c = (1 - Math.abs(2 * l - 1)) * s, x = c * (1 - Math.abs((h / 60) % 2 - 1)), m = l - c / 2, r, g, b;
    if (h < 60) { r = c; g = x; b = 0; } else if (h < 120) { r = x; g = c; b = 0; } else if (h < 180) { r = 0; g = c; b = x; } else if (h < 240) { r = 0; g = x; b = c; } else if (h < 300) { r = x; g = 0; b = c; } else { r = c; g = 0; b = x; }
    let toHex = (n) => Math.round((n + m) * 255).toString(16).padStart(2, '0');
    return '#' + toHex(r) + toHex(g) + toHex(b);
  }

  function lightenColor(hex, amt) {
    let hsl = hexToHsl(hex);
    hsl.l = Math.min(100, hsl.l + amt);
    return hslToHex(hsl.h, hsl.s, hsl.l);
  }

  function darkenColor(hex, amt) {
    let hsl = hexToHsl(hex);
    hsl.l = Math.max(0, hsl.l - amt);
    return hslToHex(hsl.h, hsl.s, hsl.l);
  }

  function shiftHue(hex, deg) {
    let hsl = hexToHsl(hex);
    hsl.h = (hsl.h + deg + 360) % 360;
    return hslToHex(hsl.h, hsl.s, hsl.l);
  }

  /* ---- Theme ---- */
  function applyThemeColor(baseHex) {
    const root = document.documentElement;
    const blue = baseHex || WL_DEFAULT_BLUE;
    root.style.setProperty('--wl-blue', blue);
    root.style.setProperty('--wl-blue-light', lightenColor(blue, 8));
    root.style.setProperty('--wl-blue-soft', lightenColor(blue, 42));
    root.style.setProperty('--wl-blue-pale', lightenColor(blue, 62));
    root.style.setProperty('--wl-blue-bg', blue + '14');
    root.style.setProperty('--wl-blue-hover', darkenColor(blue, 10));
    root.style.setProperty('--wl-cyan', WL_DEFAULT_CYAN);
    root.style.setProperty('--wl-cyan-soft', lightenColor(WL_DEFAULT_CYAN, 38));
    root.style.setProperty('--wl-shadow-blue', `0 8px 32px ${blue}29`);

    const picker = document.getElementById('themeColorPicker');
    const value = document.getElementById('themeColorValue');
    if (picker) picker.value = baseHex || WL_DEFAULT_BLUE;
    if (value) value.textContent = baseHex || WL_DEFAULT_BLUE;
  }

  function loadTheme() {
    applyThemeColor(localStorage.getItem('wl_themeColor') || WL_DEFAULT_BLUE);
  }

  function resetTheme() {
    localStorage.removeItem('wl_themeColor');
    applyThemeColor(WL_DEFAULT_BLUE);
  }

  /* ---- Notifications ---- */
  function isNotificationsEnabled() {
    return localStorage.getItem('wl_notificationsEnabled') !== 'false';
  }

  function isNotificationEffectivelyEnabled() {
    return 'Notification' in window &&
      Notification.permission === 'granted' &&
      isNotificationsEnabled();
  }

  function updateNotificationSetting() {
    var track = document.getElementById('notificationToggleTrack');
    var status = document.getElementById('notificationStatus');
    status.className = 'settings-status';
    if (!('Notification' in window)) {
      if (track) track.classList.remove('secure-on');
      status.textContent = 'Notifications are not supported in this browser.';
      return;
    }
    if (Notification.permission === 'granted') {
      if (isNotificationsEnabled()) {
        if (track) track.classList.add('secure-on');
        status.textContent = 'Notifications are enabled.';
      } else {
        if (track) track.classList.remove('secure-on');
        status.textContent = 'Notifications are paused until re-enabled.';
      }
    } else if (Notification.permission === 'denied') {
      if (track) track.classList.remove('secure-on');
      status.textContent = 'Notifications are blocked by the browser. Allow them from your browser settings to enable.';
      status.className = 'settings-status danger';
    } else {
      if (track) track.classList.remove('secure-on');
      status.textContent = 'Notifications are currently off.';
    }
  }

  function toggleNotification() {
    var status = document.getElementById('notificationStatus');
    if (!('Notification' in window)) return;
    if (isNotificationEffectivelyEnabled()) {
      localStorage.setItem('wl_notificationsEnabled', 'false');
      updateNotificationSetting();
      status.className = 'settings-status success';
      status.textContent = 'Notifications disabled.';
      return;
    }
    if (Notification.permission === 'denied') {
      updateNotificationSetting();
      return;
    }
    if (Notification.permission === 'granted') {
      localStorage.setItem('wl_notificationsEnabled', 'true');
      updateNotificationSetting();
      status.className = 'settings-status success';
      status.textContent = 'Notifications enabled.';
      return;
    }
    Notification.requestPermission().then(function (permission) {
      if (permission === 'granted') {
        localStorage.setItem('wl_notificationsEnabled', 'true');
        updateNotificationSetting();
        status.className = 'settings-status success';
        status.textContent = 'Notifications enabled.';
      } else {
        updateNotificationSetting();
      }
    });
  }

  /* ---- Search Timeout ---- */
  function loadSearchTimeout() {
    var slider = document.getElementById('searchTimeoutSlider');
    var value = document.getElementById('searchTimeoutValue');
    if (!slider || !value) return;
    var saved = parseInt(localStorage.getItem('wl_searchTimeout'), 10);
    if (isNaN(saved)) saved = 120;
    saved = Math.min(300, Math.max(30, saved));
    slider.value = saved;
    value.textContent = saved + 's';
  }

  function resetSearchTimeout() {
    localStorage.removeItem('wl_searchTimeout');
    loadSearchTimeout();
  }

  /* ---- Status helper ---- */
  function flashStatus(elId, msg, isError) {
    var el = document.getElementById(elId);
    if (!el) return;
    el.className = 'settings-status ' + (isError ? 'danger' : 'success');
    el.textContent = msg;
    setTimeout(function () { el.textContent = ''; }, 3000);
  }

  /* ---- Init ---- */
  loadTheme();

  document.getElementById('themeColorPicker').addEventListener('input', function () {
    var color = this.value;
    document.getElementById('themeColorValue').textContent = color;
    localStorage.setItem('wl_themeColor', color);
    applyThemeColor(color);
    flashStatus('themeSaveStatus', 'Theme applied');
  });

  document.getElementById('resetThemeBtn').addEventListener('click', function () {
    resetTheme();
    flashStatus('themeSaveStatus', 'Theme reset to default');
  });

  document.getElementById('notificationToggleSwitch').addEventListener('click', toggleNotification);

  document.getElementById('searchTimeoutSlider').addEventListener('input', function () {
    var val = parseInt(this.value, 10);
    if (isNaN(val)) return;
    localStorage.setItem('wl_searchTimeout', String(val));
    document.getElementById('searchTimeoutValue').textContent = val + 's';
    flashStatus('searchTimeoutStatus', 'Search timeout set to ' + val + ' seconds');
  });

  document.getElementById('restoreDefaultsBtn').addEventListener('click', function () {
    localStorage.removeItem('wl_themeColor');
    localStorage.removeItem('wl_notificationsEnabled');
    applyThemeColor(WL_DEFAULT_BLUE);
    updateNotificationSetting();
    resetSearchTimeout();
    flashStatus('restoreStatus', 'Settings restored to defaults');
  });

  updateNotificationSetting();
  loadSearchTimeout();
})();
