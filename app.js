"use strict";
const VERSION = "1.2";
const $ = (id) => document.getElementById(id);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const DELAYS = [
  { v: 10, label: "10秒" },
  { v: 30, label: "30秒" },
  { v: 60, label: "1分" },
  { v: 180, label: "3分" },
  { v: 300, label: "5分" },
  { v: 600, label: "10分" },
];
const PAUSES = [
  { v: 0.7, label: "みじかい" },
  { v: 1, label: "ふつう" },
  { v: 1.5, label: "ながい" },
];
const RING_TIMEOUT = 40000; // 出ないまま鳴りつづける長さ
const RECALL_AFTER = 15000; // かけ直すまでの時間
const MAX_RECALL = 2;

let manifest = null;
let state = "setup"; // setup | armed | ringing | incall | idle
let token = 0; // 画面が切りかわるたびに増やし、古い処理を止める
let recallLeft = 0;
let buffers = [];
let wakeLock = null;
const sel = load();

function load() {
  const d = {
    scenario: "iiko",
    child: "_",
    voice: "sourin",
    pause: 1,
    delay: 30,
  };
  try {
    return Object.assign(
      d,
      JSON.parse(localStorage.getItem("santa.v1") || "{}"),
    );
  } catch (e) {
    return d;
  }
}
function save() {
  try {
    localStorage.setItem("santa.v1", JSON.stringify(sel));
  } catch (e) {
    /* 保存できなくても動く */
  }
}

function show(id) {
  for (const s of document.querySelectorAll(".screen")) s.hidden = s.id !== id;
}

/* ---------------- 音 ---------------- */
let ctx = null,
  phoneIn = null,
  ringGain = null,
  hissSrc = null,
  curSrc = null;

function initAudio() {
  if (!ctx) {
    const AC = window.AudioContext || window.webkitAudioContext;
    ctx = new AC();
    // 電話ごしの声にする（低い音と高い音をけずる）
    const hp = ctx.createBiquadFilter();
    hp.type = "highpass";
    hp.frequency.value = 320;
    hp.Q.value = 0.7;
    const lp = ctx.createBiquadFilter();
    lp.type = "lowpass";
    lp.frequency.value = 3300;
    lp.Q.value = 0.7;
    const mid = ctx.createBiquadFilter();
    mid.type = "peaking";
    mid.frequency.value = 1800;
    mid.gain.value = 4;
    mid.Q.value = 1;
    const comp = ctx.createDynamicsCompressor();
    const out = ctx.createGain();
    out.gain.value = 1.5;
    hp.connect(lp);
    lp.connect(mid);
    mid.connect(comp);
    comp.connect(out);
    out.connect(ctx.destination);
    phoneIn = hp;
  }
  if (ctx.state !== "running") ctx.resume();
  const keep = $("keep");
  keep.volume = 0.01;
  const p = keep.play();
  if (p && p.catch) p.catch(() => {});
}

function decode(ab) {
  return new Promise((res, rej) => ctx.decodeAudioData(ab, res, rej));
}
async function fetchBuffer(file) {
  const r = await fetch("./audio/" + file);
  if (!r.ok) throw new Error(file + " " + r.status);
  let ab = await r.arrayBuffer();
  if (file.endsWith(".bin")) ab = await unseal(ab);
  return decode(ab);
}

/* 名前入りの声は合言葉で暗号化してある */
let cryptoKey = null;
let kidFiles = null;
async function makeKey(pass) {
  const enc = new TextEncoder();
  const base = await crypto.subtle.importKey(
    "raw",
    enc.encode(pass),
    "PBKDF2",
    false,
    ["deriveKey"],
  );
  return crypto.subtle.deriveKey(
    {
      name: "PBKDF2",
      salt: enc.encode("santa-denwa-v1"),
      iterations: 100000,
      hash: "SHA-256",
    },
    base,
    { name: "AES-GCM", length: 256 },
    false,
    ["decrypt"],
  );
}
function unseal(ab, key) {
  const u = new Uint8Array(ab);
  return crypto.subtle.decrypt(
    { name: "AES-GCM", iv: u.slice(0, 12) },
    key || cryptoKey,
    u.slice(12),
  );
}
async function unlock(pass) {
  try {
    const key = await makeKey(pass.trim());
    const r = await fetch("./audio/kids.bin?v=" + Date.now());
    if (!r.ok) return false;
    const data = JSON.parse(
      new TextDecoder().decode(await unseal(await r.arrayBuffer(), key)),
    );
    cryptoKey = key;
    kidFiles = data.files;
    manifest.children = manifest.children.slice(0, 1).concat(data.children);
    return true;
  } catch (e) {
    return false;
  }
}

