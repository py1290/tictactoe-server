// منطق حساب کاربری، رتبه‌بندی، دوستی و دعوت به بازی.
// بدون وابستگی به Cloudflare: فقط یه «sql.exec(query, ...args)» لازم داره (توی تست با node:sqlite).
import { makeBadCheck } from "./badwords.mjs";
import { nudityScore, NSFW_THRESHOLD, scanBatch, remoteScan, NSFW_SCAN_THRESHOLD, nsfwActive, inspect as inspectImg, nsfwStatus, nudityDetail } from "./nsfw.mjs";
const NAME_RE = /^[A-Za-z0-9_]{3,16}$/;
const KEY_RE = /^[0-9a-f]{64}$/;
// نمره‌ی بین این و آستانه‌ی حذف خودکار: عکس پاک نمی‌شه و برای تصمیم ادمین ذخیره می‌شه (NSFW_REVIEW_MIN=0 یعنی خاموش)
const NSFW_REVIEW_MIN = process.env.NSFW_REVIEW_MIN !== undefined && Number.isFinite(Number(process.env.NSFW_REVIEW_MIN)) ? Number(process.env.NSFW_REVIEW_MIN) : 0.2;
const ROOM_RE = /^[A-Z0-9]{5}$/;
const GID_RE = /^[A-Za-z0-9-]{6,40}$/;
const SESSION_DAYS = 30;
const PHOTO_MIN_GAMES = 3;           // عکس پروفایل بعد از این تعداد بازی برای بقیه دیده می‌شه
const AVATARS = 17;
const MAX_FRIENDS = 50;
const MAX_OUT = 30;
const RATED_PER_PAIR_PER_DAY = 6;
const K = 24;

const enc = new TextEncoder();
const hex = (buf) => Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, "0")).join("");
const sha256 = async (s) => hex(await crypto.subtle.digest("SHA-256", enc.encode(s)));
const rand = (n) => hex(crypto.getRandomValues(new Uint8Array(n)));
const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,190}\.[a-z]{2,}$/i;
// ارسال ایمیل با Resend (از سرور، بیرون از ایران)؛ اگه تنظیم نشده باشه false برمی‌گردونه
async function sendMail(to, subject, text) {
    if (!process.env.RESEND_API_KEY || !process.env.MAIL_FROM) return false;
    const from = process.env.MAIL_FROM_NAME ? process.env.MAIL_FROM_NAME + " <" + process.env.MAIL_FROM + ">" : process.env.MAIL_FROM;
    try {
        const r = await fetch("https://api.resend.com/emails", {
            method: "POST",
            headers: { Authorization: "Bearer " + process.env.RESEND_API_KEY, "Content-Type": "application/json" },
            body: JSON.stringify({ from, to: [to], subject, text })
        });
        return r.ok;
    } catch { return false; }
}
function same(a, b) {   // مقایسه‌ی زمان‌ثابت
    if (a.length !== b.length) return false;
    let d = 0;
    for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
    return d === 0;
}

export class App {
    constructor(sql, opts = {}) {
        this.sql = sql;
        this.now = opts.now || (() => Date.now());
        this.originOk = opts.originOk || (() => true);
        this.adminKey = String(opts.adminKey || "");
        this.badName = makeBadCheck(opts.badWords || []);
        this.games = new Map();       // شناسه‌ی بازی -> { t, p: {نام: حریفش} } برای تأیید هویت حریف
        this.online = new Map();      // نام (کوچیک) -> مجموعه‌ی اتصال‌ها
        this.pending = new Map();     // گزارش نتیجه‌ی بازی‌ها تا تأیید طرف مقابل
        this.hits = new Map();        // پنجره‌ی ثابت (ثبت‌نام و ورود)
        this.buckets = new Map();     // سطل توکن (عکس، گزارش، دوست‌شدن)
        this.locks = new Map();       // قفل تدریجی رمز اشتباه
        this.nsfwOn = opts.nsfw ? () => true : nsfwActive;
        this.inspect = opts.inspect || inspectImg;
        this.scanner = opts.scanner || ((items, cb) => (process.env.SCANNER_URL ? remoteScan : scanBatch)(items, cb));
        this.nsfw = opts.nsfw || (async (buf) => { const v = await nudityScore(buf); return v === null ? null : { score: v, bad: v >= NSFW_THRESHOLD }; });
        this.done = new Map();        // نتیجه‌هایی که قبلاً حساب شدن (جلوگیری از حساب دوباره)
        this.claims = new Map();      // ادعای «حریفم رفت» تا تأیید یا انقضا
        this.ipSecret = String(opts.ipSecret || opts.adminKey || "ttt");
        for (const q of [
            `CREATE TABLE IF NOT EXISTS users (lname TEXT PRIMARY KEY, name TEXT, salt TEXT, hash TEXT, avatar INTEGER DEFAULT 0, w INTEGER DEFAULT 0, l INTEGER DEFAULT 0, d INTEGER DEFAULT 0, rating INTEGER DEFAULT 1000, created INTEGER)`,
            `CREATE TABLE IF NOT EXISTS sessions (th TEXT PRIMARY KEY, lname TEXT, exp INTEGER)`,
            `CREATE TABLE IF NOT EXISTS friends (a TEXT, b TEXT, PRIMARY KEY (a, b))`,
            `CREATE TABLE IF NOT EXISTS requests (f TEXT, t TEXT, PRIMARY KEY (f, t))`,
            `CREATE TABLE IF NOT EXISTS pairs (k TEXT PRIMARY KEY, n INTEGER)`,
            `CREATE TABLE IF NOT EXISTS actions (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER, act TEXT, tgt TEXT, info TEXT)`,
            `CREATE TABLE IF NOT EXISTS settings (k TEXT PRIMARY KEY, v TEXT)`,
            `CREATE TABLE IF NOT EXISTS badphotos (h TEXT PRIMARY KEY, ts INTEGER)`,
            `CREATE TABLE IF NOT EXISTS reports (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER, rep TEXT, tgt TEXT, why TEXT, ctx TEXT, ver INTEGER DEFAULT 0, st TEXT DEFAULT 'open')`,
        ]) this.sql.exec(q);
        // ستون‌های جدید (برای دیتابیس‌های قدیمی؛ اگه از قبل باشن خطا رو نادیده می‌گیریم)
        for (const c of ["warns INTEGER DEFAULT 0", "ban INTEGER DEFAULT 0", "banwhy TEXT DEFAULT ''", "notice TEXT DEFAULT ''", "autow INTEGER DEFAULT 0", "seen INTEGER DEFAULT 0", "iph TEXT DEFAULT ''", "photo TEXT DEFAULT ''", "phv INTEGER DEFAULT 0", "skj TEXT DEFAULT ''", "phh TEXT DEFAULT ''", "phbad INTEGER DEFAULT 0", "phlock INTEGER DEFAULT 0", "phhid INTEGER DEFAULT 0", "phs INTEGER DEFAULT 0", "phrev REAL DEFAULT 0", "email TEXT DEFAULT ''", "rc TEXT DEFAULT ''", "rcx INTEGER DEFAULT 0", "rca INTEGER DEFAULT 0", "pemail TEXT DEFAULT ''", "pc TEXT DEFAULT ''", "pcx INTEGER DEFAULT 0", "pca INTEGER DEFAULT 0"]) {
            try { this.sql.exec("ALTER TABLE users ADD COLUMN " + c); } catch (e) {}
        }
    }

    all(q, ...a) { return this.sql.exec(q, ...a).toArray(); }
    one(q, ...a) { return this.all(q, ...a)[0]; }

    // ---------- محدودیت نرخ ----------
    // پاک‌سازی: اول فقط ورودی‌های تموم‌شده؛ اگه هنوز زیاد بود فقط قدیمی‌ترین‌ها (نه همه‌چیز)
    sweep(map, expired, max = 20000) {
        if (map.size <= max) return;
        for (const [k, v] of map) if (expired(v)) map.delete(k);
        if (map.size > max) { let drop = Math.ceil(map.size * 0.25); for (const k of map.keys()) { if (drop-- <= 0) break; map.delete(k); } }
    }

    // پنجره‌ی ثابت: فقط برای ثبت‌نام و ورود
    limited(key, max, ms) {
        const t = this.now();
        this.sweep(this.hits, (h) => t - h.t > h.ms);
        let h = this.hits.get(key);
        if (!h || t - h.t > ms) h = { t, n: 0, ms };
        h.n++;
        this.hits.set(key, h);
        return h.n > max;
    }

