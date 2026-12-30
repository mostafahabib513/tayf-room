import * as THREE from './three.module.js';
import { FilesetResolver, ImageSegmenter } from './vision_bundle.mjs';

const $ = (s) => document.querySelector(s);
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const D2R = Math.PI / 180;
const BASE_DIR = location.origin + location.pathname.replace(/[^/]*$/, '');

const S = {
  name: 'ضيف',
  code: '',
  role: null,
  peer: null,
  call: null,
  dataConn: null,
  remotePeerId: null,
  outStream: null,
  micOn: true,
  camOn: true,
  facing: 'user',
  connected: false,
  startedAt: 0,
  remoteName: '',
  remoteCamOn: true,
  remoteMicOn: true,
  scale: 1,
  gyroOn: false,
  bgLive: false,
  joining: false,
  tick: null,
  watchdog: null,
  wakeLock: null,
  autoRetried: false,
  droppedShown: false,
  useTurn: false,
  turnServers: [],
  segReady: false,
  segFailed: false,
  bbox: null,
  roomImg: null,
  maskFrames: 0,
};

/* ============================ المشهد ثلاثي الأبعاد ============================ */

const canvas = $('#scene');
const renderer = new THREE.WebGLRenderer({ canvas, alpha: true, antialias: true });
renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(62, 1, 0.05, 100);
camera.position.set(0, 1.55, 0);

const PERSON_H = 1.26;           // metres — مقاس البانل
const BASE_Y = 0.42;             // البانل بيبدأ من ارتفاع الركبة تقريبًا
const personGroup = new THREE.Group();
personGroup.position.set(0, 0, -3.0);
personGroup.visible = false;
scene.add(personGroup);

function roundedMask(radiusFrac = 0.13) {
  const s = 256, c = document.createElement('canvas');
  c.width = c.height = s;
  const g = c.getContext('2d');
  g.fillStyle = '#000';
  g.fillRect(0, 0, s, s);
  g.fillStyle = '#fff';
  const r = s * radiusFrac;
  g.beginPath();
  g.moveTo(r, 0); g.lineTo(s - r, 0); g.quadraticCurveTo(s, 0, s, r);
  g.lineTo(s, s - r); g.quadraticCurveTo(s, s, s - r, s);
  g.lineTo(r, s); g.quadraticCurveTo(0, s, 0, s - r);
  g.lineTo(0, r); g.quadraticCurveTo(0, 0, r, 0);
  g.fill();
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.NoColorSpace;
  return t;
}
const maskTex = roundedMask();

const personMat = new THREE.MeshBasicMaterial({
  color: 0x0d141c, side: THREE.DoubleSide, toneMapped: false,
  transparent: true, alphaMap: maskTex, alphaTest: 0.02,
});
// --- قص الشخص من الخلفية: كانفس بيتجمّع فيه الفيديو + قناع الشفافية ---
const segMaskCanvas = document.createElement('canvas');
segMaskCanvas.width = 256;
segMaskCanvas.height = 256;
const segMaskCtx = segMaskCanvas.getContext('2d', { willReadFrequently: true });

const cutCanvas = document.createElement('canvas');
cutCanvas.width = 480;
cutCanvas.height = 854;
const cutCtx = cutCanvas.getContext('2d');
const cutTex = new THREE.CanvasTexture(cutCanvas);
cutTex.colorSpace = THREE.SRGBColorSpace;
cutTex.minFilter = THREE.LinearFilter;
cutTex.magFilter = THREE.LinearFilter;
cutTex.generateMipmaps = false;

const cutMat = new THREE.MeshBasicMaterial({
  map: cutTex, transparent: true, alphaTest: 0.04, depthWrite: false, side: THREE.DoubleSide,
});

const personMesh = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), personMat);
personGroup.add(personMesh);

const rimMesh = new THREE.Mesh(
  new THREE.PlaneGeometry(1, 1),
  new THREE.MeshBasicMaterial({
    color: 0xffffff, transparent: true, opacity: 0.16, alphaMap: maskTex,
    depthWrite: false, side: THREE.DoubleSide,
  })
);
rimMesh.position.z = -0.004;
personGroup.add(rimMesh);

// ظل بسيط على الأرض بيثبّت الشخص في المكان
function shadowTexture() {
  const c = document.createElement('canvas');
  c.width = c.height = 128;
  const g = c.getContext('2d');
  const grd = g.createRadialGradient(64, 64, 3, 64, 64, 62);
  grd.addColorStop(0, 'rgba(0,0,0,.85)');
  grd.addColorStop(.45, 'rgba(0,0,0,.42)');
  grd.addColorStop(1, 'rgba(0,0,0,0)');
  g.fillStyle = grd;
  g.fillRect(0, 0, 128, 128);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}
const shadowMesh = new THREE.Mesh(
  new THREE.PlaneGeometry(1, 1),
  new THREE.MeshBasicMaterial({ map: shadowTexture(), transparent: true, depthWrite: false, opacity: 0.5 })
);
shadowMesh.rotation.x = -Math.PI / 2;
shadowMesh.position.y = 0.004;
shadowMesh.visible = false;
personGroup.add(shadowMesh);

const contactMesh = new THREE.Mesh(
  new THREE.PlaneGeometry(1, 1),
  new THREE.MeshBasicMaterial({ map: shadowTexture(), transparent: true, depthWrite: false, opacity: 0.65 })
);
contactMesh.rotation.x = -Math.PI / 2;
contactMesh.position.y = 0.006;
contactMesh.visible = false;
personGroup.add(contactMesh);

function updatePersonSize() {
  const v = $('#remote');
  const vw = v.videoWidth || 720;
  const vh = v.videoHeight || 1280;
  const aspect = vw / Math.max(1, vh);
  const bb = S.bbox;

  let W;                       // عرض البانل بالمتر
  if (S.segReady && bb && bb.headW > 0.015) {
    W = 0.175 / bb.headW;      // نخلّي عرض الراس ~17 سم زي الإنسان الحقيقي
  } else {
    W = PERSON_H * aspect;     // وضع الكارت القديم
  }
  W = clamp(W, 0.30 * Math.max(aspect, 0.45), 1.95 * aspect) * S.scale;
  const H = W / aspect;

  const bottomNorm = bb ? bb.y1 : 1;        // 1 = الشخص مقطوع عند آخر الكادر
  const Y0 = -(1 - bottomNorm) * H;         // نحط رجليه على الأرض
  personMesh.scale.set(W, H, 1);
  personMesh.position.set(0, Y0 + H / 2, 0);
  rimMesh.visible = !S.segReady;
  rimMesh.scale.set(W * 1.035, H * 1.045, 1);
  rimMesh.position.y = Y0 + H / 2;

  const cx = bb ? ((bb.x0 + bb.x1) / 2 - 0.5) * W : 0;
  const bodyW = bb ? Math.max(0.22, (bb.x1 - bb.x0) * W) : W * 0.6;
  shadowMesh.scale.set(bodyW * 2.1, bodyW * 1.25, 1);
  shadowMesh.position.set(cx + 0.05, 0.004, 0.16);
  contactMesh.scale.set(bodyW * 0.72, bodyW * 0.36, 1);
  contactMesh.position.set(cx, 0.006, 0.03);
}

