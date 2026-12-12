// منطق حساب کاربری، رتبه‌بندی، دوستی و دعوت به بازی.
// بدون وابستگی به Cloudflare: فقط یه «sql.exec(query, ...args)» لازم داره (توی تست با node:sqlite).
const NAME_RE = /^[A-Za-z0-9_]{3,16}$/;
const KEY_RE = /^[0-9a-f]{64}$/;
const ROOM_RE = /^[A-Z0-9]{5}$/;
const GID_RE = /^[A-Za-z0-9-]{6,40}$/;
const SESSION_DAYS = 30;
const AVATARS = 8;
const MAX_FRIENDS = 50;
const MAX_OUT = 30;
const RATED_PER_PAIR_PER_DAY = 6;
const K = 24;

const enc = new TextEncoder();
const hex = (buf) => Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, "0")).join("");
const sha256 = async (s) => hex(await crypto.subtle.digest("SHA-256", enc.encode(s)));
const rand = (n) => hex(crypto.getRandomValues(new Uint8Array(n)));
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
        this.online = new Map();      // نام (کوچیک) -> مجموعه‌ی اتصال‌ها
        this.pending = new Map();     // گزارش نتیجه‌ی بازی‌ها تا تأیید طرف مقابل
        this.hits = new Map();        // محدودیت تعداد درخواست
        for (const q of [
            `CREATE TABLE IF NOT EXISTS users (lname TEXT PRIMARY KEY, name TEXT, salt TEXT, hash TEXT, avatar INTEGER DEFAULT 0, w INTEGER DEFAULT 0, l INTEGER DEFAULT 0, d INTEGER DEFAULT 0, rating INTEGER DEFAULT 1000, created INTEGER)`,
            `CREATE TABLE IF NOT EXISTS sessions (th TEXT PRIMARY KEY, lname TEXT, exp INTEGER)`,
            `CREATE TABLE IF NOT EXISTS friends (a TEXT, b TEXT, PRIMARY KEY (a, b))`,
            `CREATE TABLE IF NOT EXISTS requests (f TEXT, t TEXT, PRIMARY KEY (f, t))`,
            `CREATE TABLE IF NOT EXISTS pairs (k TEXT PRIMARY KEY, n INTEGER)`,
        ]) this.sql.exec(q);
    }

    all(q, ...a) { return this.sql.exec(q, ...a).toArray(); }
    one(q, ...a) { return this.all(q, ...a)[0]; }

    // ---------- محدودیت نرخ ----------
    limited(key, max, ms) {
        const t = this.now();
        if (this.hits.size > 5000) this.hits.clear();
        let h = this.hits.get(key);
        if (!h || t - h.t > ms) h = { t, n: 0 };
        h.n++;
        this.hits.set(key, h);
        return h.n > max;
    }

    // ---------- HTTP ----------
    cors(origin) {
        const h = { "Content-Type": "application/json", "Vary": "Origin" };
        if (origin && this.originOk(origin)) {
            h["Access-Control-Allow-Origin"] = origin;
            h["Access-Control-Allow-Headers"] = "Content-Type, Authorization";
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
                if (txt.length > 1024) return J({ e: "big" }, 413);
                body = txt ? JSON.parse(txt) : {};
            } catch (e) { return J({ e: "bad" }, 400); }
            if (!body || typeof body !== "object") return J({ e: "bad" }, 400);
        }

        switch (path) {
            case "/api/signup": {
                if (this.limited("su:" + ip, 10, 3600e3)) return J({ e: "rate" }, 429);
                const { u, k } = body;
                if (typeof u !== "string" || !NAME_RE.test(u) || typeof k !== "string" || !KEY_RE.test(k)) return J({ e: "bad" }, 400);
                const ln = u.toLowerCase();
                if (this.one("SELECT 1 AS x FROM users WHERE lname=?", ln)) return J({ e: "taken" }, 409);
                const salt = rand(16);
                this.sql.exec("INSERT INTO users (lname,name,salt,hash,created) VALUES (?,?,?,?,?)", ln, u, salt, await sha256(salt + k), this.now());
                return J({ token: await this.newSession(ln), me: this.me(ln) });
            }
            case "/api/login": {
                if (this.limited("li:" + ip, 40, 600e3)) return J({ e: "rate" }, 429);
                const { u, k } = body;
                if (typeof u !== "string" || !NAME_RE.test(u) || typeof k !== "string" || !KEY_RE.test(k)) return J({ e: "bad" }, 400);
                const ln = u.toLowerCase();
                if (this.limited("lu:" + ln, 10, 600e3)) return J({ e: "rate" }, 429);
                const row = this.one("SELECT salt, hash FROM users WHERE lname=?", ln);
                const h = await sha256((row ? row.salt : "x") + k);
                if (!row || !same(h, row.hash)) return J({ e: "bad" }, 401);
                return J({ token: await this.newSession(ln), me: this.me(ln) });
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
                const top = this.all("SELECT name AS n, avatar AS a, rating AS r, w, l, d FROM users WHERE w+l+d>0 ORDER BY rating DESC, w DESC, lname ASC LIMIT 50");
                let me = null;
                const ln = await this.auth(req);
                if (ln) {
                    const m = this.one("SELECT name AS n, avatar AS a, rating AS r, w, l, d FROM users WHERE lname=?", ln);
                    if (m && m.w + m.l + m.d > 0) {
                        m.rank = this.one("SELECT COUNT(*) AS c FROM users WHERE w+l+d>0 AND (rating>? OR (rating=? AND w>?) OR (rating=? AND w=? AND lname<?))", m.r, m.r, m.w, m.r, m.w, ln).c + 1;
                        me = m;
                    }
                }
                return J({ top, me });
            }
            case "/api/ping":
                return J({ ok: 1 });
        }
        return J({ e: "nf" }, 404);
    }

    me(ln) {
        const r = this.one("SELECT name, avatar, rating, w, l, d FROM users WHERE lname=?", ln);
        return r && { name: r.name, avatar: r.avatar, rating: r.rating, w: r.w, l: r.l, d: r.d };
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
        return r && r.exp > this.now() ? r.lname : null;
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
        const friends = this.all("SELECT u.name AS u, u.avatar AS a, u.rating AS r, u.lname AS ln FROM friends f JOIN users u ON u.lname=f.b WHERE f.a=? ORDER BY u.name", ln)
            .map((x) => ({ u: x.u, a: x.a, r: x.r, on: this.isOnline(x.ln) }));
        const incoming = this.all("SELECT u.name AS u, u.avatar AS a FROM requests q JOIN users u ON u.lname=q.f WHERE q.t=?", ln);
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
            return;
        }

        const me = sock.user;
        const other = (typeof m.u === "string" && NAME_RE.test(m.u)) ? this.one("SELECT lname, name FROM users WHERE lname=?", m.u.toLowerCase()) : null;

        switch (m.k) {
            case "friend-add": {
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
                this.sendTo(other.lname, { k: "invite", from: meRow.name, a: meRow.avatar, room: m.room });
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

        const day = Math.floor(t / 864e5);
        const pk = [me, opp].sort().join("|") + "|" + day;
        const pr = this.one("SELECT n FROM pairs WHERE k=?", pk);
        if (pr && pr.n >= RATED_PER_PAIR_PER_DAY) {
            this.sendTo(me, { k: "err", c: "capped" }); this.sendTo(opp, { k: "err", c: "capped" });
            return;
        }
        this.sql.exec("INSERT INTO pairs (k,n) VALUES (?,1) ON CONFLICT(k) DO UPDATE SET n=n+1", pk);
        this.sql.exec("DELETE FROM pairs WHERE k NOT LIKE ?", "%|" + day);

        const A = this.me(me), B = this.me(opp);
        const sa = mine.res === "win" ? 1 : mine.res === "draw" ? 0.5 : 0;
        const ea = 1 / (1 + Math.pow(10, (B.rating - A.rating) / 400));
        const da = Math.round(K * (sa - ea));
        const col = (res) => (res === "win" ? "w" : res === "loss" ? "l" : "d");
        this.sql.exec(`UPDATE users SET rating=MAX(100, rating+?), ${col(mine.res)}=${col(mine.res)}+1 WHERE lname=?`, da, me);
        this.sql.exec(`UPDATE users SET rating=MAX(100, rating+?), ${col(theirs.res)}=${col(theirs.res)}+1 WHERE lname=?`, -da, opp);
        this.sendTo(me, { k: "result-applied", d: da });
        this.sendTo(opp, { k: "result-applied", d: -da });
        this.pushWithFriends(me); this.pushWithFriends(opp);
    }

    onClose(sock) {
        if (!sock.user) return;
        const set = this.online.get(sock.user);
        if (set) { set.delete(sock); if (!set.size) this.online.delete(sock.user); }
        if (!this.isOnline(sock.user)) for (const f of this.all("SELECT b FROM friends WHERE a=?", sock.user)) this.pushState(f.b);
        sock.user = null;
    }
}
