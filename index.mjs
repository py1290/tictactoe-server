// سرور بازی دوز برای Railway (یا هر سرور Node.js ۲۲.۱۳ به بالا).
// بدون هیچ پکیج اضافه: HTTP + WebSocket + دیتابیس SQLite داخلی Node.
//   /ws       -> سرور واسط بازی آنلاین
//   /social   -> دوستان، دعوت
//   /api/...  -> حساب کاربری و رتبه‌بندی
import http from "node:http";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Hub } from "./hub.mjs";
import { App } from "./app.mjs";
import { warmup as nsfwWarmup } from "./nsfw.mjs";

const PORT = Number(process.env.PORT) || 8080;
const DB_PATH = process.env.DB_PATH || "./data/ttt.db";
// سایت‌هایی که اجازه‌ی اتصال دارن (با ENV اسم ALLOWED_ORIGINS می‌شه عوض کرد، با کاما جدا)
const ALLOWED = (process.env.ALLOWED_ORIGINS ||
    "https://py1290.github.io,https://localhost,http://localhost,capacitor://localhost")
    .split(",").map((s) => s.trim()).filter(Boolean);
const originOk = (o) => ALLOWED.includes(o);

// ---------- دیتابیس ----------
if (DB_PATH !== ":memory:") fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
const db = new DatabaseSync(DB_PATH);
try { db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;"); } catch (e) {}
const sql = {
    exec(q, ...a) {
        const st = db.prepare(q);
        if (/^\s*(select|with)/i.test(q)) { const rows = st.all(...a); return { toArray: () => rows }; }
        st.run(...a); return { toArray: () => [] };
    },
};
let ADMIN_HTML = "";
try { ADMIN_HTML = fs.readFileSync(new URL("./admin.html", import.meta.url), "utf8"); } catch (e) {}
const hub = new Hub();
const app = new App(sql, {
    originOk,
    adminKey: process.env.ADMIN_KEY || "",            // رمز پنل ادمین (حداقل ۱۲ حرف)
    badWords: (process.env.BAD_WORDS || "").split(",").map((x) => x.trim()).filter(Boolean),
});

nsfwWarmup();
// اسکن روزانه‌ی همه‌ی عکس‌ها (مدل 640). زمان آخرین اسکن توی دیتابیسه، پس با هر دیپلوی دوباره اسکن نمی‌شه.
function planScan() {
    const DAY = 864e5;
    if (!app.lastScan()) app.markScan();            // اولین بار اسکن خودکار نمی‌شه (رم)؛ ۲۴ ساعت بعد یا با دکمه‌ی پنل
    const wait = Math.max(5 * 60e3, app.lastScan() + DAY - Date.now());
    setTimeout(async () => {
        try { console.log("[nsfw] اسکن روزانه:", JSON.stringify(await app.scanPhotos())); } catch (e) { console.log("[nsfw] اسکن روزانه خطا:", e.message); }
        if (process.env.NSFW_SCAN_AUTO !== "0") planScan();          // NSFW_SCAN_AUTO=0 → اسکن خودکار روی سرور خاموش (وقتی اسکن رو روی کامپیوتر انجام می‌دی)
    }, Math.min(wait, 2 ** 31 - 1)).unref?.();
}
planScan();                                       // مدل چک عکس (اگه باشه) از همون اول لود می‌شه و وضعیتش توی لاگ نوشته می‌شه

const clientIp = (q) => String(q.headers["x-real-ip"] || String(q.headers["x-forwarded-for"] || "").split(",")[0].trim() || q.socket.remoteAddress || "local");

// ---------- HTTP ----------
const srv = http.createServer(async (q, r) => {
    try {
        const url = new URL(q.url, "http://x");
        // پنل ادمین: از همین سرور سرو میشه (روی سایت بازی نیست). فقط با ADMIN_KEY کار می‌کنه.
        if (url.pathname === "/admin" && ADMIN_HTML && (process.env.ADMIN_KEY || "").length >= 12) {
            r.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Robots-Tag": "noindex", "Content-Security-Policy": "default-src 'self'; img-src 'self' data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; frame-ancestors 'none'" });
            return r.end(ADMIN_HTML);
        }
        if (!url.pathname.startsWith("/api/")) {
            r.writeHead(200, { "Content-Type": "text/plain" });
            return r.end("tictactoe server is running");
        }
        const chunks = []; let size = 0;
        const CAP = url.pathname === "/api/photo" ? 90000 : url.pathname === "/api/admin/results" ? 30000 : 16384;   // عکس پروفایل با نسخه‌ی ۳۲۰ پیکسلی بزرگ‌تره
        for await (const c of q) { size += c.length; if (size > CAP) { r.writeHead(413); return r.end(); } chunks.push(c); }
        const headers = {};
        for (const [k, v] of Object.entries(q.headers)) headers[k] = Array.isArray(v) ? v.join(",") : v;
        headers["cf-connecting-ip"] = clientIp(q);
        // درخواست‌های پنل ادمین از خود همین سرور میان؛ هدر Origin‌شون رو نادیده می‌گیریم
        if (url.pathname.startsWith("/api/admin/") && headers.origin && headers.host && /^https?:\/\/([^/]+)$/.test(headers.origin) && headers.origin.split("//")[1] === headers.host) delete headers.origin;
        const req = new Request("http://x" + q.url, {
            method: q.method, headers,
            body: ["GET", "HEAD", "OPTIONS"].includes(q.method) ? undefined : Buffer.concat(chunks),
        });
        const res = await app.handleHttp(req);
        r.writeHead(res.status, Object.fromEntries(res.headers));
        r.end(Buffer.from(await res.arrayBuffer()));
    } catch (e) {
        console.error(e);
        try { r.writeHead(500); r.end("error"); } catch (_) {}
    }
});

// ---------- WebSocket (RFC 6455، خودمون نوشتیم تا پکیج لازم نباشه) ----------
const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const MAX_PAYLOAD = 8192;

function encode(op, payload) {
    const len = payload.length;
    let h;
    if (len < 126) h = Buffer.from([0x80 | op, len]);
    else if (len < 65536) h = Buffer.from([0x80 | op, 126, len >> 8, len & 255]);
    else { h = Buffer.alloc(10); h[0] = 0x80 | op; h[1] = 127; h.writeBigUInt64BE(BigInt(len), 2); }
    return Buffer.concat([h, payload]);
}

srv.on("upgrade", (req, socket) => {
    const origin = req.headers.origin;
    const pathname = new URL(req.url, "http://x").pathname;
    const key = req.headers["sec-websocket-key"];
    if (!key || (origin && !originOk(origin)) || (pathname !== "/ws" && pathname !== "/social")) {
        socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n"); return socket.destroy();
    }
    const acc = crypto.createHash("sha1").update(key + GUID).digest("base64");
    socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: " + acc + "\r\n\r\n");
    socket.setNoDelay(true);

    const social = pathname === "/social";
    let alive = true, closed = false;
    const sock = {
        send(o) { if (!closed) try { socket.write(encode(1, Buffer.from(JSON.stringify(o)))); } catch (e) {} },
        close() { if (closed) return; try { socket.write(encode(8, Buffer.alloc(0))); socket.end(); } catch (e) {} },
    };
    const gone = () => {
        if (closed) return; closed = true; clearInterval(timer);
        try { social ? app.onClose(sock) : hub.onClose(sock); } catch (e) {}
        socket.destroy();
    };
    // هر ۲۵ ثانیه ping می‌فرستیم تا اتصال نمیره و اتصال مرده پاک بشه
    const timer = setInterval(() => {
        if (!alive) return gone();
        alive = false;
        try { socket.write(encode(9, Buffer.alloc(0))); } catch (e) { gone(); }
    }, 25000);

    social ? app.add(sock) : hub.add(sock);

    let buf = Buffer.alloc(0), frag = null;
    socket.on("data", (d) => {
        buf = Buffer.concat([buf, d]);
        for (;;) {
            if (buf.length < 2) return;
            const fin = (buf[0] & 0x80) !== 0, op = buf[0] & 15, masked = (buf[1] & 0x80) !== 0;
            let len = buf[1] & 127, off = 2;
            if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
            else if (len === 127) { if (buf.length < 10) return; const big = buf.readBigUInt64BE(2); if (big > BigInt(MAX_PAYLOAD)) return gone(); len = Number(big); off = 10; }
            if (len > MAX_PAYLOAD || !masked) return gone();
            if (buf.length < off + 4 + len) return;
            const mask = buf.subarray(off, off + 4);
            const pl = Buffer.from(buf.subarray(off + 4, off + 4 + len));
            for (let i = 0; i < len; i++) pl[i] ^= mask[i & 3];
            buf = buf.subarray(off + 4 + len);

            if (op === 8) { sock.close(); return gone(); }
            if (op === 9) { try { socket.write(encode(10, pl)); } catch (e) {} continue; }
            if (op === 10) { alive = true; continue; }
            let text = null;
            if (op === 1 || op === 2) { if (fin) text = pl.toString(); else frag = [pl]; }
            else if (op === 0 && frag) {
                frag.push(pl);
                if (frag.reduce((s, x) => s + x.length, 0) > MAX_PAYLOAD) return gone();
                if (fin) { text = Buffer.concat(frag).toString(); frag = null; }
            }
            alive = true;
            if (text !== null) {
                try {
                    if (social) app.onMessage(sock, text).catch((e) => console.error(e));
                    else hub.onMessage(sock, text);
                } catch (e) { console.error(e); }
            }
        }
    });
    socket.on("close", gone);
    socket.on("error", gone);
});

srv.listen(PORT, process.env.IP || "0.0.0.0", () => console.log("tictactoe server on :" + PORT + "  db=" + DB_PATH));
process.on("SIGTERM", () => { try { db.close(); } catch (e) {} process.exit(0); });
process.on("uncaughtException", (e) => console.error("uncaught", e));