let yaw = 0, pitch = 0, yawT = 0, pitchT = 0;

function resize() {
  const w = window.innerWidth, h = window.innerHeight;
  renderer.setSize(w, h, false);
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
}
window.addEventListener('resize', resize);
window.addEventListener('orientationchange', () => setTimeout(resize, 250));

function loop() {
  yaw += (yawT - yaw) * 0.16;
  pitch += (pitchT - pitch) * 0.16;
  camera.rotation.set(pitch, yaw, 0, 'YXZ');
  renderer.render(scene, camera);
  requestAnimationFrame(loop);
}
resize();
loop();

/* ---------------------------- اللف بالجايرو ---------------------------- */

let gyroBase = null;
function onOrient(e) {
  if (e.alpha == null || e.beta == null) return;
  const a = e.alpha * D2R;
  if (gyroBase === null) gyroBase = a - yawT;
  yawT = -(a - gyroBase);
  pitchT = clamp(-(e.beta - 90) * D2R, -1.0, 1.0);
  S.gyroOn = true;
}

async function requestGyro() {
  try {
    if (typeof DeviceOrientationEvent !== 'undefined' && typeof DeviceOrientationEvent.requestPermission === 'function') {
      const res = await DeviceOrientationEvent.requestPermission();
      if (res !== 'granted') return false;
    }
    window.addEventListener('deviceorientation', onOrient);
    return true;
  } catch (err) {
    return false;
  }
}

/* ---------------------------- اللمس: لفة / تحريك / تقريب ---------------------------- */

const pointers = new Map();
let pinchStart = 0, pinchScale = 1, dragStartX = 0, dragStartZ = 0, midStart = { x: 0, y: 0 };

canvas.addEventListener('pointerdown', (e) => {
  canvas.setPointerCapture(e.pointerId);
  pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
  if (pointers.size === 2) {
    const p = [...pointers.values()];
    pinchStart = Math.hypot(p[0].x - p[1].x, p[0].y - p[1].y);
    pinchScale = S.scale;
    dragStartX = personGroup.position.x;
    dragStartZ = personGroup.position.z;
    midStart = { x: (p[0].x + p[1].x) / 2, y: (p[0].y + p[1].y) / 2 };
  }
});

canvas.addEventListener('pointermove', (e) => {
  const prev = pointers.get(e.pointerId);
  if (!prev) return;
  const dx = e.clientX - prev.x, dy = e.clientY - prev.y;
  pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

  if (pointers.size === 1) {
    S.userLooked = true;
    yawT -= dx * 0.0045;
    pitchT = clamp(pitchT - dy * 0.0045, -1.0, 1.0);
  } else if (pointers.size === 2) {
    const p = [...pointers.values()];
    const d = Math.hypot(p[0].x - p[1].x, p[0].y - p[1].y);
    if (pinchStart > 12) {
      S.scale = clamp(pinchScale * (d / pinchStart), 0.35, 3.0);
      updatePersonSize();
    }
    const mid = { x: (p[0].x + p[1].x) / 2, y: (p[0].y + p[1].y) / 2 };
    const k = 0.0042 * Math.max(1, Math.abs(personGroup.position.z));
    personGroup.position.x = clamp(dragStartX - (mid.x - midStart.x) * k, -4, 4);
    personGroup.position.z = clamp(dragStartZ + (mid.y - midStart.y) * k, -9, -0.7);
  }
});

function endPointer(e) {
  pointers.delete(e.pointerId);
  if (pointers.size < 2) pinchStart = 0;
}
canvas.addEventListener('pointerup', endPointer);
canvas.addEventListener('pointercancel', endPointer);

/* ============================ واجهة ============================ */

function status(text, kind) {
  $('#status').textContent = text;
  $('#dot').dataset.on = kind === 'ok' ? '1' : kind === 'err' ? 'err' : '';
}
function hint(text) {
  const el = $('#hint');
  if (!text) { el.classList.add('hidden'); return; }
  el.textContent = text;
  el.classList.remove('hidden');
}
function showOverlay(title, text, actions) {
  $('#ovTitle').textContent = title;
  $('#ovText').textContent = text;
  const box = $('#ovActions');
  box.innerHTML = '';
  (actions || []).forEach((a) => {
    if (a.input) {
      const i = document.createElement('input');
      i.placeholder = a.input;
      i.value = a.value || '';
      i.dataset.key = a.key;
      box.appendChild(i);
      return;
    }
    const b = document.createElement('button');
    b.textContent = a.label;
    if (a.kind) b.className = a.kind;
    b.onclick = a.onClick;
    box.appendChild(b);
  });
  $('#overlay').classList.remove('hidden');
}
function hideOverlay() { $('#overlay').classList.add('hidden'); }

/* ============================ الوسائط ============================ */

function stopStream(s) {
  if (!s) return;
  s.getTracks().forEach((t) => { try { t.stop(); } catch (e) {} });
}

// getUserMedia ممكن يعلّق لو نافذة الإذن ماتجاوبتش — بنحط سقف زمني
function gum(constraints, ms = 30000) {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) return Promise.reject(new Error('no-media'));
  return Promise.race([
    navigator.mediaDevices.getUserMedia(constraints),
    new Promise((_, rej) => setTimeout(() => rej(new Error('gum-timeout')), ms)),
  ]);
}

function hasLiveVideo(stream) {
  return !!stream && stream.getVideoTracks().some((t) => t.readyState === 'live');
}
function hasLiveAudio(stream) {
  return !!stream && stream.getAudioTracks().some((t) => t.readyState === 'live');
}

async function getOutgoing(facing) {
  const vc = {
    audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    video: { facingMode: facing, width: { ideal: 960 }, height: { ideal: 1280 }, frameRate: { ideal: 24, max: 30 } },
  };
  try {
    return await gum(vc, 30000);
  } catch (err) {
    console.warn('video failed', (err && err.name) || (err && err.message));
    const n = err && err.name;
    if (n === 'NotFoundError' || n === 'OverconstrainedError' || n === 'NotReadableError') {
      try { return await gum({ audio: true, video: { facingMode: facing } }, 12000); } catch (e2) {}
    }
  }
  try {
    const a = await gum({ audio: true }, 9000);
    hint('الكاميرا مش متاحة — المكالمة بالصوت بس');
    return a;
  } catch (err2) {
    hint('المايك والكاميرا مش متاحين — هتسمع وتشوف بس');
    return null;
  }
}