function playBuffer(buf, dest) {
  return new Promise((res) => {
    const s = ctx.createBufferSource();
    s.buffer = buf;
    s.connect(dest || phoneIn);
    s.onended = () => {
      if (curSrc === s) curSrc = null;
      res();
    };
    curSrc = s;
    s.start();
  });
}
function stopVoice() {
  if (curSrc) {
    try {
      curSrc.onended = null;
      curSrc.stop();
    } catch (e) {
      /* もう止まっている */
    }
    curSrc = null;
  }
}

// 着信音（自作のメロディ）
const RING_NOTES = [
  [0.0, 1318.5],
  [0.14, 1568.0],
  [0.28, 1975.5],
  [0.42, 1568.0],
  [0.56, 2637.0],
  [0.84, 1975.5],
  [1.12, 1174.7],
  [1.26, 1568.0],
  [1.4, 1975.5],
  [1.54, 1568.0],
  [1.68, 2349.3],
  [1.96, 1975.5],
];
function note(t, f, g) {
  const o = ctx.createOscillator();
  o.type = "sine";
  o.frequency.value = f;
  const o2 = ctx.createOscillator();
  o2.type = "sine";
  o2.frequency.value = f * 4;
  const a = ctx.createGain();
  const a2 = ctx.createGain();
  a.gain.setValueAtTime(0.0001, t);
  a.gain.exponentialRampToValueAtTime(0.5, t + 0.006);
  a.gain.exponentialRampToValueAtTime(0.0001, t + 0.5);
  a2.gain.setValueAtTime(0.0001, t);
  a2.gain.exponentialRampToValueAtTime(0.12, t + 0.004);
  a2.gain.exponentialRampToValueAtTime(0.0001, t + 0.09);
  o.connect(a);
  o2.connect(a2);
  a.connect(g);
  a2.connect(g);
  o.start(t);
  o2.start(t);
  o.stop(t + 0.55);
  o2.stop(t + 0.12);
}
function startRing(my) {
  ringGain = ctx.createGain();
  ringGain.gain.value = 0.9;
  ringGain.connect(ctx.destination);
  const g = ringGain;
  const cycle = () => {
    if (my !== token || state !== "ringing") return;
    const t0 = ctx.currentTime + 0.05;
    for (const [dt, f] of RING_NOTES) note(t0 + dt, f, g);
    if (navigator.vibrate) navigator.vibrate([500, 200, 500, 200, 500]);
    setTimeout(cycle, 3000);
  };
  cycle();
}
function stopRing() {
  if (ringGain) {
    const g = ringGain;
    ringGain = null;
    try {
      g.gain.setTargetAtTime(0, ctx.currentTime, 0.02);
    } catch (e) {
      /* 無視 */
    }
    setTimeout(() => g.disconnect(), 300);
  }
  if (navigator.vibrate) navigator.vibrate(0);
}

// 通話中のかすかな「サー」という音
function startHiss() {
  const len = ctx.sampleRate * 2;
  const b = ctx.createBuffer(1, len, ctx.sampleRate);
  const d = b.getChannelData(0);
  for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;
  const s = ctx.createBufferSource();
  s.buffer = b;
  s.loop = true;
  const g = ctx.createGain();
  g.gain.value = 0.012;
  s.connect(g);
  g.connect(phoneIn);
  s.start();
  hissSrc = s;
}
function stopHiss() {
  if (hissSrc) {
    try {
      hissSrc.stop();
    } catch (e) {
      /* 無視 */
    }
    hissSrc = null;
  }
}

