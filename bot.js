// Puan Tanımlama Botu v4 — Shell Çevir Kazan avcısı
// Saf Node.js. Her yeni girişte TAZE cihaz kimliği (yeni cihaz = yeni çark hakkı hipotezi).
const https = require("https");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const BOT_TOKEN = process.env.BOT_TOKEN;
const STATE_FILE = path.join(__dirname, "botstate.json");
const API = "https://shellmobileapi.extra360connect.com/api/";
const COUNTRY_ID = "eb09e594-b301-ec11-a85d-000d3a229408";
const DEVICE_TYPE = 1;

let state = { owner: null, users: {}, minWorth: 1000 };
try { state = JSON.parse(fs.readFileSync(STATE_FILE, "utf8")); } catch {}
if (!state.users) state.users = {};
function save() {
  let disk = {};
  try { disk = JSON.parse(fs.readFileSync(STATE_FILE, "utf8")); } catch {}
  disk.owner = state.owner;
  disk.minWorth = state.minWorth;
  disk.lastPhone = state.lastPhone;
  disk.users = { ...(disk.users || {}), ...state.users };
  fs.writeFileSync(STATE_FILE, JSON.stringify(disk, null, 2));
}
function uuid() { return crypto.randomUUID(); }
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function httpJson(url, body, headers = {}) {
  return new Promise((resolve) => {
    const data = body ? JSON.stringify(body) : null;
    const req = https.request(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        "User-Agent": "okhttp/4.12.0",
        ...(data ? { "Content-Length": Buffer.byteLength(data) } : {}),
        ...headers,
      },
    }, (res) => {
      let buf = "";
      res.on("data", (c) => (buf += c));
      res.on("end", () => {
        let json = null;
        try { json = JSON.parse(buf); } catch {}
        resolve({ status: res.statusCode, json, raw: buf.slice(0, 300) });
      });
    });
    req.on("error", (e) => resolve({ status: 0, json: null, raw: String((e && e.message) || e) }));
    req.setTimeout(25000, () => req.destroy(new Error("timeout")));
    if (data) req.write(data);
    req.end();
  });
}

async function api(p, body, token) {
  const headers = token ? { Authorization: "Bearer " + token } : {};
  return httpJson(API + p, body, headers);
}