async function grabStill(stream) {
  const v = document.createElement('video');
  v.muted = true;
  v.playsInline = true;
  v.setAttribute('playsinline', '');
  v.srcObject = stream;
  try { await v.play(); } catch (e) {}
  // نستنى لحد ما الكاميرا تبعت أول فريم فعلاً (الفريم الأسود أول ٨٠٠ مللي كان بيدخل كخلفية سودة)
  const t0 = Date.now();
  while (!v.videoWidth && Date.now() - t0 < 4500) {
    await new Promise((r) => setTimeout(r, 120));
  }
  await new Promise((r) => setTimeout(r, 220));
  const w = v.videoWidth || 720, h = v.videoHeight || 1280;
  const c = document.createElement('canvas');
  const k = Math.min(1, 1280 / Math.max(w, h));
  c.width = Math.round(w * k);
  c.height = Math.round(h * k);
  c.getContext('2d').drawImage(v, 0, 0, c.width, c.height);
  const url = c.toDataURL('image/jpeg', 0.82);
  stopStream(stream);
  return url;
}

function setRoomImage(url) {
  const fb = $('#bgfallback');
  if (url) {
    const img = new Image();
    img.onload = () => { S.roomImg = img; sampleRoomLight(); };
    img.src = url;
  }
  $('#bg').style.display = 'none';
  $('#bg').srcObject = null;
  S.bgLive = false;
  fb.style.display = 'block';
  if (url) {
    fb.style.backgroundImage = `url(${url})`;
    hint('الخلفية صورة من أوضتك — دوس «صوّر الأوضة» تحدّثها');
  } else {
    fb.style.backgroundImage = '';
    hint('مفيش كاميرا خلفية — الخلفية رسمة. المكالمة شغالة عادي');
  }
}

// صورة الأوضة: بنفتح الكاميرا الخلفية لوحدها، ناخد فريم، ونقفلها.
// مهم: مانفتحش كاميرتين في نفس الوقت — الآيفون (وأغلب الأندرويد) بيرفض الطلب التاني
// ووقتها الكاميرا الأمامية بتفشل، والمكالمة بتفضل صوت بس من غير صورة.
async function grabRoomStill() {
  let rear = null;
  try {
    rear = await gum({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } },
    }, 12000);
  } catch (e) { rear = null; }
  if (!rear) return null;
  try { return await grabStill(rear); } catch (e) { return null; }
}

async function startMedia() {
  status('بنجهز الكاميرا…');
  // 1) إذن الكاميرا والمايك + لقطة الأوضة (في نفس الطلب، عشان إذن واحد بس)
  const still = await grabRoomStill();
  setRoomImage(still);
  // 2) الكاميرا الأمامية + المايك — دي اللي بتتبعت للطرف التاني
  await new Promise((r) => setTimeout(r, 320));
  S.outStream = await getOutgoing('user');
  if (!hasLiveVideo(S.outStream)) {
    // محاولة تانية بعد ما الكاميرا الخلفية اتقفلت خالص
    await new Promise((r) => setTimeout(r, 600));
    const again = await getOutgoing('user');
    if (again) S.outStream = again;
  }
  S.camOn = hasLiveVideo(S.outStream);
  S.micOn = hasLiveAudio(S.outStream);
}

function wireSelf() {
  const self = $('#self');
  if (hasLiveVideo(S.outStream)) {
    self.srcObject = S.outStream;
    self.classList.remove('hidden');
    self.play().catch(() => {});
  } else {
    self.classList.add('hidden');
  }
}

/* ============================ التوصيل ============================ */

// Open Relay (Metered) — سيرفر TURN مجاني بدون حساب، بيانات الدخول بتتولّد من السر الثابت
// TURN: الطريقة القديمة (Open Relay / Metered بالسر الثابت) اتأكد إنها ميتة —
// السيرفر مش بيرد على أي بورت خالص. فالـ TURN دلوقتي بييجي بس من إعدادات المستخدم.

function turnServers() {
  const list = Array.isArray(S.turnServers) ? [...S.turnServers] : [];
  try {
    const arr = JSON.parse(localStorage.getItem('tayf_ice') || '[]');
    if (Array.isArray(arr)) list.push(...arr);
  } catch (e) {}
  return list;
}

// كل حاجة في اتصال واحد: STUN دايمًا، وTURN لو المستخدم حطّه من الإعدادات.
// (الطريقة القديمة كانت بتعمل اتصال تاني لو الأول فشل — والاتنين كانوا بيتخانقوا على الغرفة)
function peerConfig() {
  const ice = [
    { urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] },
    { urls: 'stun:stun.cloudflare.com:3478' },
  ];
  const t = turnServers();
  if (t.length) ice.push(...t);
  return { iceServers: ice, iceCandidatePoolSize: 4 };
}

