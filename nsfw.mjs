// چک عکس پروفایل با NudeNet (ONNX) روی همین سرور. اختیاری: اگه onnxruntime-node یا فایل مدل نباشه، چک خاموشه.
//  ۱) مدل سریع موقع آپلود (نسخه‌ی 320):  models/nudenet.onnx  یا  models/320n.onnx
//  ۲) مدل دقیق برای اسکن روزانه‌ی همه‌ی عکس‌ها (نسخه‌ی 640 کوانتایز):  models/640m_int8.onnx
//     مدل اسکن فقط موقع اسکن لود می‌شه و بعدش آزاد می‌شه تا رم Railway اشغال نمونه.
//   ENV: NSFW_MODEL / NSFW_SCAN_MODEL (مسیر)   NSFW_THRESHOLD=0.40   NSFW_SCAN_THRESHOLD=0.35   NSFW_OFF=1
import fs from "node:fs";
const EXPOSED = [2, 3, 4, 6, 14];
// بخش‌های «COVERED» (مثلاً سینه‌ی پوشیده) هم حساب می‌شن ولی با وزن کمتر؛ NSFW_COVERED_W (پیش‌فرض ۰.۵)
const COVERED = [0, 16, 17];   // FEMALE_GENITALIA_COVERED / FEMALE_BREAST_COVERED / BUTTOCKS_COVERED
const COVERED_W = process.env.NSFW_COVERED_W !== undefined && Number.isFinite(Number(process.env.NSFW_COVERED_W)) ? Number(process.env.NSFW_COVERED_W) : 0.5;   // BUTTOCKS / FEMALE_BREAST / FEMALE_GENITALIA / ANUS / MALE_GENITALIA (همه "EXPOSED")
const here = (f) => new URL("./models/" + f, import.meta.url).pathname;
const flat = (f) => new URL("./" + f, import.meta.url).pathname;      // اگه پوشه‌ی models نساختی، کنار app.mjs هم پیدا می‌شه
const pick = (env, names) => process.env[env] || [...names.map(here), ...names.map(flat)].find((p) => fs.existsSync(p)) || here(names[0]);

const mb = () => Math.round(process.memoryUsage().rss / 1048576) + "MB";
const PAUSE = Number(process.env.NSFW_SCAN_PAUSE_MS) >= 0 && process.env.NSFW_SCAN_PAUSE_MS !== undefined ? Number(process.env.NSFW_SCAN_PAUSE_MS) : 500;
let lastErr = "";
let libs = null;        // { ort, jpeg } | false
let fast = null;        // { session, size } | false
let chain = Promise.resolve();       // صف آپلودها (سریع)
let scanChain = Promise.resolve();   // صف جدا برای اسکن روزانه تا آپلودها پشت اسکن گیر نکنن

async function getLibs() {
    if (libs !== null) return libs;
    if (process.env.NSFW_OFF) { console.log("[nsfw] خاموش (NSFW_OFF)"); return (libs = false); }
    try {
        const ort = await import("onnxruntime-node");
        libs = { ort: ort.default || ort, jpeg: (await import("jpeg-js")).default };
    } catch (e) { lastErr = "پکیج onnxruntime-node/jpeg-js نصب نشده: " + String(e.message || e).slice(0, 100); console.log("[nsfw] خاموش (پکیج نیست):", String(e.message || e).slice(0, 120)); libs = false; }
    return libs;
}
async function open(path, size) {
    const L = await getLibs();
    if (!L) return null;
    const session = await L.ort.InferenceSession.create(path, {
        executionProviders: ["cpu"], graphOptimizationLevel: "basic",
        enableCpuMemArena: false, enableMemPattern: false,          // بدون آرنای حافظه: رم بعد از هر اجرا برمی‌گرده
        intraOpNumThreads: 1, interOpNumThreads: 1                  // یک رشته: رم و CPU کمتر
    });
    return { session, size };
}
let idleT = null;
function touchFast() {                       // مدل ۳۲۰ بعد از ۳ دقیقه بی‌کاری از رم خارج می‌شه و دفعه‌ی بعد دوباره لود می‌شه
    clearTimeout(idleT);
    idleT = setTimeout(async () => {
        const m = fast; fast = null;
        try { if (m && m.session && m.session.release) await m.session.release(); } catch {}
        console.log("[nsfw] مدل ۳۲۰ بعد از بی‌کاری آزاد شد | رم:", mb());
    }, 3 * 60e3);
    idleT.unref?.();
}
async function loadFast() {
    if (fast !== null) { if (fast) touchFast(); return fast; }
    const path = pick("NSFW_MODEL", ["nudenet.onnx", "320n.onnx"]);
    try { fast = (await open(path, 320)) || false; if (fast) { console.log("[nsfw] روشنه (آپلود):", path, "| رم:", mb()); touchFast(); } }
    catch (e) { lastErr = "مدل لود نشد (" + path.split("/").pop() + "): " + String(e.message || e).slice(0, 100); console.log("[nsfw] خاموش (مدل سریع نیست):", String(e.message || e).slice(0, 120)); fast = false; }
    return fast;
}