// 電話の向こうで鳴るソリのすず
function bells(seconds) {
  const g = ctx.createGain();
  g.gain.value = 0.16;
  g.connect(phoneIn);
  const t0 = ctx.currentTime + 0.1;
  for (let t = 0; t < seconds; t += 0.16) {
    const strong = Math.round(t / 0.16) % 2 === 0 ? 1 : 0.55;
    for (const f of [2400, 2950, 3180]) {
      const o = ctx.createOscillator();
      o.type = "triangle";
      o.frequency.value = f * (1 + (Math.random() - 0.5) * 0.02);
      const a = ctx.createGain();
      const st = t0 + t + Math.random() * 0.012;
      a.gain.setValueAtTime(0.0001, st);
      a.gain.exponentialRampToValueAtTime(0.3 * strong, st + 0.004);
      a.gain.exponentialRampToValueAtTime(0.0001, st + 0.13);
      o.connect(a);
      a.connect(g);
      o.start(st);
      o.stop(st + 0.15);
    }
  }
  const fade = t0 + seconds;
  g.gain.setValueAtTime(0.16, fade - 1);
  g.gain.linearRampToValueAtTime(0.0001, fade);
  setTimeout(() => g.disconnect(), (seconds + 1) * 1000);
}

/* ---------------- 画面を消さない ---------------- */
async function keepAwake() {
  try {
    if (navigator.wakeLock)
      wakeLock = await navigator.wakeLock.request("screen");
  } catch (e) {
    /* 使えない機種はそのまま */
  }
}
function releaseAwake() {
  try {
    if (wakeLock) wakeLock.release();
  } catch (e) {
    /* 無視 */
  }
  wakeLock = null;
}
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && state !== "setup") {
    keepAwake();
    if (ctx && ctx.state !== "running") ctx.resume();
  }
});

/* ---------------- 設定画面 ---------------- */
function buildOpts(boxId, items, key) {
  const box = $(boxId);
  box.textContent = "";
  for (const it of items) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "opt" + (sel[key] === it.v ? " on" : "");
    b.textContent = it.label;
    b.addEventListener("click", () => {
      sel[key] = it.v;
      save();
      for (const x of box.children) x.classList.toggle("on", x === b);
    });
    box.appendChild(b);
  }
}
function fix(key, list) {
  if (!list.some((x) => x.id === sel[key])) sel[key] = list[0].id;
}

async function boot() {
  $("ver").textContent = "v" + VERSION;
  try {
    const r = await fetch("./audio/manifest.json?v=" + Date.now());
    manifest = await r.json();
  } catch (e) {
    $("loadMsg").textContent =
      "音声のデータを読みこめませんでした。電波のあるところで開き直してください。";
    $("btnArm").disabled = true;
    return;
  }
  let pass = null;
  const m = location.hash.match(/k=([^&]+)/);
  if (m) {
    pass = decodeURIComponent(m[1]);
    history.replaceState(null, "", location.pathname + location.search);
  }
  try {
    pass = pass || localStorage.getItem("santa.pass");
  } catch (e) {
    /* 無視 */
  }
  if (manifest.hasKids && pass && (await unlock(pass))) {
    try {
      localStorage.setItem("santa.pass", pass.trim());
    } catch (e) {
      /* 無視 */
    }
  }
  buildAll();
}

function buildAll() {
  $("passBlock").hidden = !manifest.hasKids || !!kidFiles;
  fix("scenario", manifest.scenarios);
  fix("voice", manifest.voices);
  fix("child", manifest.children);
  buildOpts(
    "optScenario",
    manifest.scenarios.map((s) => ({ v: s.id, label: s.label })),
    "scenario",
  );
  buildOpts(
    "optVoice",
    manifest.voices.map((s) => ({ v: s.id, label: s.label })),
    "voice",
  );
  buildOpts(
    "optChild",
    manifest.children.map((s) => ({ v: s.id, label: s.label })),
    "child",
  );
  $("childBlock").hidden = manifest.children.length < 2;
  buildOpts("optPause", PAUSES, "pause");
  buildOpts("optDelay", DELAYS, "delay");
  $("credits").textContent = manifest.voices.map((v) => v.credit).join("／");
}

function lineFiles() {
  const sc = manifest.scenarios.find((s) => s.id === sel.scenario);
  const kf = kidFiles && kidFiles[sc.id];
  return sc.lines.map((l, i) => ({
    file: (kf && kf[i][sel.voice][sel.child]) || l.f[sel.voice],
    reply: l.reply,
    bells: l.bells,
  }));
}