function normCode(raw) {
  return (raw || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
}

function randomCode() {
  const A = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let s = '';
  for (let i = 0; i < 4; i++) s += A[Math.floor(Math.random() * A.length)];
  return s;
}

function startPeer(role) {
  S.role = role;
  const id = `tayf-call-${S.code}-${role}`;
  const p = new Peer(id, { config: peerConfig(), debug: 0 });
  S.peer = p;

  p.on('open', () => {
    if (role === 'host') {
      status(`مستني الطرف التاني… الكود ${S.code}`);
      hint(`ابعت الكود ${S.code} للي هتكلمه`);
    } else {
      status('بنتصل…');
      dial();
    }
  });

  p.on('error', (err) => {
    const t = err && err.type;
    console.warn('peer error', t, err);
    if (t === 'unavailable-id' && role === 'host') {
      // لو إحنا متصلين خلاص، الكود اتحجز من جلسة قديمة — منقلبش المكالمة
      if (S.connected || S.call) return;
      try { p.destroy(); } catch (e) {}
      if (S.role === 'guest') { failRoomFull(); return; }
      startPeer('guest');
      return;
    }
    if (t === 'peer-unavailable') {
      if (S.connected) return;
      // ممكن الطرف التاني لسه بيفتح الكاميرا ومسجلش نفسه — بنحاول تاني قبل ما نقول مفيش حد
      if (dialAttempts < 12) {
        status(`بندوّر على الغرفة… ${dialAttempts}`);
        setTimeout(() => { if (!S.connected) dial(); }, 1500);
        return;
      }
      status('مفيش حد بالكود ده', 'err');
      showOverlay('مفيش حد في الغرفة', `مفيش حد داخل بكود «${S.code}» لحد دلوقتي. اتأكد إن اللي معاك كتب نفس الكود، أو استنى يكون دخل الأول.`, [
        { label: 'جرّب تاني', kind: 'primary', onClick: () => { hideOverlay(); dialAttempts = 0; if (S.role === 'guest') dial(); } },
        { label: 'رجوع', onClick: () => location.reload() },
      ]);
      return;
    }
    if (t === 'network' || t === 'server-error' || t === 'socket-error' || t === 'socket-closed') {
      status('سيرفر التوصيل مش متاح', 'err');
      showOverlay('سيرفر التوصيل مش متاح', 'السيرفر اللي بيجمع الطرفين مش رادّ دلوقتي. جرّب تاني بعد شوية، أو غيّر الشبكة (واي فاي/داتا).', [
        { label: 'جرّب تاني', kind: 'primary', onClick: () => location.reload() },
      ]);
      return;
    }
  });

  p.on('disconnected', () => {
    if (S.connected) return;
    try { p.reconnect(); } catch (e) {}
  });

  p.on('call', (call) => {
    if (S.call && S.call !== call && !S.connected) { try { S.call.close(); } catch (e) {} }
    S.remotePeerId = call.peer;
    call.answer(S.outStream || new MediaStream());
    wireCall(call);
  });

  p.on('connection', (conn) => wireData(conn));
}

let dialAttempts = 0;

function dial() {
  const hostId = `tayf-call-${S.code}-host`;
  if (!S.peer || S.peer.destroyed || S.connected) return;
  dialAttempts++;
  status(dialAttempts > 1 ? `بندوّر على الغرفة… ${dialAttempts}` : 'بنتصل…');
  try { if (S.call && !S.connected) { S.call.close(); } } catch (e) {}
  S.remotePeerId = hostId;
  try {
    const conn = S.peer.connect(hostId, { reliable: true, metadata: { name: S.name } });
    wireData(conn);
  } catch (e) {}
  let call = null;
  try { call = S.peer.call(hostId, S.outStream || new MediaStream()); } catch (e) { call = null; }
  if (call) wireCall(call);
  armWatchdog();
}

function failRoomFull() {
  showOverlay('الغرفة فيها اتنين', `كود «${S.code}» مستخدم بالفعل من طرفين. اعمل كود جديد أو استخدم كود تاني.`, [
    { label: 'رجوع', onClick: () => location.reload() },
  ]);
}

function wireData(conn) {
  S.dataConn = conn;
  conn.on('open', () => {
    send({ type: 'hello', name: S.name, mic: S.micOn, cam: S.camOn });
  });
  conn.on('data', (d) => {
    if (!d || typeof d !== 'object') return;
    if (d.type === 'hello') {
      S.remoteName = (d.name || 'الطرف التاني').slice(0, 24);
      $('#remoteName').textContent = S.remoteName;
      applyRemote(d);
    }
    if (d.type === 'state') applyRemote(d);
    if (d.type === 'bye') callDropped();
  });
}

function send(msg) {
  try { if (S.dataConn && S.dataConn.open) S.dataConn.send(msg); } catch (e) {}
}

function applyRemote(d) {
  S.remoteCamOn = d.cam !== false;
  S.remoteMicOn = d.mic !== false;
  const name = S.remoteName || 'الطرف التاني';
  if (!S.remoteCamOn) {
    personGroup.visible = false;
    personMat.map = null;
    personMat.color.set(0x0b1219);
    personMat.needsUpdate = true;
    $('#remoteName').textContent = `${name} — الكاميرا مقفولة`;
  } else if (!S.remoteHasVideo) {
    personGroup.visible = false;
    personMat.map = null;
    personMat.color.set(0x0b1219);
    personMat.needsUpdate = true;
    $('#remoteName').textContent = `${name} — مش باعت كاميرا`;
  } else {
    $('#remoteName').textContent = S.remoteMicOn ? name : `${name} — المايك مقفول`;
    personGroup.visible = true;
    if (remoteTex) { personMat.map = remoteTex; personMat.color.set(0xffffff); personMat.needsUpdate = true; }
  }
}

let remoteTex = null;

function bindRemote(stream) {
  const v = $('#remote');
  S.remoteHasVideo = stream.getVideoTracks().length > 0;
  v.srcObject = stream;
  playRemote();
  if (!S.remoteHasVideo) {
    // متصلين بس هو مش باعت صورة — منعرضش أوضة فاضية ونقول السبب
    $('#remoteName').textContent = `${S.remoteName || 'الطرف التاني'} — مش باعت كاميرا`;
    personGroup.visible = false;
    shadowMesh.visible = false;
    contactMesh.visible = false;
    hint('الطرف التاني متصل بس مش باعت كاميرا — قوله يفتح الكاميرا');
    return;
  }
  if (!remoteTex) {
    remoteTex = new THREE.VideoTexture(v);
    remoteTex.colorSpace = THREE.SRGBColorSpace;
    remoteTex.minFilter = THREE.LinearFilter;
    remoteTex.magFilter = THREE.LinearFilter;
    remoteTex.generateMipmaps = false;
    personMat.map = remoteTex;
    personMat.color.set(0xffffff);
    personMat.needsUpdate = true;
  }
  const upd = () => updatePersonSize();
  v.addEventListener('loadedmetadata', upd);
  v.addEventListener('resize', upd);
  v.addEventListener('playing', upd);
  upd();
  personGroup.visible = true;
  shadowMesh.visible = true;
  contactMesh.visible = true;
  // hello ممكن يكون وصل قبل الفيديو، فبنعيد تطبيق حالته عشان الاسم مايفضلش «مش باعت كاميرا»
  applyRemote({ cam: S.remoteCamOn, mic: S.remoteMicOn });

  // لو الصورة وقفت (iOS بيوقف الفيديو لو الصفحة اتصغرت أو الشاشة اتقفلت) — نرجّعها
  clearInterval(S.reviveTick);
  S.reviveTick = setInterval(() => {
    if (!S.connected) return;
    const el = $('#remote');
    if (el.paused && el.srcObject) el.play().catch(() => {});
  }, 2500);

  // القص: لو الموديل جاهز نستعمله، وإلا نرجع للكارت العادي
  initSeg().then((ok) => {
    if (ok) {
      cutUniformsReady();
      startSegLoop();
      hint('');
    } else {
      hint('القص مش متاح على المتصفح ده — الشخص بيظهر في إطار');
    }
  });
}

// تشغيل صوت/صورة الطرف التاني — آيفون بيمنع التشغيل بالصوت من غير لمسة،
// فلو اتزنقنا بنشغل الصورة بدون صوت ونطلب لمسة لتشغيل الصوت.
async function playRemote() {
  const v = $('#remote');
  v.muted = false;
  for (let i = 0; i < 2; i++) {
    try { await v.play(); return true; } catch (e) { await new Promise((r) => setTimeout(r, 160)); }
  }
  try { v.muted = true; await v.play(); } catch (e) { return false; }
  showAudioUnlock();
  return true;
}

function showAudioUnlock() {
  if ($('#unmute')) return;
  const b = document.createElement('button');
  b.id = 'unmute';
  b.textContent = 'دوس لتشغيل الصوت';
  b.onclick = async () => {
    const v = $('#remote');
    v.muted = false;
    try { await v.play(); } catch (e) {}
    b.remove();
  };
  document.body.appendChild(b);
}

// فتح عنصر الفيديو جوه نفس لمسة الدخول (شرط آيفون للتشغيل التلقائي بعدين)
function primeRemoteVideo() {
  try {
    const v = $('#remote');
    if (v.srcObject) return;
    S.primeStream = silentStream();
    v.srcObject = S.primeStream;
    v.muted = true;
    v.play().catch(() => {});
  } catch (e) {}
}

function cutUniformsReady() {
  personMesh.material = cutMat;
}

/* ---------- القص في المتصفح (MediaPipe selfie segmentation) ---------- */

let seg = null;
let segBusy = false;
let lastSeg = 0;
let segMaskImg = null;

async function initSeg() {
  if (seg) return true;
  if (S.segFailed) return false;
  try {
    const fileset = await FilesetResolver.forVisionTasks(BASE_DIR);
    for (const delegate of ['GPU', 'CPU']) {
      try {
        seg = await ImageSegmenter.createFromOptions(fileset, {
          baseOptions: { modelAssetPath: BASE_DIR + '/selfie_segmenter.tflite', delegate },
          runningMode: 'VIDEO',
          outputCategoryMask: false,
          outputConfidenceMasks: true,
        });
        S.segReady = true;
        console.log('segmentation ready:', delegate);
        return true;
      } catch (e) {
        console.warn('seg init failed', delegate, e && e.message);
      }
    }
  } catch (e) {
    console.warn('seg fileset failed', e && e.message);
  }
  S.segFailed = true;
  return false;
}

function composeCut(v) {
  const vw = v.videoWidth || 480, vh = v.videoHeight || 854;
  const cw = 480;
  const ch = Math.max(1, Math.round(cw * vh / vw));
  if (cutCanvas.width !== cw || cutCanvas.height !== ch) {
    cutCanvas.width = cw;
    cutCanvas.height = ch;
  }
  cutCtx.globalCompositeOperation = 'source-over';
  cutCtx.clearRect(0, 0, cw, ch);
  cutCtx.drawImage(v, 0, 0, cw, ch);
  cutCtx.globalCompositeOperation = 'destination-in';
  cutCtx.drawImage(segMaskCanvas, 0, 0, cw, ch);
  // تلاشي ناعم عند الأرض عشان مايبانش مقصوص بحدة
  cutCtx.globalCompositeOperation = 'destination-out';
  const g = cutCtx.createLinearGradient(0, ch * 0.93, 0, ch);
  g.addColorStop(0, 'rgba(0,0,0,0)');
  g.addColorStop(1, 'rgba(0,0,0,1)');
  cutCtx.fillStyle = g;
  cutCtx.fillRect(0, ch * 0.93, cw, ch * 0.07);
  cutCtx.globalCompositeOperation = 'source-over';
  cutTex.needsUpdate = true;
}

function computeBBox(f, w, h) {
  let x0 = w, x1 = -1, y0 = h, y1 = -1;
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      if (f[row + x] > 0.5) {
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      }
    }
  }
  if (x1 < 0) { S.bbox = null; updatePersonSize(); return; }
  const headBand = Math.max(2, Math.round((y1 - y0) * 0.12));
  const rowY = Math.min(h - 1, y0 + headBand);
  const cx = Math.round((x0 + x1) / 2);
  let l = cx, r = cx;
  const row = rowY * w;
  while (l > 0 && f[row + l - 1] > 0.4) l--;
  while (r < w - 1 && f[row + r + 1] > 0.4) r++;
  S.bbox = { x0: x0 / w, x1: x1 / w, y0: y0 / h, y1: y1 / h, headW: (r - l + 1) / w };
  updatePersonSize();
  if (!S.userLooked) framePerson();
}