// عکس JPEG -> ورودی مدل (resize ساده؛ عکس‌ها مربعی ۹۶ هستن)
function toTensor(L, buf, size) {
    const img = L.jpeg.decode(buf, { useTArray: true, formatAsRGBA: true });
    const out = new Float32Array(3 * size * size), P = size * size;
    for (let y = 0; y < size; y++) {
        const sy = Math.min(img.height - 1, Math.floor((y + 0.5) * img.height / size));
        for (let x = 0; x < size; x++) {
            const sx = Math.min(img.width - 1, Math.floor((x + 0.5) * img.width / size));
            const i = (sy * img.width + sx) * 4, o = y * size + x;
            out[o] = img.data[i] / 255; out[P + o] = img.data[i + 1] / 255; out[2 * P + o] = img.data[i + 2] / 255;
        }
    }
    return new L.ort.Tensor("float32", out, [1, 3, size, size]);
}
const LABELS = ["FEMALE_GENITALIA_COVERED", "FACE_FEMALE", "BUTTOCKS_EXPOSED", "FEMALE_BREAST_EXPOSED", "FEMALE_GENITALIA_EXPOSED", "MALE_BREAST_EXPOSED", "ANUS_EXPOSED", "FEET_EXPOSED", "BELLY_COVERED", "FEET_COVERED", "ARMPITS_COVERED", "ARMPITS_EXPOSED", "FACE_MALE", "BELLY_EXPOSED", "MALE_GENITALIA_EXPOSED", "ANUS_COVERED", "FEMALE_BREAST_COVERED", "BUTTOCKS_COVERED"];
async function scoreAll(m, buf) {                    // بیشینه‌ی امتیاز هر کلاس روی کل عکس
    const L = await getLibs();
    const res = await m.session.run({ [m.session.inputNames[0]]: toTensor(L, buf, m.size) });
    const t = res[m.session.outputNames[0]];
    const [, a, b] = t.dims, chFirst = a < b, C = chFirst ? a : b, N = chFirst ? b : a;
    const per = new Array(Math.max(0, C - 4)).fill(0);
    for (let n = 0; n < N; n++) for (let c = 0; c < per.length; c++) {
        const v = chFirst ? t.data[(4 + c) * N + n] : t.data[n * C + 4 + c];
        if (v > per[c]) per[c] = v;
    }
    return per;
}
async function score(m, buf) {
    const per = await scoreAll(m, buf);
    const exp = Math.max(0, ...EXPOSED.map((c) => per[c] || 0));
    const cov = Math.max(0, ...COVERED.map((c) => per[c] || 0));
    return Math.max(exp, cov * COVERED_W);
}
// برای پنل ادمین: مدل روی این عکس چی می‌بینه؟ (کلاس‌ها با امتیاز بالای ۰.۰۵)
export async function nudityDetail(buf) {
    const run = chain.then(async () => {
        const m = await loadFast();
        if (!m) return null;
        const per = await scoreAll(m, buf);
        return per.map((v, i) => [LABELS[i] || "کلاس " + i, v]).filter((x) => x[1] >= 0.05).sort((p, q) => q[1] - p[1]).slice(0, 8).map((x) => x[0] + " " + x[1].toFixed(2));
    }).catch(() => null);
    chain = run.then(() => {}, () => {});
    return run;
}

