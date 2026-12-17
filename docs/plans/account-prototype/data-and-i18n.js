/* ==========================================================================
   Data, SVG Icons, Real Bilingual i18n Strings (zh-CN / en), G1–G17 Gap Map
   and Reactive App State for Cognia Account Management Replica
   ========================================================================== */

;(function () {
  "use strict"

  const ICONS = {
    arrowLeft: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m12 19-7-7 7-7"/><path d="M19 12H5"/></svg>`,
    chevronRight: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m9 18 6-6-6-6"/></svg>`,
    chevronDown: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg>`,
    keyRound: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M2.586 17.414A2 2 0 0 0 2 18.828V21a1 1 0 0 0 1 1h3a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h1a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h.172a2 2 0 0 0 1.414-.586l.814-.814a6.5 6.5 0 1 0-4-4z"/><circle cx="16.5" cy="7.5" r=".5" fill="currentColor"/></svg>`,
    usersRound: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 21a8 8 0 0 0-16 0"/><circle cx="10" cy="8" r="5"/><path d="M22 20c0-3.37-2-6.5-4-8a5 5 0 0 0-.45-8.3"/></svg>`,
    userRound: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="8" r="5"/><path d="M20 21a8 8 0 0 0-16 0"/></svg>`,
    link: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg>`,
    lock: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="18" height="11" x="3" y="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>`,
    lockKeyhole: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="16" r="1"/><rect x="3" y="10" width="18" height="12" rx="2"/><path d="M7 10V7a5 5 0 0 1 10 0v3"/></svg>`,
    logIn: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4"/><polyline points="10 17 15 12 10 7"/><line x1="15" x2="3" y1="12" y2="12"/></svg>`,
    logOut: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><polyline points="16 17 21 12 16 7"/><line x1="21" x2="9" y1="12" y2="12"/></svg>`,
    plugZap: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6.3 20.3a2.4 2.4 0 0 0 3.4 0L12 18l-6-6-2.3 2.3a2.4 2.4 0 0 0 0 3.4Z"/><path d="m2 22 3-3"/><path d="M7.5 13.5 10 11"/><path d="M10.5 16.5 13 14"/><path d="m18 3-4 4h6l-4 4"/></svg>`,
    refresh: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/><path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16"/><path d="M8 16H3v5"/></svg>`,
    copy: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/></svg>`,
    cloud: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z"/></svg>`,
    cloudOff: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m2 2 20 20"/><path d="M5.782 5.782A7 7 0 0 0 9 19h8.5a4.5 4.5 0 0 0 1.307-.193"/><path d="M21.532 16.5A4.5 4.5 0 0 0 17.5 10h-1.79A7.008 7.008 0 0 0 10 5.07"/></svg>`,
    wifiOff: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h.01"/><path d="M8.5 16.429a5 5 0 0 1 7 0"/><path d="M5 12.859a10 10 0 0 1 5.17-2.69"/><path d="M19 12.859a10 10 0 0 0-2.007-1.523"/><path d="M2 8.82a15 15 0 0 1 4.177-2.643"/><path d="M22 8.82a15 15 0 0 0-11.288-3.764"/><path d="m2 2 20 20"/></svg>`,
    monitor: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="20" height="14" x="2" y="3" rx="2"/><line x1="8" x2="16" y1="21" y2="21"/><line x1="12" x2="12" y1="17" y2="21"/></svg>`,
    laptop: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 16V7a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v9m16 0H4m16 0 1.28 2.55a1 1 0 0 1-.9 1.45H3.62a1 1 0 0 1-.9-1.45L4 16"/></svg>`,
    smartphone: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="14" height="20" x="5" y="2" rx="2" ry="2"/><path d="M12 18h.01"/></svg>`,
    globe: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><path d="M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20"/><path d="M2 12h20"/></svg>`,
    search: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/></svg>`,
    plus: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12h14"/><path d="M12 5v14"/></svg>`,
    trash: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/></svg>`,
    check: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg>`,
    checkCircle: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><path d="m9 12 2 2 4-4"/></svg>`,
    alertTriangle: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z"/><path d="M12 9v4"/><path d="M12 17h.01"/></svg>`,
    shieldCheck: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z"/><path d="m9 12 2 2 4-4"/></svg>`,
    shieldAlert: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z"/><path d="M12 8v4"/><path d="M12 16h.01"/></svg>`,
    fingerprint: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 10a2 2 0 0 0-2 2c0 1.02-.1 2.51-.26 4"/><path d="M14 13.12c0 2.38 0 6.38-1 8.88"/><path d="M17.29 21.02c.12-.6.43-2.3.5-3.02"/><path d="M2 12a10 10 0 0 1 18-6"/><path d="M2 16h.01"/><path d="M21.8 16c.2-2 .131-5.354 0-6"/><path d="M5 19.5C5.5 18 6 15 6 12a6 6 0 0 1 .34-2"/><path d="M8.65 22c.21-.66.45-1.32.57-2"/><path d="M9 6.8a6 6 0 0 1 9 5.2v2"/></svg>`,
    grid: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="7" height="7" x="3" y="3" rx="1"/><rect width="7" height="7" x="14" y="3" rx="1"/><rect width="7" height="7" x="14" y="14" rx="1"/><rect width="7" height="7" x="3" y="14" rx="1"/></svg>`,
    download: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" x2="12" y1="15" y2="3"/></svg>`,
    undo: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 14 4 9l5-5"/><path d="M4 9h10.5a5.5 5.5 0 0 1 5.5 5.5a5.5 5.5 0 0 1-5.5 5.5H11"/></svg>`,
    archive: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="20" height="5" x="2" y="3" rx="1"/><path d="M4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8"/><path d="M10 12h4"/></svg>`,
    imagePlus: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M16 5h6"/><path d="M19 2v6"/><path d="M21 11.5V19a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h7.5"/><path d="m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21"/><circle cx="9" cy="9" r="2"/></svg>`,
    building: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="16" height="20" x="4" y="2" rx="2" ry="2"/><path d="M9 22v-4h6v4"/><path d="M8 6h.01"/><path d="M16 6h.01"/><path d="M12 6h.01"/><path d="M12 10h.01"/><path d="M12 14h.01"/><path d="M16 10h.01"/><path d="M16 14h.01"/><path d="M8 10h.01"/><path d="M8 14h.01"/></svg>`,
    arrowLeftRight: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M8 3 4 7l4 4"/><path d="M4 7h16"/><path d="m16 21 4-4-4-4"/><path d="M20 17H4"/></svg>`,
    settings: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z"/><circle cx="12" cy="12" r="3"/></svg>`,
    cable: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17 21v-2a1 1 0 0 1-1-1v-1a2 2 0 0 1 2-2h2a2 2 0 0 1 2 2v1a1 1 0 0 1-1 1"/><path d="M19 15V6.5a1 1 0 0 0-7 0v11a1 1 0 0 1-7 0V9"/><path d="M21 21v-2h-4"/><path d="M3 5h4V3"/><path d="M7 5a1 1 0 0 1 1 1v1a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V6a1 1 0 0 1 1-1V3"/></svg>`,
    radioTower: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4.9 16.1C1 12.2 1 5.8 4.9 1.9"/><path d="M7.8 4.7a6.14 6.14 0 0 0-.8 7.5"/><circle cx="12" cy="9" r="2"/><path d="M16.2 4.8c2 2 2.26 5.11.8 7.47"/><path d="M19.1 1.9a9.96 9.96 0 0 1 0 14.1"/><path d="M9.5 18h5"/><path d="m8 22 4-11 4 11"/></svg>`,
    server: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="20" height="8" x="2" y="2" rx="2" ry="2"/><rect width="20" height="8" x="2" y="14" rx="2" ry="2"/><line x1="6" x2="6.01" y1="6" y2="6"/><line x1="6" x2="6.01" y1="18" y2="18"/></svg>`,
    database: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><ellipse cx="12" cy="5" rx="9" ry="3"/><path d="M3 5V19A9 3 0 0 0 21 19V5"/><path d="M3 12A9 3 0 0 0 21 12"/></svg>`,
    zap: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 14a1 1 0 0 1-.78-1.63l9.9-10.2a.5.5 0 0 1 .86.46l-1.92 6.02A1 1 0 0 0 13 10h7a1 1 0 0 1 .78 1.63l-9.9 10.2a.5.5 0 0 1-.86-.46l1.92-6.02A1 1 0 0 0 11 14z"/></svg>`,
    gauge: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m12 14 4-4"/><path d="M3.34 19a10 10 0 1 1 17.32 0"/></svg>`,
    sun: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="4"/><path d="M12 2v2"/><path d="M12 20v2"/><path d="m4.93 4.93 1.41 1.41"/><path d="m17.66 17.66 1.41 1.41"/><path d="M2 12h2"/><path d="M20 12h2"/><path d="m6.34 17.66-1.41 1.41"/><path d="m19.07 4.93-1.41 1.41"/></svg>`,
    moon: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/></svg>`,
    sunMoon: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 8a2.83 2.83 0 0 0 4 4 4 4 0 1 1-4-4"/><path d="M12 2v2"/><path d="M12 20v2"/><path d="m4.9 4.9 1.4 1.4"/><path d="m17.7 17.7 1.4 1.4"/><path d="M2 12h2"/><path d="M20 12h2"/><path d="m6.3 17.7-1.4 1.4"/><path d="m19.1 4.9-1.4 1.4"/></svg>`,
    eye: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/></svg>`,
    eyeOff: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9.88 9.88a3 3 0 1 0 4.24 4.24"/><path d="M10.73 5.08A10.43 10.43 0 0 1 12 5c7 0 10 7 10 7a13.16 13.16 0 0 1-1.67 2.68"/><path d="M6.61 6.61A13.526 13.526 0 0 0 2 12s3 7 10 7a9.74 9.74 0 0 0 5.39-1.61"/><line x1="2" x2="22" y1="2" y2="22"/></svg>`,
    moreHorizontal: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/><circle cx="5" cy="12" r="1"/></svg>`,
    moreVertical: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="1"/><circle cx="12" cy="5" r="1"/><circle cx="12" cy="19" r="1"/></svg>`,
    x: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>`,
    xCircle: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><path d="m15 9-6 6"/><path d="m9 9 6 6"/></svg>`,
    bell: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9"/><path d="M10.3 21a1.94 1.94 0 0 0 3.4 0"/></svg>`,
    messageSquare: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>`,
    scan: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 7V5a2 2 0 0 1 2-2h2"/><path d="M17 3h2a2 2 0 0 1 2 2v2"/><path d="M21 17v2a2 2 0 0 1-2 2h-2"/><path d="M7 21H5a2 2 0 0 1-2-2v-2"/></svg>`,
    spinner: `<svg class="spin" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 12a9 9 0 1 1-6.219-8.56"/></svg>`,
    mailWarning: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 10.5V6a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2v12c0 1.1.9 2 2 2h12.5"/><path d="m22 7-8.97 5.7a1.94 1.94 0 0 1-2.06 0L2 7"/><path d="M20 14v4"/><path d="M20 22v.01"/></svg>`,
    searchCheck: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m8 11 2 2 4-4"/><circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/></svg>`,
    send: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m22 2-7 20-4-9-9-4Z"/><path d="M22 2 11 13"/></svg>`,
    circleDashed: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-dasharray="3 3"><circle cx="12" cy="12" r="9"/></svg>`,
    // Brand Marks
    brandFeishu: `<svg viewBox="0 0 24 24" width="18" height="18"><path fill="#00D6B9" d="M3.5 5.6 11.2 12l-3.9 2.3L3 9.7c-.4-.4-.5-1.1-.2-1.7l.7-2.4Z"/><path fill="#3370FF" d="M3.5 5.6c.4-.5 1.1-.6 1.7-.3l11.6 5.9-5.6 3.5-7.7-9.1Z"/><path fill="#133C9A" d="M11.2 12l5.6-3.5 4.2 3.1c.6.4.6 1.3 0 1.7L9.3 19.6c-.7.4-1.6.1-1.9-.6l-.1-4.7L11.2 12Z"/></svg>`,
    brandGithub: `<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor"><path d="M12 2C6.477 2 2 6.484 2 12.017c0 4.425 2.865 8.18 6.839 9.504.5.092.682-.217.682-.483 0-.237-.008-.868-.013-1.703-2.782.605-3.369-1.343-3.369-1.343-.454-1.158-1.11-1.466-1.11-1.466-.908-.62.069-.608.069-.608 1.003.07 1.53 1.032 1.53 1.032.892 1.53 2.341 1.088 2.91.832.092-.647.35-1.088.636-1.338-2.22-.253-4.555-1.113-4.555-4.951 0-1.093.39-1.988 1.029-2.688-.103-.253-.446-1.272.098-2.65 0 0 .84-.27 2.75 1.026A9.564 9.564 0 0 1 12 6.844a9.59 9.59 0 0 1 2.504.337c1.909-1.296 2.747-1.027 2.747-1.027.546 1.379.202 2.398.1 2.651.64.7 1.028 1.595 1.028 2.688 0 3.848-2.339 4.695-4.566 4.943.359.309.678.92.678 1.855 0 1.338-.012 2.419-.012 2.747 0 .268.18.58.688.482A10.019 10.019 0 0 0 22 12.017C22 6.484 17.522 2 12 2z"/></svg>`,
    brandGoogle: `<svg viewBox="0 0 24 24" width="18" height="18"><path fill="#4285F4" d="M21.8 12.2c0-.7-.1-1.4-.2-2H12v3.9h5.5c-.2 1.3-1 2.3-2 3v2.5h3.3c1.9-1.8 3-4.4 3-7.4z"/><path fill="#34A853" d="M12 22c2.7 0 5-.9 6.7-2.4l-3.3-2.5c-.9.6-2 1-3.4 1-2.6 0-4.9-1.8-5.7-4.2H2.9v2.6C4.6 19.8 8 22 12 22z"/><path fill="#FBBC05" d="M6.3 13.9c-.2-.6-.3-1.3-.3-1.9s.1-1.3.3-1.9V7.5H2.9C2.3 8.8 2 10.4 2 12s.3 3.2.9 4.5l3.4-2.6z"/><path fill="#EA4335" d="M12 5.9c1.5 0 2.8.5 3.9 1.5l2.9-2.9C17 2.9 14.7 2 12 2 8 2 4.6 4.2 2.9 7.5l3.4 2.6c.8-2.4 3.1-4.2 5.7-4.2z"/></svg>`,
    brandApple: `<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor"><path d="M16.365 1.43c0 1.14-.493 2.27-1.177 3.08-.744.9-1.99 1.57-2.987 1.57-.12 0-.23-.02-.3-.03-.01-.06-.04-.22-.04-.39 0-1.15.572-2.27 1.206-2.98.804-.94 2.142-1.64 3.248-1.68.03.13.05.28.05.43zm4.565 15.71c-.03.07-.463 1.58-1.518 3.12-.945 1.34-1.94 2.71-3.43 2.71-1.517 0-1.9-.88-3.63-.88-1.698 0-2.302.91-3.67.91-1.377 0-2.332-1.26-3.428-2.8-1.287-1.82-2.323-4.63-2.323-7.28 0-4.28 2.797-6.55 5.552-6.55 1.448 0 2.675.95 3.6.95.865 0 2.222-1.01 3.902-1.01.613 0 2.886.06 4.374 2.19-.13.09-2.383 1.37-2.383 4.19 0 3.26 2.854 4.42 2.955 4.45z"/></svg>`,
  }

  function icon(name, cls) {
    const svg = ICONS[name] || ""
    if (!cls) return svg
    return svg.replace("<svg ", `<svg class="${cls}" `)
  }

  function brandIcon(provider) {
    if (provider === "feishu" || provider === "feishu-web" || provider === "lark")
      return ICONS.brandFeishu
    if (provider === "github") return ICONS.brandGithub
    if (provider === "google") return ICONS.brandGoogle
    if (provider === "apple") return ICONS.brandApple
    return ICONS.logIn
  }

  // Exact bilingual copy sourced from i18n/messages/{en,zh-CN}/
  const I18N = {
    en: {
      settings: "Settings",
      account: "Account",
      subscription: "Subscription",
      security: "Security & Privacy",
      data: "Data & Credentials",
      connectivity: "Connectivity & Devices",
      externalServices: "External Services",
      hostUnavailableTitle: "Not available on this host",
      hostUnavailableBody:
        "This section administers a capability the host you are connected to doesn't provide — it needs the desktop app, or a paired host that runs it. Open Cognia there to use it.",
      // settings.account
      sa: {
        title: "Account",
        description: "Your identity, plan usage, profile, subscription and paired devices.",
        sessionTitle: "Session",
        sessionDescription: "Your current sign-in and how long it stays active.",
        fallbackPlan: "Free",
        notSignedIn: "Not signed in",
        connect: "Connect account",
        refresh: "Refresh now",
        signOut: "Deactivate",
        expiresLabel: "Token expires",
        usageFiveHour: "5-hour usage",
        usageSevenDay: "7-day usage",
        usageReset: "{remaining} left",
        localAccountsTitle: "Local accounts",
        localAccountsManage: "Manage",
        localAccountsSummary: "{name} · {count} local account{s}",
        lockNow: "Lock now",
        switchAccountAria: "Switch local account",
        manageTitle: "Manage account",
        manageDescription: "Change your plan, billing details, or sign out.",
        subscriptionTitle: "Subscription",
        subscriptionManage: "Manage",
        securityTitle: "Security & auto-lock",
        securityAutoLockOn: "Auto-locks after {minutes} min idle",
        securityAutoLockOff: "Auto-lock is off",
        securityManage: "Manage",
        devicesTitle: "Companion devices",
        devicePaired: "Paired · {id}",
        deviceUnpaired: "No device paired",
        devicesManage: "Manage",
        pair: "Pair a device",
        syncNotInBuild: "Account sync: not in this build",
      },
      // settings.profile
      sp: {
        title: "Profile",
        description:
          "Your local display name, avatar and bio. Stored on this device, synced to companion devices, and included in backups — no cloud account.",
        previewTitle: "How you appear",
        previewHint: "Add a status to show what you're up to.",
        fallbackName: "Signed-out",
        avatarUpload: "Upload avatar",
        avatarClear: "Remove",
        avatarHint: "PNG, JPEG, WebP, GIF or AVIF. Downscaled to 128 px and stored locally.",
        emailReadOnly: "Signed in as {email}",
        displayNameLabel: "Display name",
        displayNamePlaceholder: "How should we call you?",
        displayNameHint: "Leave empty to use the name derived from your subscription account.",
        pronounsLabel: "Pronouns",
        pronounsPlaceholder: "e.g. she/her, they/them",
        pronounsHint: "Shown next to your name on companion devices.",
        statusLabel: "Status",
        statusPlaceholder: "What you're up to (optional).",
        timezoneLabel: "Timezone",
        timezoneHint:
          "Used for notifications, greetings, and new goals & schedules. Defaults to this device's zone.",
        bioLabel: "Bio",
        bioPlaceholder: "A short line about you (optional).",
        reset: "Reset to default",
      },
      // account.manage
      am: {
        title: "Local accounts",
        description: "Create, rename, and remove local accounts on this device.",
        searchPlaceholder: "Search accounts",
        newAccount: "New account",
        createHeading: "New local account",
        newDisplayNameLabel: "New account name",
        newDisplayNamePlaceholder: "Local account",
        newPasswordLabel: "New account password",
        newPasswordPlaceholder: "Password",
        createAccount: "Create account",
        cancel: "Cancel",
        save: "Save",
        activeAccountLabel: "Current account",
        switchToAccount: "Switch to this account",
        switchPasswordLabel: "Password",
        switchPasswordPlaceholder: "Account password",
        confirmSwitch: "Switch",
        statusActive: "Active",
        statusUnlocked: "Unlocked",
        statusLocked: "Locked",
        createdAtShort: "Created {date}",
        createdAtLabel: "Created",
        updatedAtLabel: "Updated",
        tabProfile: "Profile",
        tabSecurity: "Security",
        tabIdentity: "Identity",
        tabDanger: "Danger zone",
        avatarHeading: "Avatar",
        editDisplayNameLabel: "Account name",
        changePasswordHeading: "Change password",
        setPasswordHeading: "Protect this workspace",
        deviceProtectionHelp:
          "This workspace opens automatically on this device. Set a password to enable locking and require it on future launches.",
        currentPasswordLabel: "Current password",
        changeNewPasswordLabel: "New password",
        confirmNewPasswordLabel: "Confirm new password",
        changePassword: "Change password",
        setPassword: "Set password",
        unlockProfileToManageSecurity:
          "Switch to and unlock this profile to change its password or quick-unlock methods on desktop.",
        replaceRecoveryKeyHeading: "Recovery key",
        replaceRecoveryKeyHelp:
          "Generate a new recovery key for this profile's local encrypted data. Any previous recovery key for this profile stops working immediately.",
        replaceRecoveryKeyPasswordLabel: "Confirm with current password",
        replaceRecoveryKeyAction: "Replace recovery key",
        rememberOnDeviceLabel: "Unlock automatically on this device",
        rememberOnDeviceOnHelp:
          "On. This profile opens without asking for its password on this device.",
        rememberOnDeviceOffHelp: "Off. The password is asked for at every launch.",
        rememberOnDevicePasswordLabel: "Confirm with this profile’s password",
        rememberOnDeviceConfirm: "Turn on",
        sessionSecurityHeading: "Session security",
        sessionSecurityRememberedHelp:
          "This profile opens without a prompt on this device, so it is never locked when idle and there is nothing to lock. Turn off automatic unlock to use these controls.",
        lockNowLabel: "Lock now",
        lockNowHelp: "Lock this session; a password is required to unlock it again.",
        lockNow: "Lock now",
        autoLockLabel: "Lock after inactivity",
        autoLockHelp: "After this idle time, the account locks and must be unlocked again.",
        autoLockInertHelp: "Not used while this profile unlocks automatically on this device.",
        autoLockOff: "Never",
        deleteHeading: "Delete account",
        deleteBlockedLast: "You can't delete the only local account.",
        deleteHelp:
          "Permanently delete this account and all of its local data. This can't be undone.",
        delete: "Delete",
        deleteConfirmPrompt: "Type “{name}” to confirm permanent deletion.",
        deleteConfirmPlaceholder: "Type the account name",
        confirmDelete: "Confirm delete",
        deleteScheduledInline: "Scheduled for deletion — undo to keep it.",
        undo: "Undo",
        quickUnlockTitle: "Quick unlock",
        quickUnlockDesc:
          "Add a faster way to unlock this account on this device. Your password still works, and is the only one that can recover the account.",
        quickUnlockNone: "No quick unlock is set up on this device.",
        quickUnlockActive: "Ready",
        quickUnlockLockedOut: "Disabled after too many attempts",
        quickUnlockPasswordLabel: "Account password",
        quickUnlockPasswordHint:
          "Required to add, replace or re-enable a method. Adding one creates a new way into this account.",
      },
      // account.identity
      ai: {
        title: "Cloud identity",
        description:
          "Who this profile is on the shared deployment, and which organization it works in.",
        officialTitle: "Cognia account",
        officialDescription:
          "The person this profile is signed in as, and the sign-ins linked to them.",
        layerLocal:
          "Local profile & Local Vault Recovery Key protect data stored on this device (managed under Security and Danger zone).",
        layerCloud:
          "If your provider becomes unavailable, sign in with an enrolled recovery passkey or another linked provider. Without either, contact the provider.",
        layerSync:
          "The Sync Recovery Key restores access to encrypted sync data after you sign in.",
        layerSession:
          "The profile sign-out button ends this login. You can manage other cloud logins below.",
        person: "Person",
        linked: "Signs in with",
        organization: "Organization",
        role: "Role",
        session: "Session",
        stateActive: "Active",
        stateReauth: "Needs sign-in",
        stateOffline: "Offline",
        stateError: "Error",
        signedOut: "This profile is not signed in to a cloud identity.",
        signIn: "Sign in",
        signOut: "Sign out",
        signInOtherProfile: "Switch to this profile to sign it in.",
        foreignSession:
          "This profile holds a session from another provider. Sign in to use the configured deployment, or sign out to clear it.",
        memberships: "Organizations",
        current: "Current",
        switchOrg: "Switch",
        selfHosted: "Use your organization’s deployment instead",
        deploymentSection: "Cloud deployment",
        accessTitle: "Cloud logins",
        accessRefresh: "Refresh",
        accessHint:
          "Signing out ends this browser login and its app renewals. Existing requests can continue for up to 15 minutes. Synced devices and paired hosts are managed separately.",
        accessCurrent: "Current login",
        accessEnd: "Sign out",
        accessOthers: "Sign out other logins",
        accessRecovery: "Recover your account with a passkey",
        accessExplain:
          "Confirm your identity in your browser. Save a passkey where you can still reach it after losing your social login. You can then use it on the sign-in screen and update your sign-in methods here.",
        accessEnroll: "Save a recovery passkey",
        accessHistory: "Recent account activity",
        accessUnsupported: "This identity service does not offer login management yet.",
        linkedTitle: "Sign-in methods & backup access",
        linkedDesc:
          "Link a second provider so you can still sign in if you lose access to one external account.",
        onlyMethod: "Only method",
        lastMethodHint:
          "Keep at least one sign-in method. Add a passkey or another provider before removing this one.",
        remove: "Remove",
        addProvider: "Add {provider}",
        delTitle: "Delete account",
        delDesc:
          "Deletes your Cognia account, linked sign-ins, and cloud sync space (synced items, sync keys, enrolled devices, and sync log) after {days} days. Data stored on this device stays.",
        delBtn: "Delete account",
        delConfirmBody:
          "Your account, linked sign-ins, and cloud sync space (including encrypted synced items, sync keys, enrolled devices, and sync log) will be permanently deleted in {days} days. Until then you can sign in and cancel.",
        delConfirmLocal:
          "Conversations and files stored locally on this device are not deleted, while everything in your cloud sync space is erased. Back up first if you also plan to remove this device.",
        delBackup: "Back up first",
        delConfirmBtn: "Sign in again to confirm",
        delPending: "Your account will be deleted after {date}.",
        delCancel: "Cancel deletion",
        delPurging:
          "Your account and cloud sync space are now being permanently deleted and can no longer be cancelled.",
        delPeriodChanged:
          "The deletion waiting period changed. Review the new period before confirming again.",
        depDesc:
          "The Cognia Cloud this profile signs in to. Enter the gateway address, check what it offers, then use it: the sign-in screen takes over from there.",
        depOfficialTitle: "Official Cognia account",
        depDefault: "Default",
        depOfficialDesc:
          "This profile signs in to the official Cognia account ({issuer}). Choose a gateway below only if your organization runs its own deployment.",
        depSelfHostedHeading: "Your organization’s deployment",
        depUrl: "Gateway address",
        depFp: "Certificate fingerprint (optional)",
        depFpHint: "Only for a self-signed host. Copy it from the host's Connectivity settings.",
        depCheck: "Check",
        depUse: "Use this deployment",
        depChange: "Change",
        depUseOfficial: "Use the official account",
      },
      // accountSync
      sync: {
        title: "Sync devices",
        preview: "Preview",
        previewHint:
          "Sync is in preview. Conversations, characters, skills, memories and shared settings sync between your devices, end-to-end encrypted. API keys and device-specific settings stay on each device.",
        setupTitle: "Set up sync on this device",
        setupDesc:
          "This is the first device of your account. It creates your sync keys and a sync recovery key.",
        deviceName: "Device name",
        setupStart: "Set up sync",
        rkTitle: "Your sync recovery key",
        rkDesc:
          "It adds a device when no other device is at hand. Cognia cannot recover it for you. It is not your profile recovery key.",
        rkCopy: "Copy",
        rkDownload: "Download recovery kit",
        rkConfirmTitle: "Confirm you kept it",
        rkConfirmPos: "Type characters {positions} of the key.",
        rkOrDownloaded: "I downloaded the recovery kit and stored it safely",
        rkDownloadFirst: "Download the kit to use this option.",
        continue: "Continue",
        joinTitle: "Add this device",
        joinDesc:
          "Your account already has sync devices. Approve this one from another device, or use your sync recovery key.",
        askApproval: "Ask another device",
        useRecoveryKey: "Use the sync recovery key",
        joinWaiting: "Waiting for approval. Open Cognia on a device that already syncs.",
        joinCode: "Check that your other device shows this code",
        dataTitle: "Your data",
        syncNow: "Sync now",
        liveSocket: "Up to date. Changes arrive as they happen.",
        livePoll: "Up to date. Checking for changes every few seconds.",
        classesTitle: "What syncs",
        classContent:
          "Conversations, projects, folders, presets, templates, characters, skills and memories",
        classContentHint: "Built-in items and machine-specific folder paths stay on this device.",
        classSettings: "Shared settings",
        classSettingsHint:
          "Preferences meant for every device, such as your profile. Device-specific settings and API keys stay here.",
        devicesTitle: "Devices",
        thisDevice: "This device",
        fingerprint: "Device list fingerprint",
        fingerprintHint:
          "Compare it with another device. If they differ, the sync service is showing them different lists.",
        rotate: "Rotate keys",
        replaceRecovery: "Replace sync recovery key",
        removedTitle: "This device was removed from sync",
        removedBody:
          "Removed on {date} by another device. Its sync keys were deleted; your local data is untouched.",
        rejoin: "Add this device again",
        integrityTitle: "The device list could not be verified",
        integrityBody:
          "The sync service showed this device an older or different device list than the one it verified before. Nothing on this device was deleted.",
        waitingApproval: "{count} device is waiting for approval",
        review: "Review",
        approveTitle: "Approve a new device",
        approveDesc: "{name} ({platform}) wants to join your sync devices.",
        approveCodePrompt: "Does the new device show this code?",
        approveMatch: "The codes match — add it",
        approveMismatch: "They differ",
        approveDeny: "Turn down",
        joinChoiceTitle: "Combine this device's data with your account?",
        joinChoiceDesc:
          "Your account already holds data from your other devices, and this device has its own. Choose how to combine them. A backup of this device is saved first, so you can restore it if needed.",
        merge: "Merge",
        mergeHint:
          "Keep both. Where the same item was changed on both sides, the newer change wins.",
        replace: "Use the account's data",
        replaceHint:
          "Remove this device's conversations, projects, folders, presets, templates, characters, skills and memories, then download the account's. Built-ins stay.",
        backupContinue: "Back up and continue",
        later: "Later",
      },
      // cloud sign-in screen
      cloud: {
        officialTitle: "Sign in to your Cognia account",
        officialDesc:
          "One account for Cognia on all your devices. Signing in is optional: everything you do stays on this device either way.",
        continueWith: "Continue with {provider}",
        continueWithLogto: "Continue with Logto",
        recoverPasskey: "Recover with a passkey",
        continueOffline: "Continue offline",
        officialOfflineHint:
          "You can sign in later from Settings → Account. This screen will not appear again.",
        orgOfflineHint:
          "Your local data stays available. Shared workspaces and issues will not sync until you sign in.",
        officialPrivacy:
          "Cognia keeps only who you are (your name, email and linked sign-ins), never access to the account you sign in with.",
        legalPrefix: "By signing in, you agree to the",
        terms: "Terms of Service",
        and: "and",
        privacy: "Privacy Policy",
        orgTitle: "Sign in to {deployment}",
        orgDesc:
          "This deployment uses a shared identity provider. Sign in once and this profile is yours everywhere.",
        advancedToggle: "Advanced: configure Logto manually",
        chooseTitle: "Choose an organization",
        chooseDesc: "You belong to more than one. You can switch later from Account.",
        chooseSelect: "Use this organization",
        unaffiliatedTitle: "You are signed in, but not in an organization yet",
        unaffiliatedDesc:
          "Redeem the invitation you were given, or claim this deployment if you are setting it up.",
        invTitle: "I have an invitation",
        invToken: "Invitation token",
        invJoin: "Join",
        claimTitle: "Claim this deployment",
        claimDesc:
          "The operator hands the first owner a one-time credential. Everyone after joins by invitation.",
        claimCred: "Bootstrap credential",
        claimOrg: "Organization name",
        claimSubmit: "Create the organization and make me its owner",
        unavailableTitle: "Sign-in is not available right now",
        unavailableBody:
          "The host at {baseUrl} did not answer with a sign-in configuration: Network timeout.",
        awaitingCodeTitle: "Signing in",
        awaitingCodeDesc:
          "Finish signing in in the browser. This screen continues on its own once the browser hands you back. If it does not, paste the address it landed on.",
        g2Error: "This profile already belongs to Alice Chen. Sign out there first.",
      },
      // lock & gate
      gate: {
        welcomeBack: "Welcome back",
        unlockTitle: "Unlock {name}",
        passwordLabel: "Password",
        unlockAccount: "Unlock",
        unlocking: "Unlocking...",
        useRecoveryKey: "Forgot your password?",
        backToPassword: "Use my password instead",
        rememberLabel: "Remember password",
        rememberHelp:
          "Saved in this device’s secure storage, so it opens without asking next time. Your password keeps working.",
        recoveryDesc:
          "Enter the one-time recovery key you saved when this account was created, then choose a new password. The recovery key keeps working afterwards.",
        recoveryAction: "Unlock and set a new password",
        firstRunTitle: "Create local account",
        firstRunDesc:
          "Step 1 of 2 — create an encrypted profile on this device. Optional Cognia cloud sign-in comes next.",
        recoveryTitle: "Save your recovery key",
        recoverySaveDesc:
          "Save this recovery key before continuing. It can unlock this profile's encrypted local data on this device if you forget the password.",
        recoveryDistinction:
          "This is your Local Vault Recovery Key for this device only — it is separate from your optional Cognia cloud account and Cloud Sync Recovery Key.",
        recoverySavedCheck: "I saved this recovery key",
        badgeBrowser: "Browser Vault on this device",
        badgeDesktop: "Desktop keychain on this device",
        badgeMobile: "Secure storage on this device",
        hostPaused:
          "Always-on host mode is enabled, but background bots and scheduled tasks stay paused until you unlock this account.",
      },
      // mobile
      mob: {
        title: "Me",
        search: "Search settings",
        notSignedIn: "No Anthropic account active. Tap to sign in.",
        sectionAccount: "Account",
        sectionAppearance: "Appearance",
        sectionConnection: "Workspace & connectivity",
        sectionData: "Data",
        sectionAbout: "About",
        profileRow: "Profile",
        cloudAccountRow: "Cloud account",
        subscriptionRow: "Subscription",
        syncRow: "Sync status",
        devicesRow: "Paired devices",
        pairRow: "Pair now",
        signOutCta: "Sign out",
        signOutTitle: "Disconnect desktop pairing?",
        signOutDesc:
          "This disconnects the current desktop Host pairing on this device. Local data and Cognia Cloud sign-ins stay untouched, and you can pair again at any time.",
        signOutConfirm: "Sign out",
        fallbackTitle: "Choose a replacement Host",
        fallbackDesc:
          "This Host is the active one. Pick the saved Host this device should switch to after signing out.",
        syncAll: "Sync all",
        pairHost: "Pair a host",
      },
      providers: { feishu: "Feishu", github: "GitHub", google: "Google", apple: "Apple" },
    },
    "zh-CN": {
      settings: "设置",
      account: "账户",
      subscription: "订阅",
      security: "安全与隐私",
      data: "数据与凭据",
      connectivity: "连接与设备",
      externalServices: "外部服务",
      hostUnavailableTitle: "当前主机不可用",
      hostUnavailableBody:
        "该设置项管理的能力在你当前连接的主机上不可用——它需要桌面应用，或一台已配对且运行该能力的主机。请在那里打开 Cognia 使用。",
      sa: {
        title: "账户",
        description: "你的身份、用量、资料、订阅与已配对设备，集中于一处。",
        sessionTitle: "会话",
        sessionDescription: "当前登录状态及其保持活跃的时长。",
        fallbackPlan: "免费",
        notSignedIn: "未登录",
        connect: "连接账号",
        refresh: "立即刷新",
        signOut: "停用",
        expiresLabel: "Token 过期",
        usageFiveHour: "5 小时用量",
        usageSevenDay: "7 天用量",
        usageReset: "剩余 {remaining}",
        localAccountsTitle: "本地账户",
        localAccountsManage: "管理",
        localAccountsSummary: "{name} · {count} 个本地账户",
        lockNow: "立即锁定",
        switchAccountAria: "切换本地账号",
        manageTitle: "管理账户",
        manageDescription: "更改套餐、账单信息，或退出登录。",
        subscriptionTitle: "订阅",
        subscriptionManage: "管理",
        securityTitle: "安全与自动锁定",
        securityAutoLockOn: "闲置 {minutes} 分钟后自动锁定",
        securityAutoLockOff: "未开启自动锁定",
        securityManage: "管理",
        devicesTitle: "协同设备",
        devicePaired: "已配对 · {id}",
        deviceUnpaired: "尚未配对设备",
        devicesManage: "管理",
        pair: "配对设备",
        syncNotInBuild: "账号同步：此版本未提供",
      },
      sp: {
        title: "个人资料",
        description:
          "本地显示名称、头像与简介。仅存储在本设备，同步到伴侣设备并包含在备份中 — 无需云端账户。",
        previewTitle: "展示效果",
        previewHint: "添加一句状态，让别人知道你在忙什么。",
        fallbackName: "未登录",
        avatarUpload: "上传头像",
        avatarClear: "移除",
        avatarHint: "支持 PNG、JPEG、WebP、GIF 或 AVIF。将缩放至 128 px 并保存在本地。",
        emailReadOnly: "已登录：{email}",
        displayNameLabel: "显示名称",
        displayNamePlaceholder: "希望我们怎么称呼你？",
        displayNameHint: "留空则使用订阅账号派生的名称。",
        pronounsLabel: "称谓",
        pronounsPlaceholder: "例如 she/her、they/them",
        pronounsHint: "在协同设备上显示在你的名字旁。",
        statusLabel: "状态",
        statusPlaceholder: "你正在做什么（可选）。",
        timezoneLabel: "时区",
        timezoneHint: "用于通知、问候以及新的目标与计划任务。默认使用本设备的时区。",
        bioLabel: "简介",
        bioPlaceholder: "一句话介绍自己（可选）。",
        reset: "恢复默认",
      },
      am: {
        title: "本地账户",
        description: "创建、重命名和移除此设备上的本地账户。",
        searchPlaceholder: "搜索账户",
        newAccount: "新建账户",
        createHeading: "新建本地账户",
        newDisplayNameLabel: "新账户名称",
        newDisplayNamePlaceholder: "本地账户",
        newPasswordLabel: "新账户密码",
        newPasswordPlaceholder: "密码",
        createAccount: "创建账户",
        cancel: "取消",
        save: "保存",
        activeAccountLabel: "当前账户",
        switchToAccount: "切换到此账户",
        switchPasswordLabel: "密码",
        switchPasswordPlaceholder: "账户密码",
        confirmSwitch: "切换",
        statusActive: "当前",
        statusUnlocked: "已解锁",
        statusLocked: "已锁定",
        createdAtShort: "创建于 {date}",
        createdAtLabel: "创建于",
        updatedAtLabel: "更新于",
        tabProfile: "资料",
        tabSecurity: "安全",
        tabIdentity: "身份",
        tabDanger: "危险区",
        avatarHeading: "头像",
        editDisplayNameLabel: "账户名称",
        changePasswordHeading: "修改密码",
        setPasswordHeading: "保护此工作空间",
        deviceProtectionHelp:
          "此工作空间会在本设备上自动打开。设置密码后即可启用锁屏，后续启动时需要输入密码。",
        currentPasswordLabel: "当前密码",
        changeNewPasswordLabel: "新密码",
        confirmNewPasswordLabel: "确认新密码",
        changePassword: "修改密码",
        setPassword: "设置密码",
        unlockProfileToManageSecurity: "桌面端需先切换并解锁此档案，才能修改其密码或快速解锁方式。",
        replaceRecoveryKeyHeading: "恢复密钥",
        replaceRecoveryKeyHelp:
          "为此档案的本地加密数据重新生成恢复密钥。生成后，此前的旧恢复密钥会立即失效。",
        replaceRecoveryKeyPasswordLabel: "输入当前密码以确认",
        replaceRecoveryKeyAction: "更换恢复密钥",
        rememberOnDeviceLabel: "在这台设备上自动解锁",
        rememberOnDeviceOnHelp: "已开启。在这台设备上打开此档案时无需输入密码。",
        rememberOnDeviceOffHelp: "已关闭。每次启动都需要输入密码。",
        rememberOnDevicePasswordLabel: "输入此档案的密码以确认",
        rememberOnDeviceConfirm: "开启",
        sessionSecurityHeading: "会话安全",
        sessionSecurityRememberedHelp:
          "此档案在这台设备上无需密码即可打开，因此不会因空闲而锁定，也无需手动锁定。关闭自动解锁后可使用这些控制项。",
        lockNowLabel: "立即锁定",
        lockNowHelp: "锁定当前会话；再次解锁需要输入密码。",
        lockNow: "立即锁定",
        autoLockLabel: "无操作自动锁定",
        autoLockHelp: "超过该闲置时间后，账户将自动锁定并需要重新解锁。",
        autoLockInertHelp: "此档案在当前设备自动解锁时不会启用空闲锁定。",
        autoLockOff: "从不",
        deleteHeading: "删除账户",
        deleteBlockedLast: "无法删除唯一的本地账户。",
        deleteHelp: "永久删除此账户及其所有本地数据，此操作无法撤销。",
        delete: "删除",
        deleteConfirmPrompt: "输入「{name}」以确认永久删除。",
        deleteConfirmPlaceholder: "输入账户名",
        confirmDelete: "确认删除",
        deleteScheduledInline: "已排定删除——点撤销可保留。",
        undo: "撤销",
        quickUnlockTitle: "快速解锁",
        quickUnlockDesc: "在本设备上添加更快的解锁方式。密码依然可用，并且只有密码能找回账户。",
        quickUnlockNone: "本设备尚未设置快速解锁。",
        quickUnlockActive: "可用",
        quickUnlockLockedOut: "尝试次数过多，已停用",
        quickUnlockPasswordLabel: "账户密码",
        quickUnlockPasswordHint:
          "添加、更换或重新启用时需要验证。添加一种方式等于为本账户新增一个入口。",
      },
      ai: {
        title: "云端身份",
        description: "此配置文件在共享部署上是谁，以及它在哪个组织中工作。",
        officialTitle: "Cognia 账号",
        officialDescription: "此配置文件登录的身份，以及与之关联的登录方式。",
        layerLocal:
          "本地档案与「本地保险库恢复密钥」仅保护当前设备上的本地数据（在「安全」与「危险区」标签页管理）。",
        layerCloud:
          "登录平台失效后，可使用提前保存的通行密钥或其他已绑定平台登录。如果没有备用方式，请联系原登录平台。",
        layerSync: "登录后可用「同步恢复密钥」恢复对加密同步数据的访问。",
        layerSession: "档案退出按钮会结束当前登录。可在下方管理其他云端登录。",
        person: "人",
        linked: "登录方式",
        organization: "组织",
        role: "角色",
        session: "会话",
        stateActive: "有效",
        stateReauth: "需要登录",
        stateOffline: "离线",
        stateError: "错误",
        signedOut: "此配置文件尚未登录云端身份。",
        signIn: "登录",
        signOut: "退出登录",
        signInOtherProfile: "请先切换到此配置文件再登录。",
        foreignSession:
          "此配置文件持有来自另一处身份服务的会话。请登录以使用当前配置的部署，或退出登录以清除旧会话。",
        memberships: "组织",
        current: "当前",
        switchOrg: "切换",
        selfHosted: "改用你所在组织的部署",
        deploymentSection: "云端部署",
        accessTitle: "云端登录记录",
        accessRefresh: "刷新",
        accessHint:
          "退出将结束该浏览器登录，关联应用无法继续续期。已有请求最多还可持续 15 分钟。同步设备和配对主机需单独管理。",
        accessCurrent: "当前登录",
        accessEnd: "退出登录",
        accessOthers: "退出其他登录",
        accessRecovery: "使用通行密钥找回云账号",
        accessExplain:
          "请在浏览器中重新验证身份，将通行密钥保存在社交账号失效后仍能使用的位置。之后可在登录页用它找回账号，再来这里更新登录方式。",
        accessEnroll: "保存账号恢复通行密钥",
        accessHistory: "最近账号活动",
        accessUnsupported: "当前身份服务尚未提供登录管理功能。（锁定版 8dccf4d 返回 404）",
        linkedTitle: "登录方式与备用入口",
        linkedDesc: "绑定第二种登录方式作为备用入口，避免单一外部账号停用后失去云账号访问权。",
        onlyMethod: "唯一方式",
        lastMethodHint: "请至少保留一种登录方式。移除前请先绑定其他平台或保存通行密钥。",
        remove: "移除",
        addProvider: "添加 {provider}",
        delTitle: "注销账号",
        delDesc:
          "{days} 天后永久删除你的 Cognia 账号、已关联的登录方式以及云端同步空间（同步数据、同步密钥、已登记设备及操作日志）。本设备上的本地内容保留。",
        delBtn: "注销账号",
        delConfirmBody:
          "你的账号、已关联的登录方式以及云端同步空间（含加密同步数据、同步密钥、已登记设备及操作日志）将在 {days} 天后永久删除。在此之前，你可以登录并撤销。",
        delConfirmLocal:
          "本设备本地保存的对话和文件不会被删除，但云端同步空间中的全部内容会被清除。如果你也打算移除这台设备，请先备份。",
        delBackup: "先备份",
        delConfirmBtn: "重新登录以确认",
        delPending: "你的账号将在 {date} 之后删除。",
        delCancel: "撤销注销",
        delPurging: "冷静期已结束，正在永久清除你的账号与云端同步空间，已无法撤销。",
        delPeriodChanged:
          "注销冷静期已变更（服务端已改为 7 天，而非确认时的 30 天），请核对新期限后重新确认。",
        depDesc:
          "此账户登录的 Cognia Cloud。填写网关地址，先检查它提供什么，再使用它：之后由登录页面接管。",
        depOfficialTitle: "Cognia 官方账号",
        depDefault: "默认",
        depOfficialDesc:
          "此配置文件登录 Cognia 官方账号（{issuer}）。只有当你的组织自行部署时，才需要在下方填写网关。",
        depSelfHostedHeading: "你所在组织的部署",
        depUrl: "网关地址",
        depFp: "证书指纹（可选）",
        depFpHint: "仅自签名主机需要。从主机的“连接”设置中复制。",
        depCheck: "检查",
        depUse: "使用此部署",
        depChange: "更换",
        depUseOfficial: "改用官方账号",
      },
      sync: {
        title: "同步设备",
        preview: "预览",
        previewHint:
          "同步处于预览阶段。对话、角色、技能、记忆和共享设置会在你的设备之间端到端加密同步。API 密钥和设备专属设置会留在各自的设备上。",
        setupTitle: "在此设备上设置同步",
        setupDesc: "这是你账号的第一台设备。它会创建你的同步密钥和同步恢复密钥。",
        deviceName: "设备名称",
        setupStart: "设置同步",
        rkTitle: "你的同步恢复密钥",
        rkDesc:
          "在手边没有其他设备时，它可以添加设备。Cognia 无法为你找回它。它不是你的配置文件恢复密钥。",
        rkCopy: "复制",
        rkDownload: "下载恢复套件",
        rkConfirmTitle: "确认你已保存",
        rkConfirmPos: "请输入密钥的第 {positions} 个字符。",
        rkOrDownloaded: "我已下载恢复套件并妥善保存",
        rkDownloadFirst: "下载套件后才能使用此选项。",
        continue: "继续",
        joinTitle: "添加此设备",
        joinDesc: "你的账号已有同步设备。请在另一台设备上批准这台设备，或使用你的同步恢复密钥。",
        askApproval: "请求另一台设备批准",
        useRecoveryKey: "使用同步恢复密钥",
        joinWaiting: "等待批准中。请在已同步的设备上打开 Cognia。",
        joinCode: "请确认另一台设备显示的是这个代码",
        dataTitle: "你的数据",
        syncNow: "立即同步",
        liveSocket: "已是最新。变更会实时到达。",
        livePoll: "已是最新。每隔几秒检查一次变更。",
        classesTitle: "同步内容",
        classContent: "对话、项目、文件夹、预设、模板、角色、技能和记忆",
        classContentHint: "内置项目与本机目录路径等设备专属字段会留在此设备上。",
        classSettings: "共享设置",
        classSettingsHint:
          "适用于所有设备的偏好，例如你的个人资料。设备专属设置和 API 密钥会留在这里。",
        devicesTitle: "设备",
        thisDevice: "此设备",
        fingerprint: "设备列表指纹",
        fingerprintHint: "与另一台设备比较。如果不同，说明同步服务向它们展示了不同的列表。",
        rotate: "轮换密钥",
        replaceRecovery: "更换同步恢复密钥",
        removedTitle: "此设备已从同步中移除",
        removedBody: "于 {date} 被另一台设备移除。它的同步密钥已删除，本地数据不受影响。",
        rejoin: "重新添加此设备",
        integrityTitle: "无法验证设备列表",
        integrityBody:
          "同步服务向此设备展示的设备列表比它之前验证过的更旧或不同。本设备上的本地数据未被删除。",
        waitingApproval: "{count} 台设备正在等待批准",
        review: "查看",
        approveTitle: "批准新设备",
        approveDesc: "{name}（{platform}）想要加入你的同步设备。",
        approveCodePrompt: "新设备显示的是这个代码吗？",
        approveMatch: "代码一致，添加它",
        approveMismatch: "不一致",
        approveDeny: "拒绝",
        joinChoiceTitle: "要将此设备的数据与你的账号合并吗？",
        joinChoiceDesc:
          "你的账号已经保存了来自其他设备的数据，而此设备也有自己的数据。请选择合并方式。系统会先保存此设备的备份，必要时可以恢复。",
        merge: "合并",
        mergeHint: "两边都保留。同一项目在两边都被修改时，以较新的修改为准。",
        replace: "使用账号中的数据",
        replaceHint:
          "删除此设备上的对话、项目、文件夹、预设、模板、角色、技能和记忆，然后下载账号中的数据。内置项目会保留。",
        backupContinue: "备份并继续",
        later: "稍后",
      },
      cloud: {
        officialTitle: "登录你的 Cognia 账号",
        officialDesc:
          "一个账号，在你所有设备上使用 Cognia。登录是可选的：无论是否登录，你的数据都保存在本设备上。",
        continueWith: "使用 {provider} 继续",
        continueWithLogto: "使用 Logto 继续",
        recoverPasskey: "使用通行密钥找回账号",
        continueOffline: "离线继续",
        officialOfflineHint: "之后可以在“设置 → 账号”中登录。此页面不会再次出现。",
        orgOfflineHint: "本地数据仍然可用。共享工作区和事项在登录前不会同步。",
        officialPrivacy:
          "Cognia 只保存你是谁（姓名、邮箱和已关联的登录方式），不会获得你所用登录账号的访问权限。",
        legalPrefix: "登录即表示你已阅读并同意",
        terms: "服务条款",
        and: "与",
        privacy: "隐私政策",
        orgTitle: "登录 {deployment}",
        orgDesc: "此部署使用共享的身份提供方。登录一次，这个配置文件在任何地方都是你的。",
        advancedToggle: "高级：手动配置 Logto",
        chooseTitle: "选择组织",
        chooseDesc: "你属于不止一个组织。之后可以在「账户」里切换。",
        chooseSelect: "使用这个组织",
        unaffiliatedTitle: "已登录，但还不属于任何组织",
        unaffiliatedDesc: "兑换你收到的邀请；如果你正在搭建这套部署，则认领它。",
        invTitle: "我有邀请",
        invToken: "邀请令牌",
        invJoin: "加入",
        claimTitle: "认领此部署",
        claimDesc: "运维人员会把一次性凭据交给第一位所有者。之后的每个人都通过邀请加入。",
        claimCred: "引导凭据",
        claimOrg: "组织名称",
        claimSubmit: "创建组织并让我成为所有者",
        unavailableTitle: "现在无法登录",
        unavailableBody: "{baseUrl} 上的宿主没有返回登录配置：连接超时。",
        awaitingCodeTitle: "正在登录",
        awaitingCodeDesc:
          "在浏览器中完成登录。浏览器跳回后这里会自动继续。如果没有，把它跳转到的地址粘贴到这里。",
        g2Error: "此配置文件已属于 Alice Chen。请先在那里退出。",
      },
      gate: {
        welcomeBack: "欢迎回来",
        unlockTitle: "解锁 {name}",
        passwordLabel: "密码",
        unlockAccount: "解锁",
        unlocking: "正在解锁…",
        useRecoveryKey: "忘记密码？",
        backToPassword: "改用密码解锁",
        rememberLabel: "记住密码",
        rememberHelp: "保存在本设备的安全存储中，下次打开时自动解锁。原密码仍然有效。",
        recoveryDesc:
          "输入创建账户时保存的一次性恢复密钥，然后设置新密码。恢复密钥在此之后依然有效。",
        recoveryAction: "解锁并设置新密码",
        firstRunTitle: "创建本地账户",
        firstRunDesc:
          "第 1 / 2 步 —— 先在本设备创建加密本地档案；可选的 Cognia 云端账号将在下一步决定。",
        recoveryTitle: "保存恢复密钥",
        recoverySaveDesc:
          "继续前请保存这枚恢复密钥。忘记账户密码时，可用它在本设备上恢复并解锁此档案的本地加密数据。",
        recoveryDistinction:
          "这是仅作用于本设备的「本地保险库恢复密钥」，与可选的 Cognia 云端账号及「云同步恢复密钥」彼此独立。",
        recoverySavedCheck: "我已保存此恢复密钥",
        badgeBrowser: "本设备的浏览器保险库",
        badgeDesktop: "本设备的桌面密钥链",
        badgeMobile: "本设备的安全存储",
        hostPaused: "常驻 host 模式已开启，但在解锁此本地账户之前，后台 bot 和定时任务会保持暂停。",
      },
      mob: {
        title: "我的",
        search: "搜索设置",
        notSignedIn: "未登录 Anthropic 账户。点击此处登录。",
        sectionAccount: "账户",
        sectionAppearance: "外观",
        sectionConnection: "工作区与连接",
        sectionData: "数据",
        sectionAbout: "关于",
        profileRow: "个人资料",
        cloudAccountRow: "云账号",
        subscriptionRow: "模型订阅",
        syncRow: "同步状态",
        devicesRow: "已配对设备",
        pairRow: "去配对",
        signOutCta: "退出登录",
        signOutTitle: "断开桌面配对？",
        signOutDesc:
          "将断开并清除本设备与当前桌面宿主的配对凭据。本机数据与 Cognia 云账号登录状态会保留，可随时重新配对。",
        signOutConfirm: "退出",
        fallbackTitle: "选择接替的 Host",
        fallbackDesc: "当前 Host 正在使用中。请选择退出后此设备要切换到的已保存 Host。",
        syncAll: "全部同步",
        pairHost: "配对主机",
      },
      providers: { feishu: "飞书", github: "GitHub", google: "Google", apple: "Apple" },
    },
  }

  // Complete G1–G17 Gap Knowledge Base from Lark Doc DEJFd7fpaoXfX0xto8uc7qzhnZd
  const GAPS = {
    G1: {
      id: "G1",
      severity: "P0 · 最先处理",
      title: "账户入口借用模型订阅，未配对 Web 点「连接账号」进死胡同",
      evidence:
        "components/settings/account/account-overview-section.tsx#L126 & lib/subscription/anthropic/hooks.ts#L72",
      whatHappens:
        "账户首屏「会话」区块读取的是桌面 Anthropic 订阅凭据而非 Cognia 云账号。在未配对的 Web 上点击「连接账号」，跳转到 /settings?section=subscription&subTab=accounts，直接撞上「Not available on this host（当前主机不可用）」。真正的 Cognia 云登录藏在「本地账户 → 管理 → 身份」三层深处。",
      fix: "首屏直接读 readCloudSessionState 显示 Cognia 真实云身份状态（官方/组织/仅本地），登录直达身份流程；模型订阅单独拆块并按主机能力展示。",
    },
    G2: {
      id: "G2",
      severity: "P0 · 最先处理",
      title: "A 退出后换 B 登录被拒，却报错“请先在那里退出”死循环",
      evidence: "components/account/cloud-sign-in-gate.tsx#L252 & lib/identity/user-binding.ts#L69",
      whatHappens:
        "本地档案保留原主人 A 的数据归属，A 退出后只标记已退出而不清除归属。B 尝试登录时被拒，但界面报错「此配置文件已属于 A。请先在那里退出。」——A 已经退出了，重复退出也解决不了问题。",
      fix: "遇到 already-bound-to-another-user 时给出明确三选一：用原账号 A 登录 / 切换到已有档案 / 新建一份本地档案。禁止 B 接管 A 的数据。",
    },
    G3: {
      id: "G3",
      severity: "P0 · 最先处理",
      title: "手机底部「退出登录」实际是断开桌面配对，无配对时也提示成功",
      evidence:
        "components/mobile/me/sign-out-button.tsx#L79 & hooks/companion/use-companion-sign-out.ts#L96",
      whatHappens:
        "手机「我的」页底部红色大按钮叫「退出登录」，点开确认框才解释只断开桌面主机配对（云账号和本地数据都保留）。更糟的是未配对任何主机时点确认依然调用 0 次移除却提示「桌面配对已清除」并跳转 /pair。",
      fix: "无主机时隐藏按钮（仅显示配对入口）；有主机时按钮明确写「断开 <主机名>」。云账号退出统一留在「云账号」页。",
    },
    G4: {
      id: "G4",
      severity: "P0 · 服务契约",
      title: "锁定服务 8dccf4d 下 GET /api/account/access 返回 404",
      evidence:
        "components/account/manage/official-account-access.tsx & services/identity-server/src/index.ts#L98",
      whatHappens:
        "客户端在「身份」页直接渲染「云端登录记录 / 退出其他登录 / 最近账号活动」，但当前仓库锁定的服务版本 8dccf4d 未部署该接口，始终返回 404。",
      fix: "先核对服务能力再展示控件，老服务明确降级提示「暂不支持」，避免把未上线接口当作已交付。",
    },
    G5: {
      id: "G5",
      severity: "P0 · 服务契约",
      title: "云端恢复通行密钥（passkeyRecovery）在锁定服务缺失",
      evidence:
        "components/account/cloud-sign-in-screen.tsx & components/account/manage/account-identity-tab.tsx",
      whatHappens:
        "锁定服务 /api/account/config 不返回 passkeyRecovery，登录页无恢复按钮，但「身份」页的 4 层说明文案仍默认提及「使用提前保存的通行密钥登录」，易与「安全」页的本地通行密钥混淆。",
      fix: "由服务端配置动态驱动说明文案、登记入口和登录页找回按钮，明确区分「本地解锁通行密钥」与「云端恢复通行密钥」。",
    },
    G6: {
      id: "G6",
      severity: "P0 · 服务契约",
      title: "注销冷静期天数前后端失配（确认 30 天，服务端按 7 天受理）",
      evidence:
        "components/account/manage/official-account-deletion.tsx#L205 & deletion/routes.ts#L98",
      whatHappens:
        "客户端传 expectedCoolingOffDays=30，但锁定版服务忽略该校验字段直接返回 200 并建立 7 天后清除的注销任务！候选版服务才返回 409 period_changed。",
      fix: "先在服务端落地 409 期限校验，客户端在无法确认服务端支持校验前暂缓新注销申请。",
    },
    G7: {
      id: "G7",
      severity: "P1 · 同步安全",
      title: "同步设备列表不能移除本机，且被远端撤销后未锁定本地档案",
      evidence:
        "components/account/sync/sync-device-list.tsx#L138 & lib/account-sync/enrollment/revoked.ts#L38",
      whatHappens:
        "SyncDeviceList 对 thisDevice 隐藏了「移除」按钮，无法自退同步空间。另一台设备撤销本机时，本机清除同步密钥但本地档案 locked 仍为 false（未满足 ADR-0215 §10），也不提供远程擦除说明。",
      fix: "补齐本机退出同步流程，把「停止同步」「锁定本地档案」「清除本地数据」拆开承诺并对齐 ADR-0215 §10。",
    },
    G8: {
      id: "G8",
      severity: "P1 · 跨服务关联",
      title: "登录成功后主机身份写入 / 飞书机器人匹配失败或冲突不可见",
      evidence:
        "lib/identity/link-signed-in-identities.ts#L32 & lib/connectors/adapters/lark/principal/login-link.ts#L85",
      whatHappens:
        "官方服务返回 4 种社交身份，本地映射仅认飞书/GitHub 跳过 Google/Apple；主机写入失败或外部身份归属冲突只记日志，界面看不到状态也无手动处理/重试入口。",
      fix: "在身份/外部服务总览展示关联状态（已连接/待批准/冲突/未支持），提供重试与冲突解决入口，禁止静默合并。",
    },
    G9: {
      id: "G9",
      severity: "P1 · 信息混乱",
      title: "姓名、头像与状态来源四处分裂（侧栏 / 个人资料 / 本地账户 / 订阅）",
      evidence: "hooks/shell/use-sidebar-identity.ts#L73 & lib/profile/use-user-profile.ts#L59",
      whatHappens:
        "本地档案名、应用个人资料显示名（未填时居然从 Anthropic 订阅邮箱推导，甚至显示“Signed-out”）、云端显示名、侧栏名字分别读取。改一处不一定影响另一处。",
      fix: "明确标注每处名称来源和生效范围，解耦个人资料与模型订阅邮箱。",
    },
    G10: {
      id: "G10",
      severity: "P1 · 文案矛盾",
      title: "恢复密钥文案自相矛盾，自动解锁时总览仍显示空闲锁定分钟数",
      evidence:
        "i18n/messages/*/account.json & components/settings/account/account-overview-section.tsx#L298",
      whatHappens:
        "锁屏恢复文案同时写「一次性恢复密钥」和「恢复密钥在此之后依然有效」；开启自动解锁后空闲锁定实际不生效，但账户总览的「安全与自动锁定」行仍显示「闲置 15 分钟后自动锁定」。",
      fix: "按实际策略统一恢复密钥文案；开启自动解锁时总览直接标明「自动解锁已开启，空闲锁定未生效」。",
    },
    G11: {
      id: "G11",
      severity: "P2 · 持续治理",
      title: "账号同步范围与构建开关说明过时",
      evidence: "lib/account-sync/feature-flag.ts#L21 & lib/account-sync/data/tables.ts#L516",
      whatHappens:
        "开关注释写仅登记设备，实际上已有 11 类表的数据同步引擎。生产默认关闭，开发默认开启，总览只用一行小字提示。",
      fix: "由 TABLE_POLICIES 单源生成同步范围清单，清晰展示同步项、本机保留项与构建开关状态。",
    },
    G13: {
      id: "G13",
      severity: "P0 · 状态机反例",
      title: "登录报错却已生效（写身份缓存失败，凭据和绑定已写入）",
      evidence: "lib/identity/sign-in.ts#L241 & lib/identity/identity-projection.ts#L62",
      whatHappens:
        "A 重新登录：存凭据成功 → 绑定成功 → 写身份投影缓存失败并抛错。界面报错「登录未完成」，但重读会话已经是 active，甚至能启动同步。",
      fix: "区分「登录有效但资料待补写」与「登录失败」，界面与存储状态严格一致，提供资料补写。",
    },
    G14: {
      id: "G14",
      severity: "P0 · 状态机反例",
      title: "退出失败却已清凭据（清凭据成功但停用绑定失败，界面仍显示原用户）",
      evidence:
        "lib/logto/app-session.ts#L599 & components/account/manage/account-identity-tab.tsx#L176",
      whatHappens:
        "点击退出 → 清除本机凭据成功 → 写入绑定停用时间失败抛错 → 远端撤销调用 0 次，身份页 catch 分支未重读，屏幕上仍显示旧用户已登录！",
      fix: "退出无论成功/部分失败都立刻重读本地状态，逐项报告本机退出、绑定清理与远端撤销状态并允许安全重试。",
    },
    G15: {
      id: "G15",
      severity: "P1 · 状态机反例",
      title: "同标签打开邀请遇离线，联网恢复后邀请挂起不自动续接",
      evidence:
        "components/account/cloud-sign-in-gate.tsx#L592 & lib/identity/pending-invitation.ts",
      whatHappens:
        "离线状态打开组织邀请，网络恢复后门禁没有监听联网事件重新检查身份，邀请静默滞留直到重新挂载页面。",
      fix: "联网/回前台时重检身份，明确展示待处理邀请条，允许一键继续或放弃。",
    },
    G16: {
      id: "G16",
      severity: "P1 · 状态机反例",
      title: "自托管网页登录主动取消弹窗，页面却显示「登录失败」",
      evidence: "components/account/cloud-sign-in-gate.tsx#L678 & lib/logto/web-popup.ts#L166",
      whatHappens:
        "官方登录取消弹窗能安静返回，但自托管部署登录主动取消后异步回调拒绝把页面打成红框报错。",
      fix: "每次登录捕获独立驱动实例，主动取消静默复位，旧回调绝不污染下一次尝试。",
    },
    G17: {
      id: "G17",
      severity: "P1 · 状态机反例",
      title: "手机断开主机提交后点击取消，弹窗关闭但后台依然完成并强行跳转",
      evidence:
        "components/mobile/me/sign-out-button.tsx & hooks/companion/use-companion-sign-out.ts",
      whatHappens:
        "生物识别通过进入移除请求后，「取消」按钮依然可点。点取消只是关掉弹窗，移除完成后仍弹成功 toast 并强制跳 /pair。",
      fix: "提交不可中断阶段禁用取消按钮（或明确标注「后台继续，仅关闭进度框」）。",
    },
  }

  function createInitialState() {
    return {
      // Prototype dock controls
      locale: "zh-CN", // "zh-CN" | "en"
      theme: "light", // "light" | "dark"
      dockCollapsed: false,
      showGaps: false,
      activeGapId: null,
      platform: "web-unpaired", // "web-unpaired" | "web-paired" | "desktop" | "mobile"
      activeRoute: "settings-account",
      // Routes:
      //   "settings-account" | "settings-subscription" | "settings-security" |
      //   "settings-data" | "settings-connectivity" | "settings-external" |
      //   "cloud-signin" | "lock-screen" | "mobile-me"
      mobileSubRoute: "hub", // "hub" | "cloud-account" | "profile" | "sync"
      railMenuOpen: false,
      barMenuOpen: false,
      headerSwitcherOpen: false,

      // Local Accounts (AccountStore)
      accounts: [
        {
          id: "acc-dev",
          displayName: "Developer",
          avatarDataUrl: null,
          color: "#7c8cf8",
          createdAt: "2026-12-17",
          updatedAt: "2026-12-17",
          deviceManaged: false,
          rememberOnDevice: false,
          quickUnlock: [], // [{ method: "pin"|"pattern"|"passkey"|"biometric", lockedOut: false }]
        },
      ],
      activeAccountId: "acc-dev",
      unlockedAccountId: "acc-dev",
      autoLockMinutes: 0,

      // AccountManageDialog state
      manageDialogOpen: false,
      manageSelectedId: "acc-dev",
      manageTab: "identity", // "profile" | "security" | "identity" | "danger"
      manageSearch: "",
      manageCreateOpen: false,
      manageSwitchPromptId: null,
      dangerPhase: "idle", // "idle" | "confirming" | "scheduled"
      dangerTyped: "",
      rememberConfirmOpen: false,
      quickUnlockDraft: null, // null | { kind: "pin"|"pattern"|"passkey"|"biometric", step: 1|2, first: null }
      quickUnlockPassword: "",

      // ProfileSection (AppSettings.profile — separate from local account name!)
      profile: {
        displayName: "",
        pronouns: "",
        statusMessage: "",
        timezone: "Asia/Shanghai",
        bio: "",
        avatarDataUrl: null,
      },
      avatarCropOpen: false,

      // Anthropic Model Subscription (used wrongly by AccountOverviewSection & Mobile AccountCard — G1!)
      anthropic: {
        signedIn: false,
        email: "alice@cognia.dev",
        plan: "max",
        expiresAt: "2026-12-24 18:30:00",
        fiveHourPct: 38,
        fiveHourLeft: "2h 14m",
        sevenDayPct: 62,
        sevenDayLeft: "4d",
      },
      subscriptionPanel: "accounts", // "overview"|"usage"|"probes"|"accounts"|"claude"|"codex"|"backup"|"sync"
      subscriptionFilter: "all",
      subscriptionSelectedId: "sub-claude-1",
      subscriptionModal: null, // null | { kind: "rename"|"remove"|"add", accountId }
      subscriptionAccounts: [
        {
          id: "sub-claude-1",
          provider: "anthropic",
          label: "Claude Max (Work)",
          email: "alice@cognia.dev",
          plan: "MAX",
          authMode: "anthropic-oauth",
          credentialSource: "os-keychain",
          health: "ready",
          active: true,
          isDefault: true,
          expiresAt: "2026-12-24 18:30:00",
          lastRotation: "2026-12-10 09:12:00",
          reauthReason: null,
          usage5h: 38,
          usage7d: 62,
        },
        {
          id: "sub-codex-1",
          provider: "codex",
          label: "Codex Personal",
          email: "alice.personal@gmail.com",
          plan: "PLUS",
          authMode: "chatgpt-oauth",
          credentialSource: "os-keychain",
          health: "reauth_required",
          active: false,
          isDefault: true,
          expiresAt: "2026-12-15 11:00:00",
          lastRotation: "2026-11-28 14:20:00",
          reauthReason: "refresh_token_revoked",
          usage5h: 12,
          usage7d: 29,
        },
        {
          id: "sub-opencode-1",
          provider: "opencode",
          label: "OpenCode CLI (External)",
          email: null,
          plan: "CLI",
          authMode: "external-cli",
          credentialSource: "opencode-discovered",
          health: "source_unavailable",
          active: false,
          isDefault: false,
          expiresAt: null,
          lastRotation: null,
          reauthReason: null,
          usage5h: null,
          usage7d: null,
        },
      ],

      // Cloud Identity & Deployment (AccountIdentityTab + CloudSignInGate)
      deploymentMode: "official", // "official" | "self-hosted"
      serviceVersion: "pinned-8dccf4d", // "pinned-8dccf4d" (G4/G5/G6 bugs!) | "candidate-7e48c82"
      cloudStatus: "signed-out", // "signed-out" | "active" | "reauth-required" | "offline" | "error"
      cloudUser: {
        userId: "usr_01JFMX8K9P2Q4R7S",
        displayName: "Alice Chen",
        email: "alice@cognia.dev",
        expiresAt: "2026-12-17 16:45:00",
        orgId: "org-acme",
        orgRole: "owner",
        foreignSession: false,
      },
      cloudOrgs: [
        { orgId: "org-acme", orgName: "Acme AI Labs", orgRole: "owner", workspaceCount: 4 },
        {
          orgId: "org-design",
          orgName: "Cognia Design Guild",
          orgRole: "member",
          workspaceCount: 2,
        },
      ],
      storedGateway: null, // null | { baseUrl, fingerprint }
      deploymentEditing: false,
      deploymentDraftUrl: "",
      deploymentDraftFp: "",
      deploymentCheckResult: null, // null | "ready" | "none" | "unavailable"

      // OfficialAccountAccess (G4/G5)
      cloudSessions: [
        {
          id: "ses-cur",
          userAgent: "Cognia Desktop (macOS 15.2 · arm64)",
          createdAt: "Dec 17, 2026, 09:10",
          lastActiveAt: "Dec 17, 2026, 16:28",
          expiresAt: "Jan 16, 2027",
          current: true,
        },
        {
          id: "ses-mob",
          userAgent: "Cognia iOS 2.4 (iPhone 16 Pro)",
          createdAt: "Dec 14, 2026, 20:04",
          lastActiveAt: "Dec 17, 2026, 14:15",
          expiresAt: "Jan 13, 2027",
          current: false,
        },
        {
          id: "ses-web",
          userAgent: "Chrome 131 on macOS",
          createdAt: "Dec 11, 2026, 11:32",
          lastActiveAt: "Dec 15, 2026, 19:40",
          expiresAt: "Jan 10, 2027",
          current: false,
        },
      ],
      recoveryPasskeys: [
        { id: "pk-1", name: "iCloud Keychain · MacBook Pro", createdAt: "Dec 12, 2026, 10:15" },
      ],
      cloudActivity: [
        { id: "act-1", kind: "signedIn", at: "Dec 17, 2026, 09:10" },
        { id: "act-2", kind: "passkeyAdded", at: "Dec 12, 2026, 10:15" },
        { id: "act-3", kind: "sessionEnded", at: "Dec 10, 2026, 22:01" },
      ],
      accessConfirm: null,

      // OfficialLinkedIdentities
      linkedProviders: ["feishu", "github"],
      availableProviders: ["feishu", "github", "google", "apple"],
      linkPhase: "idle", // "idle" | "reauth" | "awaiting"
      linkTargetProvider: null,

      // OfficialAccountDeletion (G6)
      deletionStatus: "none", // "none" | "confirming" | "awaiting-sign-in" | "pending" | "purging"
      deletionCoolingDays: 30,
      deletionServerDays: 7, // triggers G6 mismatch demo!
      deletionPurgeDate: "2027-01-16 16:30:00",
      deletionError: null,

      // AccountSyncSection (all 7 states + dialogs)
      accountSyncBuildFlag: true,
      syncView: "enrolled", // "not-enrolled-empty" | "not-enrolled-join" | "enrolled" | "removed" | "integrity" | "locked" | "signed-out"
      syncSetupPhase: "form", // "form" | "recovery-key"
      syncJoinMode: "choose", // "choose" | "approval" | "recovery-key" | "recovered"
      syncJoinPhase: "start", // "start" | "waiting" | "code" | "approved" | "ended-denied"
      syncEngineStatus: "running", // "running" | "not-here" | "starting" | "follower" | "seeding" | "join-choice" | "error-clock" | "error-cleared"
      syncLiveMode: "socket", // "socket" | "poll" | "connecting"
      syncPendingCount: 0,
      syncClasses: { content: true, settings: true },
      syncDevices: [
        {
          deviceId: "dev-mac",
          name: "Alice's MacBook Pro",
          platform: "desktop",
          self: true,
          addedVia: "genesis",
          addedBy: null,
        },
        {
          deviceId: "dev-ios",
          name: "iPhone 16 Pro",
          platform: "mobile",
          self: false,
          addedVia: "approval",
          addedBy: "Alice's MacBook Pro",
        },
        {
          deviceId: "dev-web",
          name: "Chrome (Work)",
          platform: "web",
          self: false,
          addedVia: "recovery",
          addedBy: null,
        },
      ],
      syncIncomingCount: 1,
      syncApproveDialogOpen: false,
      syncApprovePhase: "review", // "review" | "waiting" | "code"
      syncJoinChoiceDialogOpen: false,
      syncJoinChoiceMode: "merge", // "merge" | "replace"
      syncRemoveConfirmDeviceId: null,
      syncRecoveryKeyText: "K7M9-P4R2-W8X3-Q5V6-N2J8-T9C4-BH",
      syncRkDownloaded: false,
      syncRkAck: false,
      syncRkTyped: ["", "", "", ""],

      // CloudSignInScreen state
      cloudScreenView: "official",
      // "official" | "sign-in" | "awaiting-code" | "signing-in" | "checking" | "settling" | "choose" | "unaffiliated" | "invitation-failed" | "unavailable"
      cloudScreenReauth: null, // null | "expired" | "revoked" | "binding-missing" | "binding-mismatch"
      cloudScreenError: null,
      cloudScreenAdvancedOpen: false,

      // LockScreen & AccountGate state
      lockView: "password", // "password" | "quick" | "recovery" | "storage-unsupported" | "first-run" | "first-run-recovery"
      lockQuickMethod: "pin", // "pin" | "pattern" | "passkey" | "biometric"
      lockPinDigits: "",
      lockPatternNodes: [],
      lockPasswordVisible: false,
      lockCapsLock: false,
      lockRemember: false,
      lockSubmittingStage: -1, // -1 idle, 0..3 stages
      lockWatchdog: "none", // "none" | "slow" | "stuck"
      lockAutoUnlockFail: null, // null | "secret-store-unavailable" | "secret-missing" | "secret-rejected"
      lockHostPaused: true,
      firstRunRecoveryAck: false,

      // Companion / Paired Hosts / Security / External Services
      paired: false,
      shortDeviceId: "mbp-a49f",
      companionHosts: [
        {
          hostId: "host-mbp",
          label: "Alice's MacBook Pro",
          hostKind: "desktop",
          active: true,
          online: true,
        },
        {
          hostId: "host-cloud",
          label: "Cognia Cloud Runner (sg-1)",
          hostKind: "cloud",
          active: false,
          online: true,
        },
      ],
      connectivityPanel: "overview",
      securityPolicy: {
        deletePairing: true,
        exportBackup: true,
        revealSecrets: true,
        signOut: true,
      },
      mobileSignOutDialogOpen: false,
      mobileSignOutPending: false,
      mobileFallbackDialogOpen: false,
      mobileFallbackChoice: "host-cloud",
      externalSiteModalOpen: false,
      identityMergeModalOpen: false,

      // Toast notifications
      toasts: [],
    }
  }

  const STATE = createInitialState()

  function t(path, vars) {
    const dict = I18N[STATE.locale] || I18N["zh-CN"]
    const parts = path.split(".")
    let cur = dict
    for (const p of parts) {
      if (cur && Object.prototype.hasOwnProperty.call(cur, p)) cur = cur[p]
      else {
        cur = path
        break
      }
    }
    let str = typeof cur === "string" ? cur : path
    if (vars) {
      for (const [k, v] of Object.entries(vars)) {
        str = str.replaceAll(`{${k}}`, String(v))
      }
    }
    return str
  }

  function escapeHtml(s) {
    return String(s ?? "")
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;")
  }

  function gapPin(id) {
    const g = GAPS[id]
    if (!g) return ""
    return `<button type="button" class="gap-pin" data-action="open-gap" data-gap="${id}" title="${escapeHtml(g.title)}">${id}</button>`
  }

  function getActiveAccount() {
    return STATE.accounts.find((a) => a.id === STATE.activeAccountId) || STATE.accounts[0] || null
  }

  function getSelectedManageAccount() {
    return STATE.accounts.find((a) => a.id === STATE.manageSelectedId) || STATE.accounts[0] || null
  }

  function passwordStrength(pw) {
    if (!pw) return { score: 0, label: "" }
    if (pw.length < 8)
      return {
        score: 1,
        label: STATE.locale === "zh-CN" ? "太短（至少 8 位）" : "Too short (min 8)",
      }
    let s = 1
    if (pw.length >= 10) s++
    if (/[A-Z]/.test(pw) && /[a-z]/.test(pw)) s++
    if (/[0-9]/.test(pw) && /[^A-Za-z0-9]/.test(pw)) s++
    const labels =
      STATE.locale === "zh-CN"
        ? ["", "弱", "一般", "良好", "强"]
        : ["", "Weak", "Fair", "Good", "Strong"]
    return { score: Math.min(4, s), label: labels[Math.min(4, s)] }
  }

  function applyScenario(id) {
    const fresh = createInitialState()
    fresh.locale = STATE.locale
    fresh.theme = STATE.theme
    fresh.showGaps = STATE.showGaps
    Object.assign(STATE, fresh)

    if (id === "web-unpaired-screenshot") {
      // Exact reproduction of Screenshots ① ② ③ ④ in the Lark doc!
      STATE.platform = "web-unpaired"
      STATE.paired = false
      STATE.anthropic.signedIn = false
      STATE.cloudStatus = "signed-out"
      STATE.deploymentMode = "official"
      STATE.accountSyncBuildFlag = false
      STATE.activeRoute = "settings-account"
      STATE.manageDialogOpen = false
    } else if (id === "official-signed-in-sync") {
      STATE.platform = "desktop"
      STATE.paired = true
      STATE.accounts = [
        {
          id: "acc-alice",
          displayName: "Alice Work",
          avatarDataUrl: null,
          color: "#6366f1",
          createdAt: "2026-10-08",
          updatedAt: "2026-12-17",
          deviceManaged: false,
          rememberOnDevice: false,
          quickUnlock: [
            { method: "pin", lockedOut: false },
            { method: "passkey", lockedOut: false },
          ],
        },
        {
          id: "acc-personal",
          displayName: "Personal Sandbox",
          avatarDataUrl: null,
          color: "#10b981",
          createdAt: "2026-11-19",
          updatedAt: "2026-12-12",
          deviceManaged: false,
          rememberOnDevice: true,
          quickUnlock: [{ method: "pattern", lockedOut: true }],
        },
      ]
      STATE.activeAccountId = "acc-alice"
      STATE.unlockedAccountId = "acc-alice"
      STATE.manageSelectedId = "acc-alice"
      STATE.autoLockMinutes = 15
      STATE.anthropic.signedIn = true
      STATE.profile.displayName = "Alice Chen"
      STATE.profile.pronouns = "she/her"
      STATE.profile.statusMessage = "Auditing Cognia identity flows"
      STATE.profile.bio = "Product & Systems Engineer working on multi-device encrypted sync."
      STATE.deploymentMode = "official"
      STATE.serviceVersion = "candidate-7e48c82"
      STATE.cloudStatus = "active"
      STATE.accountSyncBuildFlag = true
      STATE.syncView = "enrolled"
      STATE.activeRoute = "settings-account"
      STATE.manageDialogOpen = true
      STATE.manageTab = "identity"
    } else if (id === "self-hosted-org") {
      STATE.platform = "desktop"
      STATE.paired = true
      STATE.accounts = [
        {
          id: "acc-corp",
          displayName: "Acme Corp Profile",
          avatarDataUrl: null,
          color: "#0ea5e9",
          createdAt: "2026-09-14",
          updatedAt: "2026-12-17",
          deviceManaged: false,
          rememberOnDevice: false,
          quickUnlock: [{ method: "pin", lockedOut: false }],
        },
      ]
      STATE.activeAccountId = "acc-corp"
      STATE.unlockedAccountId = "acc-corp"
      STATE.manageSelectedId = "acc-corp"
      STATE.deploymentMode = "self-hosted"
      STATE.storedGateway = {
        baseUrl: "https://cognia.acme.internal",
        fingerprint: "a3f9c02d88e1...9b41",
      }
      STATE.cloudStatus = "active"
      STATE.anthropic.signedIn = true
      STATE.activeRoute = "settings-account"
      STATE.manageDialogOpen = true
      STATE.manageTab = "identity"
    } else if (id === "mobile-paired") {
      STATE.platform = "mobile"
      STATE.paired = true
      STATE.cloudStatus = "active"
      STATE.anthropic.signedIn = false
      STATE.accountSyncBuildFlag = true
      STATE.syncView = "enrolled"
      STATE.activeRoute = "mobile-me"
      STATE.mobileSubRoute = "hub"
    } else if (id === "gaps-lab") {
      STATE.platform = "web-unpaired"
      STATE.paired = false
      STATE.showGaps = true
      STATE.accounts = [
        {
          id: "acc-a",
          displayName: "Alice (Original Owner)",
          avatarDataUrl: null,
          color: "#6366f1",
          createdAt: "2026-10-08",
          updatedAt: "2026-12-17",
          deviceManaged: false,
          rememberOnDevice: true,
          quickUnlock: [{ method: "pin", lockedOut: true }],
        },
        {
          id: "acc-b",
          displayName: "Bob",
          avatarDataUrl: null,
          color: "#f97316",
          createdAt: "2026-12-01",
          updatedAt: "2026-12-15",
          deviceManaged: false,
          rememberOnDevice: false,
          quickUnlock: [],
        },
      ]
      STATE.activeAccountId = "acc-a"
      STATE.unlockedAccountId = "acc-a"
      STATE.manageSelectedId = "acc-a"
      STATE.autoLockMinutes = 15
      STATE.serviceVersion = "pinned-8dccf4d"
      STATE.cloudStatus = "active"
      STATE.deletionStatus = "confirming"
      STATE.deletionCoolingDays = 30
      STATE.deletionServerDays = 7
      STATE.accountSyncBuildFlag = true
      STATE.syncView = "removed"
      STATE.cloudScreenError = "g2"
      STATE.activeRoute = "settings-account"
      STATE.manageDialogOpen = true
      STATE.manageTab = "identity"
    }
  }

  window.COGNIA = {
    ICONS,
    I18N,
    GAPS,
    STATE,
    t,
    icon,
    brandIcon,
    escapeHtml,
    gapPin,
    getActiveAccount,
    getSelectedManageAccount,
    passwordStrength,
    applyScenario,
  }
})()