function startSegLoop() {
  const step = () => {
    if (!S.connected) return;
    requestAnimationFrame(step);
    const now = performance.now();
    if (!seg || segBusy || now - lastSeg < 70) return;
    const v = $('#remote');
    if (!v.videoWidth) return;
    lastSeg = now;
    segBusy = true;
    try {
      seg.segmentForVideo(v, now, (result) => {
        try {
          const masks = result && result.confidenceMasks;
          if (masks && masks[0]) {
            const m = masks[0];
            const w = m.width, h = m.height;
            const f = m.getAsFloat32Array();
            if (segMaskCanvas.width !== w || segMaskCanvas.height !== h) {
              segMaskCanvas.width = w;
              segMaskCanvas.height = h;
              segMaskImg = null;
            }
            if (!segMaskImg) segMaskImg = segMaskCtx.createImageData(w, h);
            const d = segMaskImg.data;
            for (let i = 0, j = 0; i < f.length; i++, j += 4) {
              const a = f[i] > 0.6 ? 255 : Math.max(0, Math.min(255, (f[i] - 0.24) * 720));
              d[j] = 255; d[j + 1] = 255; d[j + 2] = 255; d[j + 3] = a;
            }
            segMaskCtx.putImageData(segMaskImg, 0, 0);
            composeCut(v);
            S.maskFrames = (S.maskFrames || 0) + 1;
            if (S.maskFrames % 10 === 1) computeBBox(f, w, h);
          }
          if (masks) masks.forEach((mm) => { try { mm.close(); } catch (e) {} });
        } finally {
          segBusy = false;
        }
      });
    } catch (e) {
      segBusy = false;
    }
  };
  requestAnimationFrame(step);
}

/* ---------- إضاءة الأوضة: ظل وتلوين حسب لون الضوء ---------- */

const lightCanvas = document.createElement('canvas');
lightCanvas.width = lightCanvas.height = 8;
const lightCtx = lightCanvas.getContext('2d', { willReadFrequently: true });

function sampleRoomLight() {
  const src = S.bgLive ? $('#bg') : S.roomImg;
  if (!src) return;
  try {
    if (S.bgLive && (!src.videoWidth || src.readyState < 2)) return;
    lightCtx.drawImage(src, 0, 0, 8, 8);
    const d = lightCtx.getImageData(0, 0, 8, 8).data;
    let r = 0, g = 0, b = 0;
    for (let i = 0; i < d.length; i += 4) { r += d[i]; g += d[i + 1]; b += d[i + 2]; }
    const n = d.length / 4;
    r /= n; g /= n; b /= n;
    const lum = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
    const norm = (v) => clamp(0.72 + 0.55 * (v / 255), 0.72, 1.05);
    cutMat.color.setRGB(norm(r), norm(g), norm(b));
    shadowMesh.material.opacity = clamp(0.35 + 0.55 * lum, 0.35, 0.85);
    contactMesh.material.opacity = clamp(0.55 + 0.4 * lum, 0.55, 0.9);
  } catch (e) {}
}
setInterval(sampleRoomLight, 1200);