$("btnPass").addEventListener("click", async () => {
  const v = $("passInput").value;
  if (!v.trim()) return;
  $("passMsg").textContent = "たしかめています…";
  if (await unlock(v)) {
    try {
      localStorage.setItem("santa.pass", v.trim());
    } catch (e) {
      /* 無視 */
    }
    if (manifest.children[1]) {
      sel.child = manifest.children[1].id;
      save();
    }
    $("passMsg").textContent = "";
    buildAll();
  } else {
    $("passMsg").textContent = "合言葉がちがうようです。";
  }
});

$("btnPreview").addEventListener("click", async () => {
  initAudio();
  stopVoice();
  const btn = $("btnPreview");
  btn.disabled = true;
  try {
    const lines = lineFiles();
    await playBuffer(await fetchBuffer(lines[1].file));
  } catch (e) {
    $("loadMsg").textContent = "声を読みこめませんでした。";
  }
  btn.disabled = false;
});

$("btnArm").addEventListener("click", async () => {
  initAudio();
  stopVoice();
  const btn = $("btnArm");
  btn.disabled = true;
  $("loadMsg").textContent = "声を読みこんでいます…";
  try {
    const lines = lineFiles();
    const bufs = await Promise.all(lines.map((l) => fetchBuffer(l.file)));
    buffers = lines.map((l, i) => ({
      buf: bufs[i],
      reply: l.reply,
      bells: l.bells,
    }));
  } catch (e) {
    $("loadMsg").textContent =
      "声を読みこめませんでした。電波のあるところでやり直してください。";
    btn.disabled = false;
    return;
  }
  $("loadMsg").textContent = "";
  btn.disabled = false;
  recallLeft = MAX_RECALL;
  arm(sel.delay * 1000, false);
});

/* ---------------- 流れ ---------------- */
function arm(ms, showMissed) {
  const my = ++token;
  state = "armed";
  $("missed").hidden = !showMissed;
  show("black");
  keepAwake();
  setTimeout(() => {
    if (my === token) ring();
  }, ms);
}

function ring() {
  const my = ++token;
  state = "ringing";
  if (ctx.state !== "running") ctx.resume();
  show("ring");
  startRing(my);
  setTimeout(() => {
    if (my === token) missed();
  }, RING_TIMEOUT);
}

function missed() {
  stopRing();
  if (recallLeft > 0) {
    recallLeft--;
    arm(RECALL_AFTER, true);
  } else {
    ++token;
    state = "idle";
    $("missed").hidden = false;
    show("black");
  }
}

async function accept() {
  const my = ++token;
  state = "incall";
  stopRing();
  if (ctx.state !== "running") ctx.resume();
  for (const b of document.querySelectorAll(".tog")) b.classList.remove("act");
  $("callTime").textContent = "00:00";
  show("call");
  const t0 = Date.now();
  const tick = setInterval(() => {
    if (my !== token) {
      clearInterval(tick);
      return;
    }
    const s = Math.floor((Date.now() - t0) / 1000);
    $("callTime").textContent =
      String(Math.floor(s / 60)).padStart(2, "0") +
      ":" +
      String(s % 60).padStart(2, "0");
  }, 250);
  startHiss();
  await sleep(1100);
  for (const line of buffers) {
    if (my !== token) return;
    if (line.bells) bells(9);
    await playBuffer(line.buf);
    if (my !== token) return;
    await sleep(
      Math.max(350, line.reply * (line.reply >= 1500 ? sel.pause : 1)),
    );
  }
  if (my !== token) return;
  await sleep(600);
  if (my === token) hangup(true);
}

// 相手が切ったときの「ツー、ツー、ツー」
function endTone() {
  const g = ctx.createGain();
  g.gain.value = 0;
  g.connect(phoneIn);
  const o = ctx.createOscillator();
  o.type = "sine";
  o.frequency.value = 400;
  o.connect(g);
  const t0 = ctx.currentTime + 0.25;
  for (let i = 0; i < 3; i++) {
    const a = t0 + i * 1.0;
    g.gain.setValueAtTime(0, a);
    g.gain.linearRampToValueAtTime(0.5, a + 0.01);
    g.gain.setValueAtTime(0.5, a + 0.49);
    g.gain.linearRampToValueAtTime(0, a + 0.5);
  }
  o.start(t0);
  o.stop(t0 + 3);
  setTimeout(() => g.disconnect(), 3600);
}