    // سطل توکن: چند سطل همزمان [ظرفیت، توکن در ثانیه]؛ هر کدوم خالی بود رد می‌شه و ثانیه‌ی انتظار برمی‌گرده
    allow(key, rules) {
        const t = this.now();
        this.sweep(this.buckets, (b) => t - b.t > 3 * 864e5);
        const bs = rules.map(([cap, rate], i) => {
            const id = key + "#" + i, b = this.buckets.get(id) || { tok: cap, t };
            const tok = Math.min(cap, b.tok + (t - b.t) / 1000 * rate);
            return { id, cap, rate, tok };
        });
        const bad = bs.filter((b) => b.tok < 1);
        if (bad.length) return { ok: false, wait: Math.ceil(Math.max(...bad.map((b) => (1 - b.tok) / b.rate))) };
        for (const b of bs) this.buckets.set(b.id, { tok: b.tok - 1, t });
        return { ok: true, wait: 0 };
    }

    // قفل تدریجی برای رمز اشتباه (به ازای نام + IP): ۳ ثانیه، ۱۰ ثانیه، ۱ دقیقه، ۵ دقیقه، ۱۵ دقیقه
    lockLeft(key) {
        const l = this.locks.get(key), t = this.now();
        return l && l.until > t ? Math.ceil((l.until - t) / 1000) : 0;
    }
    lockFail(key) {
        const t = this.now();
        this.sweep(this.locks, (l) => t - l.last > 3600e3, 10000);
        let l = this.locks.get(key);
        if (!l || t - l.last > 3600e3) l = { f: 0, until: 0, last: t };
        l.f++; l.last = t;
        l.until = t + [3, 10, 60, 300, 900][Math.min(l.f, 5) - 1] * 1000;
        this.locks.set(key, l);
    }

    // ---------- HTTP ----------
    cors(origin) {
        const h = { "Content-Type": "application/json", "Vary": "Origin" };
        if (origin && this.originOk(origin)) {
            h["Access-Control-Allow-Origin"] = origin;
            h["Access-Control-Allow-Headers"] = "Content-Type, Authorization, X-Admin-Key";
            h["Access-Control-Allow-Methods"] = "GET, POST, OPTIONS";
        }
        return h;
    }
    json(origin, obj, status = 200) {
        return new Response(JSON.stringify(obj), { status, headers: this.cors(origin) });
    }

