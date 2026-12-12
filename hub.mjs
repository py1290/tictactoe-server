// منطق «هاب»: مثل یه مرکز تلفن کوچیک، بازیکن‌ها رو با شناسه ثبت می‌کنه و پیام‌هاشون رو بین هم رد می‌کنه.
// هیچ چیزی ذخیره نمی‌شه و فقط توی حافظه‌ست. (بدون وابستگی به Cloudflare تا بشه تستش کرد)
const ID_RE = /^[A-Za-z0-9_-]{3,48}$/;
const CID_RE = /^[A-Za-z0-9]{4,24}$/;
const MAX_MSG = 2048;          // حداکثر اندازه‌ی هر پیام
const MAX_RATE = 40;           // حداکثر پیام در هر ثانیه برای هر اتصال
const MAX_CONNS = 8;           // حداکثر اتصال همزمان برای هر بازیکن

export class Hub {
    constructor() { this.peers = new Map(); }

    add(sock) {
        sock.id = null;
        sock.conns = new Map();   // cid -> id طرف مقابل
        sock.winStart = Date.now();
        sock.winCount = 0;
    }

    onMessage(sock, text) {
        if (typeof text !== "string" || text.length > MAX_MSG) return;
        const now = Date.now();
        if (now - sock.winStart > 1000) { sock.winStart = now; sock.winCount = 0; }
        if (++sock.winCount > MAX_RATE) { sock.close(); return; }

        let m;
        try { m = JSON.parse(text); } catch (e) { return; }
        if (!m || typeof m !== "object") return;

        switch (m.k) {
            case "ping":
                sock.send({ k: "pong" });
                return;

            case "reg": {
                if (sock.id || typeof m.id !== "string" || !ID_RE.test(m.id)) return;
                if (this.peers.has(m.id)) { sock.send({ k: "taken" }); return; }
                sock.id = m.id;
                this.peers.set(m.id, sock);
                sock.send({ k: "open" });
                return;
            }

            case "conn": {
                if (!sock.id || !CID_RE.test(String(m.cid)) || typeof m.to !== "string") return;
                const target = this.peers.get(m.to);
                if (!target || target === sock || sock.conns.has(m.cid) || target.conns.has(m.cid) ||
                    sock.conns.size >= MAX_CONNS || target.conns.size >= MAX_CONNS) {
                    sock.send({ k: "unavail", cid: m.cid });
                    return;
                }
                sock.conns.set(m.cid, target.id);
                target.conns.set(m.cid, sock.id);
                target.send({ k: "conn", from: sock.id, cid: m.cid });
                return;
            }

            case "ack":
            case "data":
            case "close": {
                if (!sock.id || typeof m.cid !== "string" || !sock.conns.has(m.cid)) return;
                const other = this.peers.get(sock.conns.get(m.cid));
                if (m.k === "close") {
                    sock.conns.delete(m.cid);
                    if (other) { other.conns.delete(m.cid); other.send({ k: "close", cid: m.cid }); }
                    return;
                }
                if (!other) return;
                if (m.k === "data") {
                    if (!m.d || typeof m.d !== "object") return;
                    other.send({ k: "data", cid: m.cid, d: m.d });
                } else {
                    other.send({ k: "ack", cid: m.cid });
                }
                return;
            }
        }
    }

    onClose(sock) {
        if (sock.dead) return;
        sock.dead = true;
        if (sock.id && this.peers.get(sock.id) === sock) this.peers.delete(sock.id);
        for (const [cid, oid] of sock.conns) {
            const o = this.peers.get(oid);
            if (o) { o.conns.delete(cid); o.send({ k: "close", cid }); }
        }
        sock.conns.clear();
    }
}