// 電話のあとに出す画面（ホーム画面のスクリーンショットがあればそれ、なければまっ暗）
function showAfter() {
  $("missed").hidden = true;
  if (homeShot) {
    $("homeImg").src = homeShot;
    show("home");
  } else show("black");
}

async function hangup(remote) {
  const my = ++token;
  state = "idle";
  stopVoice();
  $("callTime").textContent = "通話終了";
  if (remote) {
    endTone();
    await sleep(3300);
  } else {
    await sleep(1200);
  }
  stopHiss();
  if (my !== token) return;
  showAfter();
}

/* ホーム画面のスクリーンショット（この端末の中だけに保存。どこにも送らない） */
let homeShot = null;
try {
  homeShot = localStorage.getItem("santa.home");
} catch (e) {
  /* 無視 */
}
function homeUi() {
  $("homeState").textContent = homeShot
    ? "設定ずみ：電話が切れたら、この画像を出します。"
    : "まだ設定していません（電話が切れたら、まっ暗な画面になります）。";
  $("btnHomeClear").hidden = !homeShot;
  $("homeThumb").hidden = !homeShot;
  if (homeShot) $("homeThumb").src = homeShot;
}
$("homeFile").addEventListener("change", (ev) => {
  const f = ev.target.files && ev.target.files[0];
  if (!f) return;
  const url = URL.createObjectURL(f);
  const img = new Image();
  img.onload = () => {
    // 画面の大きさに合わせて小さくし、上の時計の帯はすぐ下の色でぬりつぶす（本物の時計と重ならないように）
    const scale = Math.min(1, 1400 / img.naturalHeight);
    const w = Math.round(img.naturalWidth * scale);
    const h = Math.round(img.naturalHeight * scale);
    const c = document.createElement("canvas");
    c.width = w;
    c.height = h;
    const g = c.getContext("2d");
    g.drawImage(img, 0, 0, w, h);
    const probe = document.createElement("div");
    probe.style.cssText = "position:fixed;top:0;height:env(safe-area-inset-top);width:1px;visibility:hidden";
    document.body.appendChild(probe);
    const inset = probe.getBoundingClientRect().height;
    probe.remove();
    const bar = Math.round((inset / window.innerHeight) * h);
    if (bar > 0) g.drawImage(c, 0, bar, w, 2, 0, 0, w, bar);
    URL.revokeObjectURL(url);
    try {
      homeShot = c.toDataURL("image/jpeg", 0.85);
      localStorage.setItem("santa.home", homeShot);
    } catch (e) {
      homeShot = null;
      $("homeState").textContent = "保存できませんでした。";
      return;
    }
    homeUi();
  };
  img.src = url;
  ev.target.value = "";
});
$("btnHomeClear").addEventListener("click", () => {
  homeShot = null;
  try {
    localStorage.removeItem("santa.home");
  } catch (e) {
    /* 無視 */
  }
  homeUi();
});
homeUi();

function toSetup() {
  ++token;
  state = "setup";
  stopRing();
  stopVoice();
  stopHiss();
  releaseAwake();
  $("keep").pause();
  show("setup");
}

$("btnAccept").addEventListener("click", accept);
$("btnDecline").addEventListener("click", () => {
  if (state === "ringing") missed();
});
$("btnEnd").addEventListener("click", () => {
  if (state === "incall") hangup();
});
for (const b of document.querySelectorAll(".tog"))
  b.addEventListener("click", () => b.classList.toggle("act"));

// 暗い画面を2秒ながおし → 設定にもどる
let holdTimer = null;
const black = $("black");
for (const el of [black, $("home")]) {
  el.addEventListener("pointerdown", () => {
    holdTimer = setTimeout(toSetup, 2000);
  });
  for (const ev of ["pointerup", "pointercancel", "pointerleave"])
    el.addEventListener(ev, () => clearTimeout(holdTimer));
}
document.addEventListener("contextmenu", (e) => e.preventDefault());

// 見た目の確認用（?demo=ring / ?demo=call / ?demo=missed）
const demo = new URLSearchParams(location.search).get("demo");
if (demo === "ring") show("ring");
else if (demo === "call") {
  $("callTime").textContent = "00:07";
  show("call");
} else if (demo === "missed") {
  $("missed").hidden = false;
  show("black");
}
boot();