async function tg(method, params) {
  const data = JSON.stringify(params);
  return new Promise((resolve) => {
    const req = https.request(`https://api.telegram.org/bot${BOT_TOKEN}/${method}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data) },
    }, (res) => {
      let b = ""; res.on("data", (c) => (b += c)); res.on("end", () => { try { resolve(JSON.parse(b)); } catch { resolve(null); } });
    });
    req.on("error", () => resolve(null));
    req.write(data); req.end();
  });
}
async function send(chatId, text) { await tg("sendMessage", { chat_id: chatId, text }); }

async function ensureDevice(deviceId) {
  const r = await api("Device/CreateOrUpdateDevice", { DeviceType: DEVICE_TYPE, DeviceID: deviceId });
  return r?.json?.response?.data?.deviceID || deviceId;
}

async function sendOtp(phone) {
  const deviceId = await ensureDevice(uuid());
  const r = await api("Login/SendLoginOTP", { MobilePhoneNumber: phone, MobilePhoneCountryID: COUNTRY_ID, DeviceID: deviceId });
  if (!r.json?.result?.isSuccess) throw new Error(r.json?.result?.errorMessage || "OTP gonderilemedi");
  return { otpData: r.json.response.data.otpData, deviceId };
}

async function login(phone, otp, otpData, deviceId) {
  const r = await api("Login/Login", { OTPData: otpData, DeviceID: deviceId, MobilePhoneNumber: phone, MobilePhoneCountryID: COUNTRY_ID, OTP: otp });
  if (!r.json?.result?.isSuccess) throw new Error(r.json?.result?.errorMessage || "Giris basarisiz");
  const authValue = r.json.response.data.authValue;
  const customerId = r.json.response.data.customer.id;
  const t = await api("Token/GetToken", { AuthValue: authValue, DeviceID: deviceId, CustomerID: customerId });
  if (!t.json?.result?.isSuccess) throw new Error(t.json?.result?.errorMessage || "Token alinamadi");
  return { customerId, token: t.json.response.data.accessToken, refreshToken: t.json.response.data.refreshToken, deviceId };
}

async function refreshToken(sess) {
  const r = await api("Token/GetRefreshToken", { DeviceID: sess.deviceId, CustomerID: sess.customerId, RefreshToken: sess.refreshToken });
  if (!r.json?.result?.isSuccess) throw new Error("refresh: " + (r.json?.result?.errorMessage || r.raw || "bos cevap"));
  sess.token = r.json.response.data.accessToken;
  sess.refreshToken = r.json.response.data.refreshToken;
  save();
}

async function callWithRetry(sess, p, body) {
  let lastErr = null;
  for (let a = 0; a < 4; a++) {
    const r = await api(p, body, sess.token);
    if (r.json?.result?.isSuccess) return r.json.response;
    if (r.json?.result) {
      const msg = r.json.result.errorMessage || "";
      if (msg.includes("(SA10)") || /token/i.test(msg)) { try { await refreshToken(sess); } catch (e) { lastErr = e; } continue; }
      throw new Error(msg || "API hata");
    }
    lastErr = new Error("bos cevap status=" + r.status);
    if (a === 0) { try { await refreshToken(sess); } catch {} }
    await sleep(800);
  }
  throw lastErr || new Error("API yanit vermedi");
}

async function getGame(sess) {
  return (await callWithRetry(sess, "Gamification/GetGamification", { DeviceID: sess.deviceId, CustomerID: sess.customerId, GamificationType: 1 })).data;
}
async function claimAward(sess, awardId) {
  await callWithRetry(sess, "Gamification/ClaimGameAward", { DeviceID: sess.deviceId, CustomerID: sess.customerId, CustomerAwardID: awardId });
  return true;
}
async function getPoints(sess) {
  const resp = await callWithRetry(sess, "CustomerPoint/GetCustomerPoint", { DeviceID: sess.deviceId, CustomerID: sess.customerId });
  const p = resp?.data?.point;
  return p ? { point: p.point, worth: p.worth } : null;
}

const stopHunt = {};
async function hunt(phone, chatId, minWorth, onUpdate) {
  const sess = state.users[phone];
  const dist = {};
  const start = Date.now();
  for (let i = 1; i <= 6000; i++) {
    if (stopHunt[phone]) { delete stopHunt[phone]; return { ok: false, stopped: true, tries: i, dist, seconds: Math.round((Date.now() - start) / 1000) }; }
    const d = await getGame(sess);
    const won = (d.awardList || []).find((a) => a.isWon);
    if (won) {
      dist[won.name] = (dist[won.name] || 0) + 1;
      const worth = parseInt(won.name.replace(/[^\d]/g, ""), 10) || 0;
      if (worth >= minWorth) {
        let claimErr = null;
        try {
          await claimAward(sess, won.id);
        } catch (e) { claimErr = e.message; }
        const pts = await getPoints(sess).catch(() => null);
        try { fs.writeFileSync(path.join(__dirname, "dist_" + phone + ".json"), JSON.stringify({ hit: won.name, tries: i, dist, claimErr, points: pts }, null, 2)); } catch {}
        return { ok: true, name: won.name, tries: i, dist, seconds: Math.round((Date.now() - start) / 1000), points: pts, claimErr };
      }
    }
    if (i % 400 === 0 && onUpdate) await onUpdate(i, dist);
    await sleep(150);
  }
  // dagilimi diske de kaydet (telegram mesaji kaybolursa diye)
  try { fs.writeFileSync(path.join(__dirname, "dist_" + phone + ".json"), JSON.stringify({ tries: 6000, dist, seconds: Math.round((Date.now() - start) / 1000) }, null, 2)); } catch {}
  return { ok: false, tries: 6000, dist, seconds: Math.round((Date.now() - start) / 1000) };
}

const conv = {};

async function onMessage(msg) {
  const chatId = msg.chat.id;
  const text = (msg.text || "").trim();
  if (!text) return;

  if (!state.owner) { state.owner = chatId; save(); }
  if (state.owner !== chatId) { await send(chatId, "Bu bot ozeldir."); return; }

  if (text === "/start" || text === "/help") {
    await send(chatId, "Puan Tanımlama Botu 🎯\n\n1) Telefon numarası yaz (örn: 5312058031)\n2) SMS kodunu yaz\n3) Bot hedef puanı avlar ve hesabına tanımlar\n\nKomutlar:\n/hedef500\n/hedef1000\n/points\n/durum\n/durdur\n/list");
    return;
  }
  if (text === "/hedef500") { state.minWorth = 500; save(); await send(chatId, "Hedef 500 TL."); return; }
  if (text === "/hedef1000") { state.minWorth = 1000; save(); await send(chatId, "Hedef 1000 TL."); return; }
  if (text === "/list") {
    const lines = Object.keys(state.users).map((p) => p);
    await send(chatId, "Kayıtlı hesaplar:\n" + (lines.join("\n") || "(yok)"));
    return;
  }
  if (text === "/durum") {
    const phone = state.lastPhone || Object.keys(state.users)[0];
    if (!phone || !state.users[phone]) { await send(chatId, "Önce giriş yap: numaranı yaz."); return; }
    try {
      const d = await getGame(state.users[phone]);
      const won = (d.awardList || []).find((a) => a.isWon);
      await send(chatId, `[${phone}] hak=${d.totalRemainingPlayCount} oynanan=${d.totalPlayCount}` + (won ? `\nşu an çekilen: ${won.name} (${won.id})` : ""));
    } catch (e) { await send(chatId, "Hata: " + e.message); }
    return;
  }
  if (text === "/points") {
    const phone = state.lastPhone || Object.keys(state.users)[0];
    if (!phone || !state.users[phone]) { await send(chatId, "Önce giriş yap: numaranı yaz."); return; }
    try {
      const p = await getPoints(state.users[phone]);
      await send(chatId, `[${phone}] Bakiye: ${p ? p.point + " puan = " + p.worth + " TL" : "bilinmiyor"}`);
    } catch (e) { await send(chatId, "Hata: " + e.message); }
    return;
  }
  if (text === "/durdur") {
    let found = false;
    for (const p of Object.keys(state.users)) {
      if (stopHunt[p]) continue;
      stopHunt[p] = true; found = true;
    }
    await send(chatId, found ? "Durdurma işareti koydum, birkaç saniye içinde duracak." : "Aktif av yok.");
    return;
  }

  const digits = text.replace(/\D/g, "");
  let c = conv[chatId] || (conv[chatId] = { step: "phone" });

  // Numara formatı her aşamada yeni oturum başlatır (OTP beklerken hariç)
  if (digits.length === 10 && digits.startsWith("5") && c.step !== "otp") {
    c.step = "phone";
  }

  if (c.step === "phone") {
    const phone = digits;
    if (phone.length !== 10 || !phone.startsWith("5")) { await send(chatId, "Geçerli GSM numarası yaz (örn: 5312058031)"); return; }
    await send(chatId, "SMS gönderiliyor...");
    try {
      const otpRes = await sendOtp(phone);
      conv[chatId] = { step: "otp", phone, otpData: otpRes.otpData, deviceId: otpRes.deviceId };
      state.lastPhone = phone; save();
      await send(chatId, "📱 Kod telefonuna gitti. Kodu yaz (2-3 dk içinde).");
    } catch (e) {
      conv[chatId] = { step: "phone" };
      await send(chatId, "Hata: " + e.message + "\n(Hesap yoksa önce uygulamada kayıt ol)");
    }
    return;
  }

  if (c.step === "otp") {
    const otp = digits;
    try {
      state.users[c.phone] = await login(c.phone, otp, c.otpData, c.deviceId);
      save();
      delete conv[chatId];
      const minWorth = state.minWorth || 1000;
      // durum raporu: hak var mi?
      const d = await getGame(state.users[c.phone]);
      const won = (d.awardList || []).find((a) => a.isWon);
      // Hesap harcanmis mi? (oynanan=1 ve cekili yok = av anlamsiz)
      if (d.totalRemainingPlayCount === 0 && !won) {
        delete conv[chatId];
        await send(chatId, `⚠️ Bu hesabın çark hakkı sunucuda harcanmış (oynanan=1, çekiliş yok).\nMuhtemelen uygulamada Çevir Kazan ekranı açıldı.\n➡️ Bu hesapta av anlamsız — taze kayıt (çark ekranı hiç açılmamış numara) gerekli.`);
        return;
      }
      const stateMsg = `🎮 Durum: hak=${d.totalRemainingPlayCount} oynanan=${d.totalPlayCount}` + (won ? ` | şu an çekilen: ${won.name}` : "");
      const warn = d.totalRemainingPlayCount === 0 ? "\n⚠️ Not: hak=0 görünüyor — Shell kural değiştirmiş olabilir. Yine de 1000 kovalanıyor, çekilişler devam ediyor." : "";
      await send(chatId, `✅ Giriş başarılı (yeni cihaz: ${c.deviceId.slice(0, 8)})!\n${stateMsg}${warn}\n\n🎯 Av başlıyor (hedef ${minWorth} TL).`);
      hunt(c.phone, chatId, minWorth, async (i, dist) => {
        const s = Object.entries(dist).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k}: ${v}`).join("\n");
        await send(chatId, `⏳ ${i} deneme...\n${s}`);
      }).then(async (r) => {
        const s = Object.entries(r.dist).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k}: ${v}`).join("\n");
        if (r.stopped) await send(chatId, `⏹ Av durduruldu (${r.tries} deneme, puan tanımlanmadı).`);
        else if (r.ok) await send(chatId, `🎉 ${r.name} yakalandı!\nDeneme: ${r.tries} | Süre: ${r.seconds} sn\n✅ Puan hesabına tanımlandı.${r.claimErr ? "\n⚠️ Claim uyarısı: " + r.claimErr : ""}\n💰 Bakiye: ${r.points ? r.points.point + " puan = " + r.points.worth + " TL" : "?"}\n\nDağılım:\n${s}`);
        else await send(chatId, `⏹ 6000 denemede hedef bulunamadı.\n${s}`);
      }).catch(async (e) => { await send(chatId, "Av hatası: " + e.message); });
    } catch (e) {
      conv[chatId] = { step: "phone" };
      await send(chatId, "Kod hatalı/süresi geçti: " + e.message + "\nYeni kod için numaranı tekrar yaz.");
    }
    return;
  }

  await send(chatId, "Numara yazarak başla, ya da /help.");
}

let offset = 0;
async function poll() {
  try {
    const data = JSON.stringify({ offset, timeout: 25 });
    const res = await new Promise((resolve) => {
      const req = https.request(`https://api.telegram.org/bot${BOT_TOKEN}/getUpdates`, {
        method: "POST", headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data) },
      }, (r) => { let b = ""; r.on("data", (c) => (b += c)); r.on("end", () => { try { resolve(JSON.parse(b)); } catch { resolve(null); } }); });
      req.on("error", () => resolve(null));
      req.write(data); req.end();
    });
    if (res?.ok) {
      for (const u of res.result || []) {
        offset = u.update_id + 1;
        if (u.message) onMessage(u.message).catch((e) => console.error("onMessage err:", e.message));
      }
    }
  } catch (e) { console.error("poll err", e.message); }
  setTimeout(poll, 500);
}