// موقع آپلود: امتیاز بیشینه‌ی بخش‌های «EXPOSED» (۰ تا ۱)؛ null یعنی چک خاموشه
export async function nudityScore(buf) {
    const run = chain.then(async () => {
        const m = await loadFast();
        return m ? score(m, buf) : null;
    }).catch((e) => { console.log("[nsfw] خطا:", String(e.message || e).slice(0, 120)); return null; });
    chain = run.then(() => {}, () => {});     // یکی‌یکی اجرا می‌شن تا CPU سرور قفل نشه
    return run;
}

// اسکن روزانه: مدل 640 رو لود می‌کنه، همه‌ی عکس‌ها (آرایه‌ی {id, buf}) رو می‌خونه، مدل رو آزاد می‌کنه.
// onItem(id, score) برای هر عکس صدا زده می‌شه. اگه مدل نبود null برمی‌گردونه.
export async function scanBatch(items, onItem) {
    const job = scanChain.then(async () => {
        const path = pick("NSFW_SCAN_MODEL", ["640m_int8.onnx"]);
        if (!fs.existsSync(path)) { console.log("[nsfw] اسکن روزانه: مدل 640 نیست:", path); return null; }
        let m = null;
        try {
            m = await open(path, Number(process.env.NSFW_SCAN_SIZE) || 320);   // عکس‌ها ۱۹۲ پیکسلن؛ ورودی ۳۲۰ رم رو نصف می‌کنه و سرعت رو دو برابر
            if (!m) return null;
            console.log("[nsfw] مدل 640 لود شد،", items.length, "عکس | رم:", mb());
            let n = 0;
            for (const it of items) {
                try { await onItem(it.id, await score(m, it.buf)); n++; }
                catch (e) { console.log("[nsfw] اسکن خطا", it.id, String(e.message || e).slice(0, 80)); }
                await new Promise((r) => setTimeout(r, PAUSE));      // بین عکس‌ها مکث، تا CPU برای بازی‌ها آزاد بمونه
            }
            return n;
        } finally {
            try {
                if (m?.session?.release) await m.session.release();
                else console.log("[nsfw] هشدار: این نسخه‌ی onnxruntime-node متد release نداره؛ رم با GC آزاد می‌شه");
            } catch {}
            m = null;
            try { if (global.gc) global.gc(); } catch {}
            console.log("[nsfw] مدل 640 آزاد شد | رم:", mb());
        }
    }).catch((e) => { console.log("[nsfw] اسکن خطا:", String(e.message || e).slice(0, 120)); return null; });
    scanChain = job.then(() => {}, () => {});
    return job;
}