function wireCall(call) {
  S.call = call;
  const pc = call.peerConnection;

  call.on('stream', (stream) => {
    bindRemote(stream);
    onConnected();
  });
  call.on('close', () => callDropped());

  if (pc) {
    pc.addEventListener('connectionstatechange', () => {
      const st = pc.connectionState;
      if (st === 'connected') {
        if (S.droppedShown) return;
        if (S.connected) { status('متصل', 'ok'); clearTimeout(dropTimer); }
        onConnected();
      }
      if (st === 'disconnected') { status('الاتصال ضعيف…'); armDrop(); }
      if (st === 'failed') iceTrouble(pc);
    });
  }
  armWatchdog();
}

let dropTimer = null;

function armDrop() {
  clearTimeout(dropTimer);
  dropTimer = setTimeout(() => {
    const pc = S.call && S.call.peerConnection;
    if (pc && pc.connectionState === 'connected') return;
    callDropped();
  }, 12000);
}

function callDropped() {
  if (!S.connected && S.droppedShown) return;
  S.droppedShown = true;
  S.connected = false;
  clearInterval(S.tick);
  clearInterval(S.reviveTick);
  clearTimeout(dropTimer);
  status('المكالمة اتقفلت', 'err');
  showOverlay('المكالمة اتقفلت', 'الطرف التاني خرج أو الشبكة قطعت.', [
    { label: 'أعد المحاولة', kind: 'primary', onClick: () => { hideOverlay(); S.droppedShown = false; retry(); } },
    { label: 'رجوع', onClick: () => location.reload() },
  ]);
}

// الاتصال بيفشل → محاولة إعادة واحدة (ICE restart) → وبعدها نشخّص ونقول السبب
async function iceTrouble(pc) {
  if (S.connected || S.failedShown) return;
  if (!S.iceRetried) {
    S.iceRetried = true;
    status('بنعيد المحاولة…');
    try { pc.restartIce(); } catch (e) {}
    setTimeout(() => { if (!S.connected) iceTroubleFinal(pc); }, 10000);
    return;
  }
  iceTroubleFinal(pc);
}

async function iceTroubleFinal(pc) {
  if (S.connected || S.failedShown) return;
  S.failedShown = true;
  const pair = pc ? await selectedPair(pc) : null;
  const relay = pair && (pair.local === 'relay' || pair.remote === 'relay');
  const hasTurn = turnServers().length > 0;
  status('الاتصال فشل', 'err');
  showOverlay(
    relay ? 'الاتصال فشل' : 'الشبكتين مش قادرين يتوصلوا',
    relay
      ? 'جرّبنا نمرر الصوت والصورة عن طريق سيرفر TURN وبرضه فشل. غالبًا الشبكة قافلة كل حاجة — جرّب شبكة تانية.'
      : (hasTurn
        ? 'الاتصال المباشر فشل ومعاه سيرفر TURN. جرّب شبكة تانية أو سيرفر TURN تاني.'
        : 'ده بيحصل لما الطرفين على شبكتين موبايل مختلفتين (NAT قافل). مفيش سيرفر TURN متظبط دلوقتي، وهو الحل الوحيد للحالة دي. جرّب الأول إن الاتنين على نفس الواي فاي.'),
    [
      { label: 'أعد المحاولة', kind: 'primary', onClick: () => { hideOverlay(); S.failedShown = false; S.iceRetried = false; retry(); } },
      { label: 'تشخيص', onClick: () => showDiag() },
      { label: 'ضيف سيرفر TURN', onClick: () => openTurn() },
      { label: 'رجوع', onClick: () => location.reload() },
    ]
  );
}

function armWatchdog() {
  clearTimeout(S.watchdog);
  S.watchdog = setTimeout(() => {
    if (S.connected) return;
    const pc = S.call && S.call.peerConnection;
    if (pc && pc.connectionState === 'failed') { iceTrouble(pc); return; }
    // شبكات الموبايل بتاخد وقت — مانستعجلش، بس نقول إننا لسه بنحاول
    status('الاتصال بياخد وقت…');
    setTimeout(() => { if (!S.connected && pc) iceTrouble(pc); }, 12000);
  }, 14000);
}

async function selectedPair(pc) {
  try {
    const stats = await pc.getStats();
    let pair = null;
    const cands = {};
    stats.forEach((r) => {
      if (r.type === 'candidate-pair' && (r.selected || r.state === 'succeeded')) pair = r;
      if (r.type === 'local-candidate' || r.type === 'remote-candidate') cands[r.id] = r;
    });
    if (!pair) return null;
    const l = cands[pair.localCandidateId] || {};
    const r = cands[pair.remoteCandidateId] || {};
    return { local: l.candidateType, remote: r.candidateType, protocol: l.protocol };
  } catch (e) { return null; }
}

function retry() {
  S.failedShown = false;
  S.iceRetried = false;
  S.connected = false;
  dialAttempts = 0;
  clearTimeout(S.watchdog);
  clearInterval(S.tick);
  clearInterval(S.reviveTick);
  $('#timer').textContent = '';
  try { if (S.call) S.call.close(); } catch (e) {}
  S.call = null;
  // لو الغرفة لسه مفتوحة، نعيد المحاولة على نفس الاتصال — منكسرش الغرفة
  if (S.peer && !S.peer.destroyed && S.peer.open) {
    if (S.role === 'guest') { dial(); } else { status(`مستني الطرف التاني… الكود ${S.code}`); armWatchdog(); }
    return;
  }
  try { if (S.peer) S.peer.destroy(); } catch (e) {}
  S.peer = null;
  setTimeout(() => startPeer(S.role || 'host'), 1200);
}

// تشخيص سريع: إيه اللي شغال وإيه اللي واقف — للصورة اللي هتبعتها لو حاجة فشلت
async function showDiag() {
  const v = $('#remote');
  const out = S.outStream;
  const pc = S.call && S.call.peerConnection;
  const ok = (b) => (b ? 'شغال' : 'واقف');
  const L = [];
  const iso = (x) => '\u2066' + x + '\u2069';
  const vt = out ? out.getVideoTracks()[0] : null;
  const at = out ? out.getAudioTracks()[0] : null;
  const vs = vt && vt.getSettings ? vt.getSettings() : {};
  L.push(`كاميرتك: ${vt ? `${iso((vs.width || '?') + '×' + (vs.height || '?'))} — ${ok(vt.readyState === 'live' && vt.enabled)}` : 'مفيش كاميرا'}`);
  L.push(`المايك: ${at ? ok(at.readyState === 'live' && at.enabled) : 'مفيش'}`);
  L.push(`الطرف التاني: ${S.remoteHasVideo ? `صورة ${iso(v.videoWidth + '×' + v.videoHeight)} — ${v.paused ? 'واقفة' : 'شغالة'}` : 'مش باعت صورة'}`);
  if (pc) {
    L.push(`الاتصال: ${iso(pc.connectionState + ' / ' + pc.iceConnectionState)}`);
    const pair = await selectedPair(pc);
    if (pair) L.push(`الطريق: ${iso(pair.local + ' → ' + pair.remote + ' (' + pair.protocol + ')')}`);
    let rx = 0;
    try {
      const stats = await pc.getStats();
      stats.forEach((r) => { if (r.type === 'inbound-rtp' && r.kind === 'video') rx = r.bytesReceived || 0; });
    } catch (e) {}
    L.push(`فيديو وصل: ${iso((rx / 1048576).toFixed(2) + ' ميجا')}`);
  } else {
    L.push('مفيش اتصال لسه');
  }
  L.push(`الخلفية: ${S.bgLive ? 'كاميرا حية' : (S.roomImg ? 'صورة' : 'رسمة')}`);
  L.push(`الكود: ${iso(S.code || '-')} — الدور: ${iso(S.role || '-')}`);
  showOverlay('تشخيص', L.join('\n'), [
    { label: 'تمام', kind: 'primary', onClick: () => hideOverlay() },
  ]);
}