// ---------- CI modu (GitHub Actions): tek pas — mesajlari isle, cik ----------
const CI = process.env.CI_MODE === "1";

async function tgGetUpdates(timeoutSec, offset) {
  const data = JSON.stringify({ offset, timeout: timeoutSec });
  return new Promise((resolve) => {
    const req = https.request(`https://api.telegram.org/bot${BOT_TOKEN}/getUpdates`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data) },
    }, (res) => {
      let b = ""; res.on("data", (c) => (b += c)); res.on("end", () => { try { resolve(JSON.parse(b)); } catch { resolve(null); } });
    });
    req.on("error", () => resolve(null));
    req.write(data); req.end();
  });
}

async function ciWaitForCode(chatId, maxMs) {
  const t0 = Date.now();
  let offset = state.tgCodeOffset || 0;
  while (Date.now() - t0 < maxMs) {
    const res = await tgGetUpdates(3, offset);
    if (res?.ok) {
      for (const u of res.result || []) {
        offset = u.update_id + 1;
        state.tgCodeOffset = offset;
        if (u.message && u.message.chat.id === chatId && u.message.text) {
          const d = u.message.text.replace(/\D/g, "");
          if (d.length >= 4 && d.length <= 8) return d;
        }
      }
    } else { await sleep(2000); }
  }
  return null;
}