// عکس ۳۲۰ پیکسلی از کلاینت: امتیاز مدل + نسخه‌ی ۹۶ پیکسلی که خود سرور می‌سازه (که چیزی که چک شد همونیه که ذخیره می‌شه)
export async function inspect(buf320) {
    const run = chain.then(async () => {
        const L = await getLibs();
        if (!L) return null;
        const img = L.jpeg.decode(buf320, { useTArray: true, formatAsRGBA: true });
        if (img.width !== img.height || img.width < 192 || img.width > 480) return { bad: "size" };
        const m = await loadFast();
        const sc = m ? await score(m, buf320) : null;
        const S = 192, k = img.width / S, out = new Uint8Array(S * S * 4);
        for (let y = 0; y < S; y++) for (let x = 0; x < S; x++) {
            let r = 0, g = 0, b = 0, c = 0;
            for (let yy = Math.floor(y * k); yy < Math.min(img.height, Math.ceil((y + 1) * k)); yy++)
                for (let xx = Math.floor(x * k); xx < Math.min(img.width, Math.ceil((x + 1) * k)); xx++) { const i = (yy * img.width + xx) * 4; r += img.data[i]; g += img.data[i + 1]; b += img.data[i + 2]; c++; }
            const o = (y * S + x) * 4; out[o] = r / c; out[o + 1] = g / c; out[o + 2] = b / c; out[o + 3] = 255;
        }
        return { score: sc, small: Buffer.from(L.jpeg.encode({ data: out, width: S, height: S }, 88).data).toString("base64") };
    }).catch((e) => { console.log("[nsfw] خطا:", String(e.message || e).slice(0, 120)); return null; });
    chain = run.then(() => {}, () => {});
    return run;
}
export function nsfwStatus() {
    return { pkg: libs === null ? "هنوز لود نشده" : libs ? "نصب شده" : "نصب نیست", fast: fast ? "روشن" : fast === false ? "خاموش" : fs.existsSync(fastPath()) ? "آماده (موقع نیاز لود می‌شه)" : "خاموش (فایل نیست)", rss: mb(), selfTest, scanFile: process.env.SCANNER_URL ? "روی سرویس جدا" : fs.existsSync(pick("NSFW_SCAN_MODEL", ["640m_int8.onnx"])) ? "هست" : "نیست", err: lastErr };
}
// اسکن روی سرویس جدا (SCANNER_URL + SCANNER_KEY): عکس‌ها ۲۰تا‌۲۰تا فرستاده می‌شن و مدل ۶۴۰ روی سرور دیگه اجرا می‌شه
export async function remoteScan(items, onItem) {
    const url = String(process.env.SCANNER_URL || "").replace(/\/+$/, ""), key = process.env.SCANNER_KEY || "";
    let n = 0;
    try {
        for (let i = 0; i < items.length; i += 20) {
            const part = items.slice(i, i + 20);
            const r = await fetch(url + "/scan", { method: "POST", headers: { "Content-Type": "application/json", "X-Key": key }, body: JSON.stringify({ items: part.map((x) => ({ id: x.id, d: x.buf.toString("base64") })) }), signal: AbortSignal.timeout(180000) });
            if (!r.ok) { console.log("[nsfw] سرویس اسکنر جواب نداد:", r.status); return n || null; }
            const j = await r.json();
            for (const s of j.scores || []) { await onItem(s.id, s.s); n++; }
        }
        console.log("[nsfw] اسکن روی سرویس جدا انجام شد:", n, "عکس");
        return n;
    } catch (e) { console.log("[nsfw] اتصال به اسکنر ناموفق:", String(e.message || e).slice(0, 100)); return n || null; }
}
export const NSFW_THRESHOLD = Number(process.env.NSFW_THRESHOLD) || 0.35;
export const NSFW_SCAN_THRESHOLD = Number(process.env.NSFW_SCAN_THRESHOLD) || 0.35;
const fastPath = () => pick("NSFW_MODEL", ["nudenet.onnx", "320n.onnx"]);
export const nsfwActive = () => !process.env.NSFW_OFF && libs !== false && fast !== false && fs.existsSync(fastPath());
// موقع بالا اومدن یک تست سریع روی یه عکس خالی اجرا می‌شه تا اگه مدل/پکیج روی Railway کار نمی‌کنه همون موقع توی لاگ و پنل ادمین معلوم بشه
let selfTest = "";
export async function warmup() {
    const L = await getLibs();
    if (!L) { selfTest = "پکیج نیست"; return; }
    const p = fastPath();
    if (!fs.existsSync(p)) { selfTest = "فایل مدل نیست"; console.log("[nsfw] خاموش: فایل مدل نیست " + p); return; }
    try {
        const px = new Uint8Array(64 * 64 * 4).fill(128);
        const buf = Buffer.from(L.jpeg.encode({ data: px, width: 64, height: 64 }, 80).data);
        const t0 = Date.now(), m = await loadFast();
        if (!m) { selfTest = "مدل لود نشد: " + lastErr; return; }
        const sc = await score(m, buf);
        selfTest = "OK (نمره‌ی تست " + sc.toFixed(3) + "، " + (Date.now() - t0) + "ms)";
        console.log("[nsfw] تست مدل:", selfTest, "| رم:", mb());
    } catch (e) { selfTest = "خطا: " + String(e.message || e).slice(0, 120); fast = false; console.log("[nsfw] تست مدل شکست خورد:", selfTest); }
}