function openTurn() {
  showOverlay('سيرفر TURN (اختياري)', 'لو معاك سيرفر TURN (مثلًا من مزوّد مجاني أو سيرفرك)، حطّ بياناته هنا. البيانات بتتحفظ على الجهاز ده بس.', [
    { input: 'turn:host:port', key: 'url', value: (JSON.parse(localStorage.getItem('tayf_ice') || '[]')[0] || {}).urls || '' },
    { input: 'username', key: 'user' },
    { input: 'credential', key: 'pass' },
    {
      label: 'احفظ وأعد المحاولة', kind: 'primary', onClick: () => {
        const vals = {};
        document.querySelectorAll('#ovActions input').forEach((i) => { vals[i.dataset.key] = i.value.trim(); });
        if (!vals.url) { localStorage.removeItem('tayf_ice'); }
        else {
          const entry = { urls: vals.url };
          if (vals.user) entry.username = vals.user;
          if (vals.pass) entry.credential = vals.pass;
          localStorage.setItem('tayf_ice', JSON.stringify([entry]));
        }
        location.reload();
      }
    },
    { label: 'إلغاء', onClick: () => { hideOverlay(); } },
  ]);
}

function silentStream() {
  try {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return new MediaStream();
    const ctx = new AC();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    gain.gain.value = 0.00001;
    const dest = ctx.createMediaStreamDestination();
    osc.connect(gain);
    gain.connect(dest);
    osc.start();
    return dest.stream;
  } catch (e) {
    return new MediaStream();
  }
}

async function keepAwake() {
  try {
    if ('wakeLock' in navigator) S.wakeLock = await navigator.wakeLock.request('screen');
  } catch (e) {}
}

function framePerson() {  const h = PERSON_H * S.scale;
  const centerY = BASE_Y + h / 2;
  const dist = Math.max(0.8, Math.abs(personGroup.position.z));
  pitchT = clamp(-Math.atan2(camera.position.y - centerY, dist), -1.0, 1.0);
  yawT = Math.atan2(-personGroup.position.x, dist) * 0;
}