async function ciRun() {
  let offset = state.tgOffset || 0;
  const res = await tgGetUpdates(1, offset);
  let msg = null;
  if (res?.ok) {
    for (const u of res.result || []) {
      offset = u.update_id + 1;
      if (u.message && u.message.text) msg = u.message;
    }
  }
  state.tgOffset = offset;

  if (!msg) { save(); return; }
  const chatId = msg.chat.id;
  const text = (msg.text || "").trim();
  if (!text) { save(); return; }
  if (!state.owner) { state.owner = chatId; save(); }
  if (state.owner !== chatId) { save(); return; }

  const digits = text.replace(/\D/g, "");

  if (text === "/start" || text === "/help") { await send(chatId, "Puan Tanımlama Botu (cloud) 🎯\nNumara yaz → SMS kodunu yaz → 1000 TL avlanır."); save(); return; }
  if (text === "/points") {
    const phone = state.lastPhone;
    if (!phone || !state.users[phone]) { await send(chatId, "Önce giriş yap."); save(); return; }
    try {
      const p = await getPoints(state.users[phone]);
      await send(chatId, `[${phone}] Bakiye: ${p ? p.point + " puan = " + p.worth + " TL" : "bilinmiyor"}`);
    } catch (e) { await send(chatId, "Hata: " + e.message); }
    save(); return;
  }
  if (text === "/durum") {
    const phone = state.lastPhone;
    if (!phone || !state.users[phone]) { await send(chatId, "Önce giriş yap."); save(); return; }
    try {
      const d = await getGame(state.users[phone]);
      const won = (d.awardList || []).find((a) => a.isWon);
      await send(chatId, `[${phone}] hak=${d.totalRemainingPlayCount} oynanan=${d.totalPlayCount}` + (won ? ` | çekilen: ${won.name}` : ""));
    } catch (e) { await send(chatId, "Hata: " + e.message); }
    save(); return;
  }
  if (text.startsWith("/hedef")) {
    const w = parseInt(text.replace(/\D/g, ""), 10);
    if (w === 500 || w === 1000) { state.minWorth = w; await send(chatId, `Hedef ${w} TL.`); }
    save(); return;
  }

  // Sadece numara isle; baska mesajlar pasifte bir sey yapmaz
  if (!(digits.length === 10 && digits.startsWith("5"))) { save(); return; }

  // Yeni numara = bot yeniden aktif
  state.inactive = false;
  const phone = digits;
  await send(chatId, "SMS gönderiliyor...");
  let otpRes;
  try {
    otpRes = await sendOtp(phone);
  } catch (e) {
    state.inactive = true;
    await send(chatId, "❌ Numara hatalı ya da kayıt yok: " + e.message + "\nBot pasifte. Yeni numara yazınca aktif olur.");
    save(); return;
  }
  await send(chatId, "📱 Kod telefonuna gitti. Kod bekleniyor (4 dk)...");
  const code = await ciWaitForCode(chatId, 240000);
  if (!code) {
    state.inactive = true;
    await send(chatId, "⌛ Kod gelmedi — bot pasifte. Yeni numara yazınca aktif olur.");
    save(); return;
  }
  let sess;
  try {
    sess = await login(phone, code, otpRes.otpData, otpRes.deviceId);
  } catch (e) {
    state.inactive = true;
    await send(chatId, "❌ Giriş başarısız: " + e.message + "\nBot pasifte. Yeni numara yazınca aktif olur.");
    save(); return;
  }
  state.users[phone] = sess;
  state.lastPhone = phone;
  await send(chatId, "✅ Giriş başarılı! Durum kontrol ediliyor...");

  let d;
  try { d = await getGame(sess); } catch (e) {
    state.inactive = true;
    await send(chatId, "❌ Durum alınamadı: " + e.message + "\nBot pasifte.");
    save(); return;
  }
  const won0 = (d.awardList || []).find((a) => a.isWon);
  if (d.totalRemainingPlayCount === 0 && !won0) {
    state.inactive = true;
    await send(chatId, `⚠️ Bu hesabın çark hakkı harcanmış (oynanan=${d.totalPlayCount}).\nMuhtemelen uygulamada çark ekranı açıldı.\nBot pasifte — yeni numara yazınca aktif olur.`);
    save(); return;
  }
  await send(chatId, `🎮 hak=${d.totalRemainingPlayCount} oynanan=${d.totalPlayCount}` + (won0 ? ` | çekilen: ${won0.name}` : "") + "\n🎯 1000 TL avına başlandı...");

  const minWorth = state.minWorth || 1000;
  state.huntTries = state.huntTries || {};
  state.huntTries[phone] = state.huntTries[phone] || 0;
  const dist = {};
  const t0 = Date.now();
  let result = null;
  while (Date.now() - t0 < 900000) {
    if (state.huntTries[phone] >= 3000) { result = "cap"; break; }
    let dd;
    try { dd = await getGame(sess); } catch (e) { await sleep(2000); continue; }
    const won = (dd.awardList || []).find((a) => a.isWon);
    if (won) {
      dist[won.name] = (dist[won.name] || 0) + 1;
      state.huntTries[phone]++;
      const worth = parseInt(won.name.replace(/[^\d]/g, ""), 10) || 0;
      if (worth >= minWorth) {
        let claimErr = null;
        try { await claimAward(sess, won.id); } catch (e) { claimErr = e.message; }
        let pts = null;
        try { pts = await getPoints(sess); } catch {}
        result = { hit: won.name, claimErr, pts };
        break;
      }
    } else {
      result = "burned";
      break;
    }
  }
  const s = Object.entries(dist).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k}: ${v}`).join("\n");
  if (result && result.hit) {
    state.inactive = true;
    await send(chatId, `🎉 ${result.hit} yakalandı!\n✅ Puan hesabına tanımlandı.${result.claimErr ? "\n⚠️ Claim uyarısı: " + result.claimErr : ""}\n💰 Bakiye: ${result.pts ? result.pts.point + " puan = " + result.pts.worth + " TL" : "?"}\n\nBu hesap için işlem tamam — bot pasifte, yeni numara yazınca aktif olur.`);
  } else if (result === "burned") {
    state.inactive = true;
    await send(chatId, "⚠️ Çekiliş bu oturumda kapandı (hesap harcanmış görünüyor). Bot pasifte — yeni numara yazınca aktif olur.");
  } else if (result === "cap") {
    state.inactive = true;
    await send(chatId, `⏹ ${state.huntTries[phone]} denemede 1000 bulunamadı.\n${s}\nBot pasifte — yeni numara yazınca aktif olur.`);
  } else {
    await send(chatId, `⏳ Bu turda bulunamadı (toplam ${state.huntTries[phone]} deneme). Sonraki turlarda devam eder.\n${s}`);
  }
  save();
}

// ---------- baslangic ----------
if (CI) {
  ciRun().then(() => process.exit(0)).catch((e) => { console.error("ci hata:", e.message); process.exit(1); });
} else {
  console.log("Bot v5 basladi (PC modu).");
  poll();
}