    async handleHttp(req) {
        const origin = req.headers.get("Origin");
        if (origin && !this.originOk(origin)) return new Response("forbidden", { status: 403 });
        if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: this.cors(origin) });
        const path = new URL(req.url).pathname;
        const ip = req.headers.get("CF-Connecting-IP") || "local";
        const J = (o, s) => this.json(origin, o, s);

        let body = {};
        if (req.method === "POST") {
            try {
                const txt = await req.text();
                if (txt.length > (path === "/api/photo" ? 70000 : path === "/api/admin/results" ? 20000 : 1024)) return J({ e: "big" }, 413);
                body = txt ? JSON.parse(txt) : {};
            } catch (e) { return J({ e: "bad" }, 400); }
            if (!body || typeof body !== "object") return J({ e: "bad" }, 400);
        }

        if (req.method === "GET" && path.startsWith("/api/photo/")) {
            const nm = decodeURIComponent(path.slice(11)).toLowerCase();
            const r = NAME_RE.test(nm) ? this.one("SELECT photo, ban, phhid, w+l+d AS g FROM users WHERE lname=?", nm) : null;
            if (!r || !r.photo || r.phhid || r.g < this.minGames() || r.ban === -1 || r.ban > this.now()) return new Response("", { status: 404 });
            return new Response(Buffer.from(r.photo, "base64"), { headers: { "Content-Type": "image/jpeg", "Cache-Control": "public, max-age=86400", "X-Content-Type-Options": "nosniff", "Cross-Origin-Resource-Policy": "cross-origin", "Content-Security-Policy": "default-src 'none'" } });
        }

        switch (path) {
            case "/api/skins": {
                const ln = await this.auth(req);
                if (!ln) return J({ e: "auth" }, 401);
                if (this.limited("sk:" + ln, 60, 3600e3)) return J({ e: "rate" }, 429);
                let o;
                try { o = JSON.parse(String(body.d || "")); } catch { return J({ e: "bad" }, 400); }
                const ids = ["neon", "ice", "fire", "violet", "jade", "rose", "yalda", "xmas"];
                const own = Array.isArray(o.o) ? [...new Set(o.o.filter((x) => ids.includes(x)))] : [];
                if (!own.includes("neon")) own.unshift("neon");
                const I = (v, mx) => Math.max(0, Math.min(mx, parseInt(v, 10) || 0));
                const D = (v) => (typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : "");
                const out = {
                    g: I(o.g, 99999), o: own, e: own.includes(o.e) ? o.e : "neon",
                    x: I(o.x, 9999999),                                              // XP پاداش مأموریت‌ها
                    d: D(o.d), p: [0, 1, 2].map((i) => I((o.p || [])[i], 99)), c: o.c ? 1 : 0,   // مأموریت روزانه
                    sn: I(o.sn, 9999), sd: D(o.sd),                                  // ورود روزانه
                    l: o.l ? 1 : 0, sg: o.sg ? 1 : 0,                                // پاداش سطح ۲۵ و ثبت‌نام
                };
                this.sql.exec("UPDATE users SET skj=? WHERE lname=?", JSON.stringify(out), ln);
                return J({ me: this.me(ln) });
            }
            case "/api/photo": {
                const ln = await this.auth(req);
                if (!ln) return J({ e: "auth" }, 401);
                const d = body.d;
                const u = this.one("SELECT phlock, phbad, w+l+d AS g FROM users WHERE lname=?", ln);
                if (d === "") this.sql.exec("UPDATE users SET photo='', phh='', phhid=0, phv=phv+1 WHERE lname=?", ln);
                else {
                    if (u.phlock > this.now()) return J({ e: "photolock", until: u.phlock }, 403);
                    const al = this.allow("ph:" + ln, [[3, 3 / 3600], [1, 1 / 30]]);                   // ساعتی ۳ تا، ولی پشت‌سرهم نه (۳۰ ثانیه فاصله)
                    if (!al.ok) return J({ e: "photolimit", wait: al.wait }, 429);
                    const B64 = /^[A-Za-z0-9+/]+={0,2}$/, JPG = (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
                    let d2 = d, scoreV = null, checked = false;
                    const c = body.c;
                    if (c !== undefined) {                                                              // نسخه‌ی ۳۲۰ پیکسلی: مدل روی همین چک می‌شه و ۹۶ پیکسلی ذخیره‌شده از همین ساخته می‌شه
                        if (typeof c !== "string" || c.length < 500 || c.length > 60000 || !B64.test(c)) return J({ e: "bad" }, 400);
                        const cb = Buffer.from(c, "base64");
                        if (!JPG(cb)) return J({ e: "bad" }, 400);
                        const ins = await this.inspect(cb);
                        if (ins && ins.bad) return J({ e: "bad" }, 400);
                        if (ins && ins.small) { d2 = ins.small; scoreV = ins.score; checked = true; }
                    }
                    if (typeof d2 !== "string" || d2.length < 100 || d2.length > 40000 || !B64.test(d2)) return J({ e: "bad" }, 400);
                    const buf = Buffer.from(d2, "base64");
                    if (!JPG(buf)) return J({ e: "bad" }, 400);                                          // فقط JPEG
                    const h = await sha256(d2);
                    if (this.one("SELECT 1 AS x FROM badphotos WHERE h=?", h)) {                         // قبلاً توسط ادمین حذف شده
                        const n = (u.phbad || 0) + 1;
                        this.sql.exec("UPDATE users SET phbad=?, phlock=? WHERE lname=?", n, n >= 3 ? this.now() + 7 * 864e5 : u.phlock, ln);
                        this.log("photo-blocked", ln, "strike " + n);
                        return J({ e: "photobad" }, 400);
                    }
                    const nv = checked ? (scoreV === null ? null : { score: scoreV, bad: scoreV >= NSFW_THRESHOLD }) : await this.nsfw(buf);   // مدل روی عکس ۳۲۰؛ برای کلاینت قدیمی روی ۹۶
                    if (!nv && process.env.NSFW_REQUIRE === "1") { this.log("photo-down", ln, "مدل در دسترس نبود؛ آپلود رد شد"); return J({ e: "nsfwdown" }, 503); }   // حالت سخت‌گیر: بدون مدل عکس قبول نمی‌شه
                    if (nv && nv.bad) {
                        const n = (u.phbad || 0) + 1;
                        this.sql.exec("UPDATE users SET phbad=?, phlock=? WHERE lname=?", n, n >= 3 ? this.now() + 7 * 864e5 : u.phlock, ln);
                        this.log("photo-nsfw", ln, "strike " + n + " score " + Number(nv.score || 0).toFixed(2) + (checked ? " (۳۲۰)" : " (۹۶)"));
                        return J({ e: n >= 3 ? "photolock" : "photobad" }, n >= 3 ? 403 : 400);
                    }
                    this.log("photo-ok", ln, "امتیاز " + (nv ? Number(nv.score).toFixed(3) : "بدون مدل") + " | " + (checked ? "از نسخه‌ی ۳۲۰" : "از نسخه‌ی ۹۶ (کلاینت قدیمی یا بدون jpeg-js)"));
                    this.sql.exec("UPDATE users SET photo=?, phh=?, phhid=0, phv=phv+1 WHERE lname=?", d2, h, ln);
                }
                this.pushWithFriends(ln);
                return J({ me: this.me(ln), wait: d !== "" && u.g < this.minGames() ? this.minGames() : 0 });
            }
            case "/api/signup": {
                if (this.limited("su:" + ip, 10, 3600e3)) return J({ e: "rate" }, 429);
                const { u, k } = body;
                if (typeof u !== "string" || !NAME_RE.test(u) || typeof k !== "string" || !KEY_RE.test(k)) return J({ e: "bad" }, 400);
                const ln = u.toLowerCase();
                if (this.badName(u)) return J({ e: "badname" }, 400);
                if (this.one("SELECT 1 AS x FROM users WHERE lname=?", ln)) return J({ e: "taken" }, 409);
                const salt = rand(16);
                this.sql.exec("INSERT INTO users (lname,name,salt,hash,created) VALUES (?,?,?,?,?)", ln, u, salt, await sha256(salt + k), this.now());
                this.sql.exec("UPDATE users SET iph=?, seen=? WHERE lname=?", (await sha256(String(ip) + this.ipSecret)).slice(0, 12), this.now(), ln);
                return J({ token: await this.newSession(ln), me: this.me(ln) });
            }
            case "/api/login": {
                if (this.limited("li:" + ip, 40, 600e3)) return J({ e: "rate" }, 429);
                const { u, k } = body;
                if (typeof u !== "string" || !NAME_RE.test(u) || typeof k !== "string" || !KEY_RE.test(k)) return J({ e: "bad" }, 400);
                const ln = u.toLowerCase();
                if (this.limited("lu:" + ln, 10, 600e3)) return J({ e: "rate" }, 429);
                const lk = ln + "|" + ip, left = this.lockLeft(lk);
                if (left) return J({ e: "wait", s: left }, 429);
                const row = this.one("SELECT salt, hash, ban, banwhy FROM users WHERE lname=?", ln);
                const h = await sha256((row ? row.salt : "x") + k);
                if (!row || !same(h, row.hash)) { this.lockFail(lk); return J({ e: "bad", s: this.lockLeft(lk) }, 401); }
                this.locks.delete(lk);
                if (row.ban === -1 || row.ban > this.now()) return J({ e: "banned", until: row.ban, why: row.banwhy || "" }, 403);
                return J({ token: await this.newSession(ln), me: this.me(ln) });
            }
            case "/api/email": {                                       // ثبت ایمیل: اول کد به همون ایمیل می‌ره؛ تا تأیید نشه ذخیره نمی‌شه
                const ln = await this.auth(req);
                if (!ln) return J({ e: "auth" }, 401);
                if (this.limited("em:" + ln, 5, 3600e3)) return J({ e: "rate" }, 429);
                const e = typeof body.e === "string" ? body.e.trim().toLowerCase() : "";
                if (!e) {                                              // خالی = حذف ایمیل
                    this.sql.exec("UPDATE users SET email='', pemail='', pc='', pcx=0 WHERE lname=?", ln);
                    return J({ me: this.me(ln) });
                }
                if (!EMAIL_RE.test(e)) return J({ e: "bad" }, 400);
                if (!process.env.RESEND_API_KEY) return J({ e: "mailoff" }, 503);
                const n = new Uint32Array(1); crypto.getRandomValues(n);
                const code = String(100000 + (n[0] % 900000));
                this.sql.exec("UPDATE users SET pemail=?, pc=?, pcx=?, pca=0 WHERE lname=?", e, await sha256(code + ln + this.ipSecret), this.now() + 15 * 60e3, ln);
                const sent = await sendMail(e, "کد تأیید ایمیل", "کد تأیید ایمیل بازیابی: " + code + "\nاین کد ۱۵ دقیقه اعتبار داره. اگه شما درخواست ندادید، این پیام رو نادیده بگیرید.");
                return J({ ok: 1, sent: sent ? 1 : 0 });
            }
            case "/api/email/verify": {                                // تأیید مالکیت ایمیل با کد
                const ln = await this.auth(req);
                if (!ln) return J({ e: "auth" }, 401);
                if (this.limited("ev:" + ln, 10, 900e3)) return J({ e: "rate" }, 429);
                const c = body.c;
                if (typeof c !== "string" || !/^\d{6}$/.test(c)) return J({ e: "bad" }, 400);
                const u = this.one("SELECT pemail, pc, pcx, pca FROM users WHERE lname=?", ln);
                if (!u || !u.pc || u.pcx <= this.now() || u.pca >= 5) return J({ e: "nocode" }, 400);
                if (u.pc !== await sha256(c + ln + this.ipSecret)) {
                    this.sql.exec("UPDATE users SET pca=pca+1 WHERE lname=?", ln);
                    return J({ e: "nocode" }, 400);
                }
                this.sql.exec("UPDATE users SET email=?, pemail='', pc='', pcx=0, pca=0 WHERE lname=?", u.pemail, ln);
                return J({ me: this.me(ln) });
            }
            case "/api/recover/request": {                             // کد بازیابی رمز؛ هر IP حداکثر ۳ بار در ۱۵ دقیقه
                if (this.limited("rq:" + ip, 3, 900e3)) return J({ e: "rate" }, 429);
                const ln = String(body.u || "").toLowerCase();
                if (!process.env.RESEND_API_KEY) return J({ e: "mailoff" }, 503);
                const u = ln ? this.one("SELECT email, rcx FROM users WHERE lname=?", ln) : null;
                // جواب همیشه یکیه تا نشه فهمید حساب یا ایمیل وجود داره
                if (u && u.email && (u.rcx || 0) <= this.now()) {
                    const n = new Uint32Array(1); crypto.getRandomValues(n);
                    const code = String(100000 + (n[0] % 900000));
                    this.sql.exec("UPDATE users SET rc=?, rcx=?, rca=0 WHERE lname=?", await sha256(code + ln + this.ipSecret), this.now() + 15 * 60e3, ln);
                    await sendMail(u.email, "کد بازیابی رمز", "کد بازیابی رمز شما: " + code + "\nاین کد ۱۵ دقیقه اعتبار داره. اگه شما درخواست ندادید، این پیام رو نادیده بگیرید.");
                }
                return J({ ok: 1 });
            }
            case "/api/recover/confirm": {                             // کد + رمز جدید
                if (this.limited("rk:" + ip, 10, 900e3)) return J({ e: "rate" }, 429);
                const ln = String(body.u || "").toLowerCase();
                const c = body.c, k = body.k;
                if (typeof c !== "string" || !/^\d{6}$/.test(c) || typeof k !== "string" || !KEY_RE.test(k)) return J({ e: "bad" }, 400);
                const u = this.one("SELECT rc, rcx, rca FROM users WHERE lname=?", ln);
                if (!u || !u.rc || u.rcx <= this.now() || u.rca >= 5) return J({ e: "nocode" }, 400);
                if (u.rc !== await sha256(c + ln + this.ipSecret)) {
                    this.sql.exec("UPDATE users SET rca=rca+1 WHERE lname=?", ln);
                    return J({ e: "nocode" }, 400);
                }
                const salt = rand(16);
                this.sql.exec("UPDATE users SET salt=?, hash=?, rc='', rcx=0, rca=0 WHERE lname=?", salt, await sha256(salt + k), ln);
                this.sql.exec("DELETE FROM sessions WHERE lname=?", ln);   // همه‌ی نشست‌های قبلی بسته بشن
                return J({ ok: 1 });
            }
            case "/api/me": {
                const ln = await this.auth(req);
                return ln ? J({ me: this.me(ln) }) : J({ e: "auth" }, 401);
            }
            case "/api/avatar": {
                const ln = await this.auth(req);
                if (!ln) return J({ e: "auth" }, 401);
                const a = parseInt(body.a, 10);
                if (!(a >= 0 && a < AVATARS)) return J({ e: "bad" }, 400);
                this.sql.exec("UPDATE users SET avatar=? WHERE lname=?", a, ln);
                this.pushWithFriends(ln);
                return J({ me: this.me(ln) });
            }
            case "/api/logout": {
                const t = (req.headers.get("Authorization") || "").slice(7);
                if (t) this.sql.exec("DELETE FROM sessions WHERE th=?", await sha256(t));
                return J({ ok: 1 });
            }
            case "/api/delete": {
                const ln = await this.auth(req);
                if (!ln) return J({ e: "auth" }, 401);
                const row = this.one("SELECT salt, hash FROM users WHERE lname=?", ln);
                if (typeof body.k !== "string" || !KEY_RE.test(body.k) || !same(await sha256(row.salt + body.k), row.hash)) return J({ e: "bad" }, 401);
                const friends = this.all("SELECT b FROM friends WHERE a=?", ln).map((r) => r.b);
                for (const q of ["DELETE FROM users WHERE lname=?", "DELETE FROM sessions WHERE lname=?", "DELETE FROM friends WHERE a=? OR b=?", "DELETE FROM requests WHERE f=? OR t=?"]) {
                    this.sql.exec(q, ...(q.includes("OR") ? [ln, ln] : [ln]));
                }
                for (const s of [...(this.online.get(ln) || [])]) s.close();
                friends.forEach((f) => this.pushState(f));
                return J({ ok: 1 });
            }
            case "/api/leaderboard": {
                const top = this.all("SELECT name AS n, avatar AS a, phv AS ph, rating AS r, w, l, d FROM users WHERE w+l+d>0 AND NOT (ban=-1 OR ban>?) ORDER BY rating DESC, w DESC, lname ASC LIMIT 50", this.now());
                let me = null;
                const ln = await this.auth(req);
                if (ln) {
                    const m = this.one("SELECT name AS n, avatar AS a, phv AS ph, rating AS r, w, l, d FROM users WHERE lname=?", ln);
                    if (m && m.w + m.l + m.d > 0) {
                        m.rank = this.one("SELECT COUNT(*) AS c FROM users WHERE w+l+d>0 AND NOT (ban=-1 OR ban>?) AND (rating>? OR (rating=? AND w>?) OR (rating=? AND w=? AND lname<?))", this.now(), m.r, m.r, m.w, m.r, m.w, ln).c + 1;
                        const up = this.one("SELECT MIN(rating) AS r FROM users WHERE w+l+d>0 AND NOT (ban=-1 OR ban>?) AND rating>?", this.now(), m.r);
                        m.gap = up && up.r ? up.r - m.r : 0;
                        me = m;
                    }
                }
                return J({ top, me });
            }
            case "/api/report":
                return this.handleReport(req, body, J);
            case "/api/ping":
                return J({ ok: 1 });
            case "/api/live":
                return J(this.live());
            case "/api/admin/live":
            case "/api/admin/scan":
            case "/api/admin/pscore":
            case "/api/admin/pending":
            case "/api/admin/review":
            case "/api/admin/results":
            case "/api/admin/reports":
            case "/api/admin/act":
            case "/api/admin/user":
            case "/api/admin/stats":
            case "/api/admin/users":
            case "/api/admin/actions":
            case "/api/admin/ips":
            case "/api/admin/backup":
            case "/api/admin/broadcast":
                return this.handleAdmin(req, path, body, ip, J);
        }
        return J({ e: "nf" }, 404);
    }

    // وقتی مدل چک عکس روشنه، عکس تأییدشده همون لحظه برای همه دیده می‌شه؛ اگه مدل خاموشه، بعد از ۳ بازی (PHOTO_MIN_GAMES)
    minGames() { return this.nsfwOn() ? 0 : PHOTO_MIN_GAMES; }

    // ---------- اسکن روزانه‌ی همه‌ی عکس‌ها با مدل 640 ----------
    // فقط عکس‌هایی که از اسکن قبلی بعد آپلود/عوض شدن (phv != phs)؛ all=true همه رو از نو اسکن می‌کنه
    async scanPhotos(all = false) {
        if (this.scanning) return { busy: 1 };
        this.scanning = true;
        try {
            const rows = this.all("SELECT lname, photo, phv FROM users WHERE photo!='' AND ban!=-1" + (all ? "" : " AND phv!=phs"));
            const ver = new Map(rows.map((r) => [r.lname, r.phv]));
            const items = rows.map((r) => ({ id: r.lname, buf: Buffer.from(r.photo, "base64") }));
            let bad = 0;
            const done = await this.scanner(items, (ln, sc) => { if (this.scanVerdict(ln, sc, ver.get(ln))) bad++; });
            this.sql.exec("INSERT INTO settings (k,v) VALUES ('lastscan',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v", String(this.now()));
            return { scanned: done, total: items.length, removed: bad };
        } finally { this.scanning = false; }
    }
    // نتیجه‌ی اسکن یک عکس (از مدل روی همین سرور یا از اسکریپت بیرونی): نسخه‌ی عکس دیده‌شده ثبت می‌شه و اگه امتیاز بالا بود عکس حذف می‌شه
    scanVerdict(ln, sc, ver) {
        if (sc == null || !Number.isFinite(Number(sc))) return false;
        this.sql.exec("UPDATE users SET phs=? WHERE lname=? AND phv=?", ver, ln, ver);
        if (sc < NSFW_SCAN_THRESHOLD) {
            // نمره‌ی مشکوک ولی زیر آستانه: پاک نمی‌شه، برای تصمیم ادمین نگه داشته می‌شه
            this.sql.exec("UPDATE users SET phrev=? WHERE lname=? AND phv=?", NSFW_REVIEW_MIN > 0 && sc >= NSFW_REVIEW_MIN ? Number(sc) : 0, ln, ver);
            return false;
        }
        const u = this.one("SELECT photo, phh, phbad, phlock, phv FROM users WHERE lname=?", ln);
        if (!u || !u.photo || u.phv !== ver) return false;               // عکس بین اسکن و نتیجه عوض شده
        if (u.phh) this.sql.exec("INSERT OR IGNORE INTO badphotos (h, ts) VALUES (?,?)", u.phh, this.now());
        const n = (u.phbad || 0) + 1;
        this.sql.exec("UPDATE users SET photo='', phh='', phhid=0, phv=phv+1, phbad=?, phlock=?, phrev=0 WHERE lname=?", n, n >= 3 ? this.now() + 7 * 864e5 : u.phlock, ln);
        this.log("photo-scan", ln, "حذف شد، strike " + n + "، امتیاز " + Number(sc).toFixed(2));
        return true;
    }
    markScan() { this.sql.exec("INSERT INTO settings (k,v) VALUES ('lastscan',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v", String(this.now())); }
    lastScan() { const r = this.one("SELECT v FROM settings WHERE k='lastscan'"); return r ? Number(r.v) || 0 : 0; }

    // ---------- جشنواره و تخفیف (از پنل ادمین) ----------
    live() {
        const SKIN_IDS = ["ice", "fire", "violet", "jade", "rose", "yalda", "xmas"];
        let v = {};
        try { const r = this.one("SELECT v FROM settings WHERE k='live'"); if (r) v = JSON.parse(r.v); } catch { v = {}; }
        const t = this.now();
        const fest = ["yalda", "xmas"].includes(v.fest) && (!v.fu || v.fu > t) ? v.fest : "";
        const disc = {};
        if (!v.du || v.du > t) for (const id of SKIN_IDS) { const p = parseInt((v.disc || {})[id], 10); if (p >= 1 && p <= 90) disc[id] = p; }
        const msg = fest || Object.keys(disc).length ? this.cleanLine(v.msg, 80) : "";
        return { fest, fu: fest ? v.fu || 0 : 0, disc, du: Object.keys(disc).length ? v.du || 0 : 0, msg };
    }
    saveLive(b) {
        const SKIN_IDS = ["ice", "fire", "violet", "jade", "rose", "yalda", "xmas"];
        const t = this.now(), D = (x) => Math.max(0, Math.min(90, parseInt(x, 10) || 0));
        const fest = ["yalda", "xmas"].includes(b.fest) ? b.fest : "";
        const disc = {};
        for (const id of SKIN_IDS) { const p = D((b.disc || {})[id]); if (p) disc[id] = p; }
        const v = { fest, fu: fest && D(b.fd) ? t + D(b.fd) * 86400e3 : 0, disc, du: Object.keys(disc).length && D(b.dd) ? t + D(b.dd) * 86400e3 : 0, msg: this.cleanLine(b.msg, 80) };
        this.sql.exec("INSERT INTO settings (k,v) VALUES ('live',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v", JSON.stringify(v));
        this.log("live", "", JSON.stringify({ fest, disc }));
        return this.live();
    }

    // ---------- گزارش کاربران ----------
    cleanLine(x, n) {
        return String(x == null ? "" : x).replace(/[\u0000-\u001f\u007f<>]/g, "").trim().slice(0, n);
    }
    mutual(g, a, b) {
        const e = typeof g === "string" ? this.games.get(g) : null;
        return !!e && e.p[a] === b && e.p[b] === a;
    }
    async handleReport(req, body, J) {
        const me = await this.auth(req);
        if (!me) return J({ e: "auth" }, 401);
        const why = ["chat", "name", "photo", "cheat", "other"].includes(body.why) ? body.why : null;
        if (!why || typeof body.u !== "string" || !NAME_RE.test(body.u)) return J({ e: "bad" }, 400);
        const tgt = body.u.toLowerCase();
        if (tgt === me) return J({ e: "self" }, 400);
        if (!this.one("SELECT 1 AS x FROM users WHERE lname=?", tgt)) return J({ e: "nouser" }, 404);
        const al = this.allow("rp:" + me, [[3, 1 / 30], [8, 8 / 86400]]);
        if (!al.ok) return J({ e: "rate", wait: al.wait }, 429);
        const t = this.now();
        if (this.one("SELECT 1 AS x FROM reports WHERE rep=? AND tgt=? AND ts>?", me, tgt, t - 864e5)) return J({ ok: 1, dup: 1 });

        const ctx = (Array.isArray(body.ctx) ? body.ctx.slice(0, 6) : []).map((x) => this.cleanLine(x, 40)).filter(Boolean).join("\n");
        const ver = this.mutual(body.g, me, tgt) ? 1 : 0;
        this.sql.exec("INSERT INTO reports (ts,rep,tgt,why,ctx,ver) VALUES (?,?,?,?,?,?)", t, me, tgt, why, ctx, ver);
        this.sql.exec("DELETE FROM reports WHERE st!='open' AND ts<?", t - 90 * 864e5);

        // چند نفر مستقل گزارش کنن => هشدار خودکار (فقط هشدار؛ بن همیشه با ادمینه)
        const c = this.one("SELECT COUNT(DISTINCT rep) AS c FROM reports WHERE tgt=? AND st='open' AND ts>?", tgt, t - 7 * 864e5).c;
        const row = this.one("SELECT autow FROM users WHERE lname=?", tgt);
        if (c >= 3 && row && t - (row.autow || 0) > 3 * 864e5) {
            this.sql.exec("UPDATE users SET notice='auto', autow=? WHERE lname=?", t, tgt);
            this.sendTo(tgt, { k: "notice", text: "auto" });
        }
        if (why === "photo") {                                                                       // ۲ گزارش مستقل => عکس تا بررسی ادمین مخفی می‌شه
            const pc = this.one("SELECT COUNT(DISTINCT rep) AS c FROM reports WHERE tgt=? AND why='photo' AND st='open' AND ts>?", tgt, t - 7 * 864e5).c;
            const pr = this.one("SELECT photo!='' AS has, phhid FROM users WHERE lname=?", tgt);
            if (pc >= 2 && pr && pr.has && !pr.phhid) {
                this.sql.exec("UPDATE users SET phhid=1, phv=phv+1 WHERE lname=?", tgt);
                this.log("photo-autohide", tgt, pc + " reports");
                this.pushWithFriends(tgt);
            }
        }
        return J({ ok: 1 });
    }

    // ---------- پنل ادمین ----------
    async handleAdmin(req, path, body, ip, J) {
        if (this.adminKey.length < 12) return J({ e: "nf" }, 404);
        const h = this.hits.get("adf:" + ip), t = this.now();
        if (h && h.n > 8 && t - h.t < 600e3) return J({ e: "rate" }, 429);
        if (!same(req.headers.get("X-Admin-Key") || "", this.adminKey)) {
            this.limited("adf:" + ip, 8, 600e3);
            return J({ e: "auth" }, 401);
        }
        const url = new URL(req.url);
        const rows = (q, ...a) => this.all(q, ...a);

        if (path === "/api/admin/reports") {
            const rs = rows("SELECT id, ts, rep, tgt, why, ctx, ver FROM reports WHERE st='open' ORDER BY ts DESC LIMIT 300");
            const by = new Map();
            for (const r of rs) {
                let g = by.get(r.tgt);
                if (!g) {
                    const u = this.one("SELECT name, warns, ban, banwhy, autow, rating, w, l, d FROM users WHERE lname=?", r.tgt) || {};
                    g = { tgt: r.tgt, name: u.name || r.tgt, warns: u.warns || 0, ban: u.ban || 0, banwhy: u.banwhy || "", auto: !!u.autow, rating: u.rating, games: (u.w || 0) + (u.l || 0) + (u.d || 0), list: [], reps: new Set() };
                    by.set(r.tgt, g);
                }
                g.list.push({ id: r.id, ts: r.ts, rep: r.rep, why: r.why, ctx: r.ctx, ver: r.ver });
                g.reps.add(r.rep);
            }
            const out = [...by.values()].map((g) => ({ ...g, reps: g.reps.size })).sort((a, b) => b.reps - a.reps || b.list.length - a.list.length);
            const banned = rows("SELECT name, ban, banwhy FROM users WHERE ban=-1 OR ban>? ORDER BY name", t);
            return J({ reports: out, banned, now: t });
        }
        if (path === "/api/admin/stats") {
            const day = t - 864e5;
            const c = (q, ...a) => this.one(q, ...a).c;
            let online = 0;
            for (const [, set] of this.online) if (set.size) online++;
            return J({
                users: c("SELECT COUNT(*) AS c FROM users"), online,
                signups: c("SELECT COUNT(*) AS c FROM users WHERE created>?", day),
                games: c("SELECT COALESCE(SUM(n),0) AS c FROM pairs WHERE k LIKE ?", "%|" + Math.floor(t / 864e5)),
                reports: c("SELECT COUNT(*) AS c FROM reports WHERE st='open'"),
                bans: c("SELECT COUNT(*) AS c FROM users WHERE ban=-1 OR ban>?", t),
            });
        }
        if (path === "/api/admin/users") {
            const q = String(url.searchParams.get("q") || "").toLowerCase().replace(/[^a-z0-9_]/g, "").slice(0, 16);
            const rs = rows("SELECT name, lname, rating, w, l, d, created, warns, ban, seen, iph FROM users WHERE lname LIKE ? ORDER BY created DESC LIMIT 100", "%" + q + "%");
            return J({ users: rs.map((u) => ({ name: u.name, rating: u.rating, games: u.w + u.l + u.d, created: u.created, warns: u.warns, ban: u.ban, seen: this.isOnline(u.lname) ? t : u.seen, on: this.isOnline(u.lname) })), now: t });
        }
        if (path === "/api/admin/actions") {
            return J({ actions: rows("SELECT ts, act, tgt, info FROM actions ORDER BY id DESC LIMIT 200") });
        }
        if (path === "/api/admin/ips") {
            // حساب‌هایی که با یه IP (هش‌شده) ساخته شدن؛ ممکنه اینترنت اشتراکی/موبایل باشه و بی‌گناه
            const g = rows("SELECT iph, COUNT(*) AS n FROM users WHERE iph!='' GROUP BY iph HAVING n>1 ORDER BY n DESC LIMIT 50");
            return J({ groups: g.map((x) => ({ n: x.n, names: rows("SELECT name FROM users WHERE iph=? LIMIT 20", x.iph).map((r) => r.name) })) });
        }
        if (path === "/api/admin/backup") {
            const dump = {};
            for (const tb of ["users", "friends", "requests", "pairs", "reports", "actions"]) dump[tb] = rows("SELECT * FROM " + tb);
            for (const u of dump.users) { delete u.salt; delete u.hash; }   // رمزها توی بکاپ نیست
            return J({ at: t, ...dump });
        }
        if (path === "/api/admin/pending") {                                              // برای اسکریپت اسکن روی کامپیوتر: عکس‌های اسکن‌نشده
            const rows = this.all("SELECT lname, photo, phv FROM users WHERE photo!='' AND ban!=-1 AND phv!=phs LIMIT 100");
            const left = this.one("SELECT COUNT(*) AS n FROM users WHERE photo!='' AND ban!=-1 AND phv!=phs");
            return J({ items: rows.map((r) => ({ u: r.lname, v: r.phv, d: r.photo })), left: left ? left.n : 0, threshold: NSFW_SCAN_THRESHOLD });
        }
        if (path === "/api/admin/review") {                                              // عکس‌های نمره‌ی مشکوک (بین حد بررسی و حذف خودکار): ادمین تصمیم می‌گیره
            if (req.method === "GET") {
                const rows = this.all("SELECT lname, phrev, phv FROM users WHERE phrev>0 AND photo!='' ORDER BY phrev DESC LIMIT 100");
                return J({ items: rows.map((r) => ({ u: r.lname, s: r.phrev, v: r.phv })), threshold: NSFW_SCAN_THRESHOLD, min: NSFW_REVIEW_MIN });
            }
            const ln = String(body.u || "").toLowerCase();
            const u = this.one("SELECT photo, phh, phbad, phlock FROM users WHERE lname=?", ln);
            if (!u) return J({ e: "nouser" }, 404);
            if (body.act === "del") {
                if (u.phh) this.sql.exec("INSERT OR IGNORE INTO badphotos (h, ts) VALUES (?,?)", u.phh, this.now());
                const n = (u.phbad || 0) + 1;
                this.sql.exec("UPDATE users SET photo='', phh='', phhid=0, phv=phv+1, phbad=?, phlock=?, phrev=0 WHERE lname=?", n, n >= 3 ? this.now() + 7 * 864e5 : u.phlock, ln);
                this.log("photo-review", ln, "حذف شد با تصمیم ادمین، strike " + n);
                return J({ ok: 1 });
            }
            if (body.act === "keep") { this.sql.exec("UPDATE users SET phrev=0 WHERE lname=?", ln); this.log("photo-review", ln, "نگه داشته شد با تصمیم ادمین"); return J({ ok: 1 }); }
            return J({ e: "bad" }, 400);
        }
        if (path === "/api/admin/results") {
            let removed = 0;
            for (const x of (Array.isArray(body.r) ? body.r : []).slice(0, 200)) if (this.scanVerdict(String(x.u || "").toLowerCase(), Number(x.s), parseInt(x.v, 10))) removed++;
            this.markScan();
            return J({ ok: 1, removed });
        }
        if (path === "/api/admin/pscore") {                                              // نمره‌ی مدل برای عکس ذخیره‌شده‌ی یک کاربر (برای تنظیم آستانه)
            const r = this.one("SELECT photo FROM users WHERE lname=?", String(body.u || "").toLowerCase());
            if (!r || !r.photo) return J({ e: "nophoto" }, 404);
            const nv = await this.nsfw(Buffer.from(r.photo, "base64"));
            const det = await nudityDetail(Buffer.from(r.photo, "base64"));
            return J({ score: nv ? nv.score : null, bad: nv ? !!nv.bad : null, threshold: NSFW_THRESHOLD, model: nsfwStatus().fast, seen: det });
        }
        if (path === "/api/admin/scan") {
            if (req.method === "POST") { this.scanPhotos(!!body.all).then((r) => console.log("[nsfw] اسکن دستی:", JSON.stringify(r))); return J({ ok: 1, started: 1 }); }
            return J({ last: this.lastScan(), busy: !!this.scanning, nsfw: nsfwStatus() });
        }
        if (path === "/api/admin/live") {
            if (req.method === "POST") return J({ ok: 1, live: this.saveLive(body) });
            return J({ live: this.live() });
        }
        if (path === "/api/admin/broadcast") {
            const text = this.cleanLine(body.text, 200);
            if (!text) return J({ e: "bad" }, 400);
            let n = 0;
            for (const [, set] of this.online) for (const s of set) { s.send({ k: "announce", text }); n++; }
            this.log("broadcast", "", text);
            return J({ ok: 1, n });
        }
        if (path === "/api/admin/user") {
            const q = String(url.searchParams.get("u") || "");
            if (!NAME_RE.test(q)) return J({ e: "bad" }, 400);
            const u = this.one("SELECT name, warns, ban, banwhy, rating, w, l, d, created, phv, photo!='' AS hasph, photo AS pimg, phhid, phbad, phlock FROM users WHERE lname=?", q.toLowerCase());
            if (!u) return J({ e: "nouser" }, 404);
            const past = rows("SELECT ts, why, st, ctx FROM reports WHERE tgt=? ORDER BY ts DESC LIMIT 15", q.toLowerCase());
            return J({ user: u, past, online: this.isOnline(q.toLowerCase()) });
        }
        // /api/admin/act
        if (typeof body.u !== "string" || !NAME_RE.test(body.u)) return J({ e: "bad" }, 400);
        const ln = body.u.toLowerCase();
        if (!this.one("SELECT 1 AS x FROM users WHERE lname=?", ln)) return J({ e: "nouser" }, 404);
        const text = this.cleanLine(body.text, 200);
        const a = body.a;
        const close = (st) => this.sql.exec("UPDATE reports SET st=? WHERE tgt=? AND st='open'", st, ln);
        if (a === "warn") {
            if (!text) return J({ e: "bad" }, 400);
            this.sql.exec("UPDATE users SET warns=warns+1, notice=? WHERE lname=?", text, ln);
            this.sendTo(ln, { k: "notice", text });
            close("warn");
        } else if (a === "ban") {
            const days = Math.max(0, Math.min(3650, parseInt(body.days, 10) || 0));
            const until = days > 0 ? t + days * 864e5 : -1;
            this.sql.exec("UPDATE users SET ban=?, banwhy=? WHERE lname=?", until, text, ln);
            this.sql.exec("DELETE FROM sessions WHERE lname=?", ln);
            for (const s of [...(this.online.get(ln) || [])]) s.close();
            close("ban");
        } else if (a === "unban") {
            this.sql.exec("UPDATE users SET ban=0, banwhy='' WHERE lname=?", ln);
        } else if (a === "clearwarn") {
            this.sql.exec("UPDATE users SET warns=0, notice='' WHERE lname=?", ln);
        } else if (a === "dismiss") {
            close("dismiss");
        } else if (a === "nophoto") {
            const pr = this.one("SELECT phh FROM users WHERE lname=?", ln);
            if (pr && pr.phh) this.sql.exec("INSERT OR IGNORE INTO badphotos (h, ts) VALUES (?,?)", pr.phh, this.now());
            this.sql.exec("UPDATE users SET photo='', phh='', phhid=0, phbad=phbad+1, phv=phv+1 WHERE lname=?", ln);
            this.sql.exec("UPDATE users SET phlock=? WHERE lname=? AND phbad>=3", this.now() + 7 * 864e5, ln);
            this.pushWithFriends(ln);
        } else if (a === "clearph") {                                                    // پاک کردن strikeها و قفل عکس
            this.sql.exec("UPDATE users SET phbad=0, phlock=0 WHERE lname=?", ln);
        } else if (a === "okphoto") {
            this.sql.exec("UPDATE users SET phhid=0, phv=phv+1 WHERE lname=?", ln);
            this.pushWithFriends(ln);
        } else if (a === "reset") {
            this.sql.exec("UPDATE users SET rating=1000, w=0, l=0, d=0 WHERE lname=?", ln);
        } else if (a === "delete") {
            const friends = this.all("SELECT b FROM friends WHERE a=?", ln).map((r) => r.b);
            for (const q of ["DELETE FROM users WHERE lname=?", "DELETE FROM sessions WHERE lname=?", "DELETE FROM friends WHERE a=? OR b=?", "DELETE FROM requests WHERE f=? OR t=?"]) {
                this.sql.exec(q, ...(q.includes("OR") ? [ln, ln] : [ln]));
            }
            for (const s of [...(this.online.get(ln) || [])]) s.close();
            friends.forEach((f) => this.pushState(f));
            this.log(a, ln, text);
            return J({ ok: 1 });
        } else return J({ e: "bad" }, 400);
        this.log(a, ln, text);
        this.pushWithFriends(ln);
        return J({ ok: 1 });
    }

    log(act, tgt, info) {
        this.sql.exec("INSERT INTO actions (ts,act,tgt,info) VALUES (?,?,?,?)", this.now(), act, tgt || "", String(info || "").slice(0, 200));
        this.sql.exec("DELETE FROM actions WHERE ts<?", this.now() - 180 * 864e5);
    }

    me(ln) {
        const r = this.one("SELECT name, avatar, phv, skj, rating, w, l, d, photo, email FROM users WHERE lname=?", ln);
        return r && { em: !!r.email, name: r.name, avatar: r.avatar, ph: r.phv, pimg: r.photo ? "data:image/jpeg;base64," + r.photo : "", sk: r.skj, rating: r.rating, w: r.w, l: r.l, d: r.d };
    }
    async newSession(ln) {
        const t = rand(32);
        this.sql.exec("DELETE FROM sessions WHERE exp<?", this.now());
        this.sql.exec("INSERT INTO sessions (th,lname,exp) VALUES (?,?,?)", await sha256(t), ln, this.now() + SESSION_DAYS * 864e5);
        return t;
    }
    async lookup(token) {
        if (typeof token !== "string" || token.length !== 64) return null;
        const r = this.one("SELECT lname, exp FROM sessions WHERE th=?", await sha256(token));
        if (!r || r.exp <= this.now()) return null;
        const b = this.one("SELECT ban FROM users WHERE lname=?", r.lname);
        return b && !(b.ban === -1 || b.ban > this.now()) ? r.lname : null;
    }
    auth(req) { return this.lookup((req.headers.get("Authorization") || "").slice(7)); }

    // ---------- شبکه‌ی اجتماعی (WebSocket) ----------
    add(sock) {
        sock.user = null;
        sock.winStart = this.now();
        sock.winCount = 0;
    }
    sendTo(ln, obj) { for (const s of this.online.get(ln) || []) s.send(obj); }
    isOnline(ln) { return (this.online.get(ln) || new Set()).size > 0; }

    stateOf(ln) {
        const friends = this.all("SELECT u.name AS u, u.avatar AS a, u.phv AS ph, u.rating AS r, u.lname AS ln FROM friends f JOIN users u ON u.lname=f.b WHERE f.a=? ORDER BY u.name", ln)
            .map((x) => ({ u: x.u, a: x.a, ph: x.ph, r: x.r, on: this.isOnline(x.ln) }));
        const incoming = this.all("SELECT u.name AS u, u.avatar AS a, u.phv AS ph FROM requests q JOIN users u ON u.lname=q.f WHERE q.t=?", ln);
        const outgoing = this.all("SELECT u.name AS u FROM requests q JOIN users u ON u.lname=q.t WHERE q.f=?", ln).map((x) => x.u);
        return { k: "state", friends, incoming, outgoing, me: this.me(ln) };
    }
    pushState(ln) { if (this.isOnline(ln)) this.sendTo(ln, this.stateOf(ln)); }
    pushWithFriends(ln) {
        this.pushState(ln);
        for (const f of this.all("SELECT b FROM friends WHERE a=?", ln)) this.pushState(f.b);
    }

    async onMessage(sock, text) {
        if (typeof text !== "string" || text.length > 1024) return;
        const t = this.now();
        if (t - sock.winStart > 1000) { sock.winStart = t; sock.winCount = 0; }
        if (++sock.winCount > 20) { sock.close(); return; }
        let m;
        try { m = JSON.parse(text); } catch (e) { return; }
        if (!m || typeof m !== "object") return;

        if (m.k === "ping") { sock.send({ k: "pong" }); return; }

        if (!sock.user) {
            if (m.k !== "auth") return;
            const ln = await this.lookup(m.token);
            if (!ln) { sock.send({ k: "auth-fail" }); return; }
            if (sock.user) return;
            sock.user = ln;
            let set = this.online.get(ln);
            if (!set) this.online.set(ln, (set = new Set()));
            set.add(sock);
            sock.send(this.stateOf(ln));
            this.pushWithFriends(ln);
            const nt = this.one("SELECT notice FROM users WHERE lname=?", ln);
            if (nt && nt.notice) sock.send({ k: "notice", text: nt.notice });
            return;
        }

        const me = sock.user;
        const other = (typeof m.u === "string" && NAME_RE.test(m.u)) ? this.one("SELECT lname, name FROM users WHERE lname=?", m.u.toLowerCase()) : null;

        switch (m.k) {
            case "friend-add": {
                if (!this.allow("fa:" + me, [[5, 1 / 10], [30, 30 / 3600]]).ok) { sock.send({ k: "err", c: "rate" }); return; }
                if (!other) { sock.send({ k: "err", c: "nouser" }); return; }
                if (other.lname === me) { sock.send({ k: "err", c: "self" }); return; }
                if (this.one("SELECT 1 AS x FROM friends WHERE a=? AND b=?", me, other.lname)) { sock.send({ k: "err", c: "already" }); return; }
                if (this.one("SELECT 1 AS x FROM requests WHERE f=? AND t=?", other.lname, me)) { this.befriend(me, other.lname); return; }
                if (this.all("SELECT 1 FROM requests WHERE f=?", me).length >= MAX_OUT) { sock.send({ k: "err", c: "limit" }); return; }
                this.sql.exec("INSERT OR IGNORE INTO requests (f,t) VALUES (?,?)", me, other.lname);
                sock.send({ k: "err", c: "sent" });
                this.pushState(me); this.pushState(other.lname);
                return;
            }
            case "friend-accept":
                if (other && this.one("SELECT 1 AS x FROM requests WHERE f=? AND t=?", other.lname, me)) this.befriend(me, other.lname);
                return;
            case "friend-decline":
            case "friend-cancel":
                if (!other) return;
                this.sql.exec("DELETE FROM requests WHERE (f=? AND t=?) OR (f=? AND t=?)", other.lname, me, me, other.lname);
                this.pushState(me); this.pushState(other.lname);
                return;
            case "friend-remove":
                if (!other) return;
                this.sql.exec("DELETE FROM friends WHERE (a=? AND b=?) OR (a=? AND b=?)", me, other.lname, other.lname, me);
                this.pushState(me); this.pushState(other.lname);
                return;
            case "invite": {
                if (!other || typeof m.room !== "string" || !ROOM_RE.test(m.room)) return;
                if (!this.one("SELECT 1 AS x FROM friends WHERE a=? AND b=?", me, other.lname)) return;
                if (!this.isOnline(other.lname)) { sock.send({ k: "invite-fail", u: other.name }); return; }
                const meRow = this.me(me);
                this.sendTo(other.lname, { k: "invite", from: meRow.name, a: meRow.avatar, ph: meRow.ph, room: m.room });
                return;
            }
            case "invite-decline": {
                if (!other || !this.one("SELECT 1 AS x FROM friends WHERE a=? AND b=?", me, other.lname)) return;
                this.sendTo(other.lname, { k: "invite-declined", from: this.me(me).name, why: m.why === "busy" ? "busy" : "no" });
                return;
            }
            case "result":
                this.onResult(sock, me, m);
                return;
            case "notice-ok":
                this.sql.exec("UPDATE users SET notice='' WHERE lname=?", me);
                return;
            case "game": {            // «من توی بازی g هستم و حریفم فلانیه»
                if (typeof m.g !== "string" || !GID_RE.test(m.g) || typeof m.opp !== "string" || !NAME_RE.test(m.opp)) return;
                const t = this.now();
                if (this.games.size > 2000) for (const [k, v] of this.games) if (t - v.t > 2 * 3600e3) this.games.delete(k);
                if (this.games.size > 4000) this.games.clear();
                let e = this.games.get(m.g);
                if (!e) this.games.set(m.g, (e = { t, p: {} }));
                if (Object.keys(e.p).length < 2 || e.p[me]) e.p[me] = m.opp.toLowerCase();
                return;
            }
            case "leave": this.onLeave(me, m); return;
            case "forfeit-claim": this.onClaim(me, m); return;
            case "still-here": this.onStill(me, m); return;
            case "left": this.onLeft(me, m); return;
            case "peek": {            // پروفایل حریف (فقط اگه هر دو نفر هویتشون توی همون بازی تأیید شده باشه)
                if (!other || !this.mutual(m.g, me, other.lname)) { sock.send({ k: "peek", u: typeof m.u === "string" ? m.u : "", ok: false }); return; }
                const p = this.one("SELECT name, avatar, phv, rating, w, l, d FROM users WHERE lname=?", other.lname);
                let rel = "none";
                if (this.one("SELECT 1 AS x FROM friends WHERE a=? AND b=?", me, other.lname)) rel = "friend";
                else if (this.one("SELECT 1 AS x FROM requests WHERE f=? AND t=?", me, other.lname)) rel = "sent";
                else if (this.one("SELECT 1 AS x FROM requests WHERE f=? AND t=?", other.lname, me)) rel = "incoming";
                sock.send({ k: "peek", u: p.name, ok: true, p: { n: p.name, a: p.avatar, ph: p.phv, r: p.rating, w: p.w, l: p.l, d: p.d }, rel });
                return;
            }
        }
    }

    befriend(a, b) {
        if (this.all("SELECT 1 FROM friends WHERE a=?", a).length >= MAX_FRIENDS || this.all("SELECT 1 FROM friends WHERE a=?", b).length >= MAX_FRIENDS) {
            this.sendTo(a, { k: "err", c: "limit" });
            return;
        }
        this.sql.exec("DELETE FROM requests WHERE (f=? AND t=?) OR (f=? AND t=?)", a, b, b, a);
        this.sql.exec("INSERT OR IGNORE INTO friends (a,b) VALUES (?,?)", a, b);
        this.sql.exec("INSERT OR IGNORE INTO friends (a,b) VALUES (?,?)", b, a);
        this.pushState(a); this.pushState(b);
    }

    // نتیجه فقط وقتی حساب میشه که هر دو بازیکن نتیجه‌ی هماهنگ گزارش کنن
    onResult(sock, me, m) {
        if (typeof m.g !== "string" || !GID_RE.test(m.g) || typeof m.opp !== "string" || !NAME_RE.test(m.opp)) return;
        if (!["win", "loss", "draw"].includes(m.res)) return;
        const opp = m.opp.toLowerCase();
        if (opp === me || !this.one("SELECT 1 AS x FROM users WHERE lname=?", opp)) return;

        const t = this.now();
        for (const [k, v] of this.pending) if (t - v.t > 600e3) this.pending.delete(k);

        const key = m.g;
        const mine = { u: me, opp, res: m.res, t };
        const theirs = this.pending.get(key + "|" + opp);
        this.pending.set(key + "|" + me, mine);
        if (!theirs || theirs.opp !== me) return;
        const ok = (mine.res === "win" && theirs.res === "loss") || (mine.res === "loss" && theirs.res === "win") || (mine.res === "draw" && theirs.res === "draw");
        this.pending.delete(key + "|" + me);
        this.pending.delete(key + "|" + opp);
        if (!ok) return;

        this.applyResult(me, opp, mine.res, key, 0);
    }

    // اعمال نتیجه روی امتیاز. resA: نتیجه‌ی بازیکن a (win/loss/draw). forfeit=1 یعنی ترک بازی
    applyResult(me, opp, resA, key, forfeit) {
        const t = this.now();
        if (this.done.has(key)) return false;
        for (const [k, v] of this.done) if (t - v > 3600e3) this.done.delete(k);
        const day = Math.floor(t / 864e5);
        const pk = [me, opp].sort().join("|") + "|" + day;
        const pr = this.one("SELECT n FROM pairs WHERE k=?", pk);
        if (pr && pr.n >= RATED_PER_PAIR_PER_DAY) {
            this.sendTo(me, { k: "err", c: "capped" }); this.sendTo(opp, { k: "err", c: "capped" });
            return false;
        }
        this.done.set(key, t);
        this.sql.exec("INSERT INTO pairs (k,n) VALUES (?,1) ON CONFLICT(k) DO UPDATE SET n=n+1", pk);
        this.sql.exec("DELETE FROM pairs WHERE k NOT LIKE ?", "%|" + day);

        const A = this.me(me), B = this.me(opp);
        if (!A || !B) return false;
        const sa = resA === "win" ? 1 : resA === "draw" ? 0.5 : 0;
        const ea = 1 / (1 + Math.pow(10, (B.rating - A.rating) / 400));
        const da = Math.round(K * (sa - ea));
        const inv = resA === "win" ? "loss" : resA === "loss" ? "win" : "draw";
        const col = (res) => (res === "win" ? "w" : res === "loss" ? "l" : "d");
        this.sql.exec(`UPDATE users SET rating=MAX(100, rating+?), ${col(resA)}=${col(resA)}+1 WHERE lname=?`, da, me);
        this.sql.exec(`UPDATE users SET rating=MAX(100, rating+?), ${col(inv)}=${col(inv)}+1 WHERE lname=?`, -da, opp);
        this.sendTo(me, forfeit ? { k: "result-applied", d: da, f: 1 } : { k: "result-applied", d: da });
        this.sendTo(opp, forfeit ? { k: "result-applied", d: -da, f: 1 } : { k: "result-applied", d: -da });
        this.pushWithFriends(me); this.pushWithFriends(opp);
        return true;
    }

    // ترک بازی: leaver می‌بازه، مقابلش می‌بره. key مثل "gid-round"
    forfeit(leaver, winner, key) {
        this.claims.delete(key);
        this.applyResult(winner, leaver, "win", key, 1);
    }
    baseGame(key) { return String(key).replace(/-\d{1,3}$/, ""); }

    onLeave(me, m) {
        if (typeof m.g !== "string" || !GID_RE.test(m.g) || typeof m.opp !== "string" || !NAME_RE.test(m.opp)) return;
        const opp = m.opp.toLowerCase();
        if (opp === me || !this.mutual(this.baseGame(m.g), me, opp)) return;
        this.forfeit(me, opp, m.g);
    }
    onClaim(me, m) {
        if (typeof m.g !== "string" || !GID_RE.test(m.g) || typeof m.opp !== "string" || !NAME_RE.test(m.opp)) return;
        const opp = m.opp.toLowerCase();
        if (opp === me || !this.mutual(this.baseGame(m.g), me, opp) || this.done.has(m.g)) return;
        const t = this.now();
        const other = this.claims.get(m.g);
        if (other && other.by === opp) { this.claims.delete(m.g); return; }   // هر دو ادعا کردن: هیچ‌کس برنده نیست
        if (other) return;
        const c = { by: me, opp, t };
        this.claims.set(m.g, c);
        this.sendTo(opp, { k: "forfeit-check", g: m.g });
        const tm = setTimeout(() => { if (this.claims.get(m.g) === c) this.forfeit(opp, me, m.g); }, 8000);
        if (tm.unref) tm.unref();
    }
    onStill(me, m) {
        const c = typeof m.g === "string" ? this.claims.get(m.g) : null;
        if (c && c.opp === me) this.claims.delete(m.g);
    }
    onLeft(me, m) {
        const c = typeof m.g === "string" ? this.claims.get(m.g) : null;
        if (c && c.opp === me) this.forfeit(me, c.by, m.g);
    }

    onClose(sock) {
        if (!sock.user) return;
        this.sql.exec("UPDATE users SET seen=? WHERE lname=?", this.now(), sock.user);
        const set = this.online.get(sock.user);
        if (set) { set.delete(sock); if (!set.size) this.online.delete(sock.user); }
        if (!this.isOnline(sock.user)) for (const f of this.all("SELECT b FROM friends WHERE a=?", sock.user)) this.pushState(f.b);
        sock.user = null;
    }
}