function onConnected() {
  if (S.connected || S.droppedShown) return;
  S.connected = true;
  S.failedShown = false;
  S.autoRetried = false;
  S.droppedShown = false;
  S.iceRetried = false;
  dialAttempts = 0;
  clearTimeout(dropTimer);
  clearTimeout(S.watchdog);
  status('متصل', 'ok');
  hint('');
  hideOverlay();
  if (S.remoteHasVideo) {
    personGroup.visible = true;
    shadowMesh.visible = true;
    framePerson();
  }
  keepAwake();
  if (!S.startedAt) S.startedAt = Date.now();
  clearInterval(S.tick);
  S.tick = setInterval(() => {
    const s = Math.floor((Date.now() - S.startedAt) / 1000);
    $('#timer').textContent = `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
  }, 500);
}

/* ============================ أزرار المكالمة ============================ */

function setMic(on) {
  S.micOn = on;
  if (S.outStream) S.outStream.getAudioTracks().forEach((t) => { t.enabled = on; });
  if (on && !hasLiveAudio(S.outStream)) { hint('مفيش مايك شغال على الجهاز ده'); return; }
  $('#btnMic').setAttribute('aria-pressed', on ? 'true' : 'false');
  $('#btnMic').querySelector('span').textContent = on ? 'المايك' : 'مكتوم';
  send({ type: 'state', mic: on, cam: S.camOn });
}

function setCam(on) {
  if (on && !hasLiveVideo(S.outStream)) { hint('مفيش كاميرا شغالة — اقفل الصفحة وافتحها تاني أو دوس «تشخيص»'); return; }
  S.camOn = on;
  if (S.outStream) S.outStream.getVideoTracks().forEach((t) => { t.enabled = on; });
  $('#btnCam').setAttribute('aria-pressed', on ? 'true' : 'false');
  $('#btnCam').querySelector('span').textContent = on ? 'الكاميرا' : 'مقفولة';
  send({ type: 'state', mic: S.micOn, cam: on });
}

async function replaceOutgoing(facing) {
  const prevFacing = S.facing;
  const old = S.outStream;
  // iOS/أندرويد: لازم نقفل الكاميرا الحالية الأول قبل ما نفتح التانية
  if (old) old.getVideoTracks().forEach((t) => { try { t.stop(); } catch (e) {} });
  await new Promise((r) => setTimeout(r, 320));

  const wanted = {
    audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    video: { facingMode: facing, width: { ideal: 960 }, height: { ideal: 1280 }, frameRate: { ideal: 24 } },
  };

  let next = null;
  try { next = await gum(wanted); } catch (e) { next = null; }
  if (!next) {
    // نرجّع الكاميرا القديمة بدل ما الشاشة تفضل سودة
    try {
      next = await gum({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
        video: { facingMode: prevFacing, width: { ideal: 960 }, height: { ideal: 1280 } },
      });
    } catch (e2) { next = null; }
    hint('الكاميرا دي مش متاحة على الجهاز');
  } else {
    S.facing = facing;
  }
  if (!next) return false;

  const newVideo = next.getVideoTracks()[0];
  const newAudio = next.getAudioTracks()[0];

  if (S.call && S.call.peerConnection) {
    const pc = S.call.peerConnection;
    for (const sender of pc.getSenders()) {
      const kind = sender.track && sender.track.kind;
      if (kind === 'video' && newVideo) await sender.replaceTrack(newVideo);
      if (kind === 'audio' && newAudio) await sender.replaceTrack(newAudio);
    }
  }
  S.outStream = next;
  wireSelf();
  setCam(S.camOn);
  setMic(S.micOn);

  if (S.facing === 'environment') {
    $('#bg').srcObject = next;
    $('#bg').style.display = '';
    $('#bgfallback').style.display = 'none';
    S.bgLive = true;
    hint('بتبعت الأوضة — الشخص التاني بيشوف أوضتك');
  } else if (S.bgLive) {
    S.bgLive = false;
    $('#bg').srcObject = null;
    $('#bg').style.display = 'none';
    $('#bgfallback').style.display = 'block';
  }
  return true;
}

async function retakeRoom() {
  const wasOn = S.camOn;
  if (wasOn) setCam(false);
  if (S.outStream) S.outStream.getVideoTracks().forEach((t) => { try { t.stop(); } catch (e) {} });
  await new Promise((r) => setTimeout(r, 420));
  let rear = null;
  try {
    rear = await gum({ video: { facingMode: 'environment', width: { ideal: 1280 }, height: { ideal: 720 } }, audio: false }, 9000);
  } catch (e) { rear = null; }
  if (!rear) {
    hint('الكاميرا الخلفية مش متاحة');
    await replaceOutgoing(S.facing);
    if (wasOn) setCam(true);
    return;
  }
  const still = await grabStill(rear);
  setRoomImage(still);
  await replaceOutgoing(S.facing);
  if (wasOn) setCam(true);
}

function endCall() {
  send({ type: 'bye' });
  setTimeout(closeAll, 150);
}

function closeAll() {
  clearInterval(S.tick);
  clearTimeout(S.watchdog);
  try { if (S.call) S.call.close(); } catch (e) {}
  try { if (S.dataConn) S.dataConn.close(); } catch (e) {}
  try { if (S.peer) S.peer.destroy(); } catch (e) {}
  stopStream(S.outStream);
  try { if ($('#bg').srcObject) stopStream($('#bg').srcObject); } catch (e) {}
  location.reload();
}

$('#btnMic').onclick = () => setMic(!S.micOn);
$('#btnCam').onclick = () => setCam(!S.camOn);
$('#btnFlip').onclick = () => replaceOutgoing(S.facing === 'user' ? 'environment' : 'user');
$('#btnRoom').onclick = () => retakeRoom();
$('#btnEnd').onclick = () => endCall();
$('#btnDiag').onclick = () => showDiag();

/* ============================ الدخول ============================ */

async function join() {
  if (S.joining) return;
  const name = ($('#inName').value || '').trim() || 'ضيف';
  const code = normCode($('#inCode').value);
  if (code.length < 3) {
    $('#inCode').focus();
    $('#inCode').style.borderColor = 'rgba(255,95,95,.7)';
    return;
  }
  S.joining = true;
  S.name = name.slice(0, 24);
  S.code = code;

  // إذن الجايرو والكاميرا لازم يتطلبوا جوه نفس اللمسة (شرط iOS)
  const gyroP = requestGyro();
  primeRemoteVideo();
  const mediaP = startMedia();

  $('#landing').classList.add('hidden');
  $('#hud').classList.remove('hidden');
  $('#controls').classList.remove('hidden');
  status('بنجهز الكاميرا…');

  await mediaP;
  wireSelf();
  await gyroP;
  S.turnServers = turnServers();

  if (!S.outStream) S.outStream = silentStream();

  // مانخشش المكالمة من غير صورة من غير ما نعرف السبب
  while (!hasLiveVideo(S.outStream)) {
    const choice = await askNoCamera();
    if (choice === 'audio') {
      S.camOn = false;
      hint('المكالمة بالصوت بس — الطرف التاني مش هيشوفك');
      break;
    }
    if (choice === 'cancel') {
      S.joining = false;
      $('#landing').classList.remove('hidden');
      $('#hud').classList.add('hidden');
      $('#controls').classList.add('hidden');
      return;
    }
    hint('بنجرب الكاميرا تاني…');
    const again = await getOutgoing('user');
    if (again) S.outStream = again;
    wireSelf();
  }
  S.camOn = hasLiveVideo(S.outStream);
  S.micOn = hasLiveAudio(S.outStream);
  startPeer('host');
}

// شاشة «الكاميرا مش شغالة» — بترجع: retry | audio | cancel
function askNoCamera() {
  return new Promise((resolve) => {
    const why = !navigator.mediaDevices
      ? 'المتصفح ده مش بيدعم الكاميرا، أو الصفحة مش مفتوحة على HTTPS.'
      : 'المتصفح رفض فتح الكاميرا. غالبًا الإذن مقفول للصفحة دي، أو كاميرا تانية شغالة في تطبيق تاني.';
    showOverlay('الكاميرا مش شغالة', why, [
      { label: 'جرّب الكاميرا تاني', kind: 'primary', onClick: () => { hideOverlay(); resolve('retry'); } },
      { label: 'ادخل بالصوت بس', onClick: () => { hideOverlay(); resolve('audio'); } },
      { label: 'رجوع', onClick: () => { hideOverlay(); resolve('cancel'); } },
    ]);
  });
}

$('#btnJoin').onclick = join;
$('#btnNew').onclick = () => {
  $('#inCode').value = randomCode();
  $('#inCode').style.borderColor = '';
};
$('#inCode').addEventListener('input', (e) => { e.target.value = normCode(e.target.value); });
$('#inCode').addEventListener('keydown', (e) => { if (e.key === 'Enter') join(); });

// لينك جاهز: ?code=AR7&name=سامي  |  ?auto=1 يدخل لوحده (للاختبار)
const params = new URLSearchParams(location.search);
if (params.get('code')) $('#inCode').value = normCode(params.get('code'));
if (params.get('name')) $('#inName').value = params.get('name');
if (!params.get('code')) $('#inCode').value = '';

window.addEventListener('pagehide', () => {
  send({ type: 'bye' });
  try { if (S.peer) S.peer.destroy(); } catch (e) {}
});

if (params.get('auto') === '1') {
  setTimeout(() => { if (params.get('name')) $('#inName').value = params.get('name'); join(); }, 200);
}

// للتشخيص من برّه (اختبار آلي)
window.__tayf = {
  state: S,
  pair: () => (S.call && S.call.peerConnection ? selectedPair(S.call.peerConnection) : null),
  person: () => personGroup.position.toArray(),
  personVisible: () => personGroup.visible,
  hasTexture: () => !!personMat.map,
  dbg: () => ({
    mat: personMesh.material.type,
    vis: personGroup.visible,
    scale: personMesh.scale.toArray(),
    pos: personMesh.position.toArray(),
    cutSize: [cutCanvas.width, cutCanvas.height],
    maskSize: [segMaskCanvas.width, segMaskCanvas.height],
    maskPx: Array.from(segMaskCtx.getImageData(Math.floor(segMaskCanvas.width/2), Math.floor(segMaskCanvas.height/2), 1, 1).data),
    segReady: S.segReady,
    frames: S.maskFrames,
  }),
};
