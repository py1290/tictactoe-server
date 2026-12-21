// چک عکس پروفایل با مدل سبک NudeNet (ONNX) روی همین سرور.
// اختیاری: اگه onnxruntime-node یا فایل مدل نباشه، چک خاموشه (عکس ذخیره می‌شه) و فقط یه بار توی لاگ می‌نویسه.
//   مدل:  models/nudenet.onnx   (نسخه‌ی 320n از https://github.com/notAI-tech/NudeNet/releases)
//   ENV:  NSFW_MODEL=مسیر مدل (اختیاری)   NSFW_THRESHOLD=0.40 (اختیاری)   NSFW_OFF=1 برای خاموش کردن
const SIZE = 320;
const EXPOSED = [2, 3, 4, 6, 14];   // BUTTOCKS / FEMALE_BREAST / FEMALE_GENITALIA / ANUS / MALE_GENITALIA (همه "EXPOSED")

let state = null;       // { ort, session, jpeg, inName } | false
let chain = Promise.resolve();

async function load() {
    if (state !== null) return state;
    if (process.env.NSFW_OFF) { console.log("[nsfw] خاموش (NSFW_OFF)"); return (state = false); }
    try {
        const ort = await import("onnxruntime-node");
        const jpeg = (await import("jpeg-js")).default;
        const path = process.env.NSFW_MODEL || new URL("./models/nudenet.onnx", import.meta.url).pathname;
        const session = await (ort.default || ort).InferenceSession.create(path);
        state = { ort: ort.default || ort, session, jpeg, inName: session.inputNames[0] };
        console.log("[nsfw] روشنه:", path);
    } catch (e) {
        console.log("[nsfw] خاموش (مدل یا پکیج نیست):", String(e.message || e).slice(0, 120));
        state = false;
    }
    return state;
}

// عکس JPEG -> امتیاز بیشینه‌ی بخش‌های «EXPOSED» (۰ تا ۱)؛ null یعنی چک خاموشه
export async function nudityScore(buf) {
    const run = chain.then(async () => {
        const s = await load();
        if (!s) return null;
        const img = s.jpeg.decode(buf, { useTArray: true, formatAsRGBA: true });
        const out = new Float32Array(3 * SIZE * SIZE);
        const P = SIZE * SIZE;
        for (let y = 0; y < SIZE; y++) {
            const sy = Math.min(img.height - 1, Math.floor((y + 0.5) * img.height / SIZE));
            for (let x = 0; x < SIZE; x++) {
                const sx = Math.min(img.width - 1, Math.floor((x + 0.5) * img.width / SIZE));
                const i = (sy * img.width + sx) * 4, o = y * SIZE + x;
                out[o] = img.data[i] / 255; out[P + o] = img.data[i + 1] / 255; out[2 * P + o] = img.data[i + 2] / 255;
            }
        }
        const res = await s.session.run({ [s.inName]: new s.ort.Tensor("float32", out, [1, 3, SIZE, SIZE]) });
        const t = res[s.session.outputNames[0]];
        const [, a, b] = t.dims;                       // [1, 4+کلاس‌ها, N] یا [1, N, 4+کلاس‌ها]
        const chFirst = a < b, C = chFirst ? a : b, N = chFirst ? b : a;
        let best = 0;
        for (let n = 0; n < N; n++) for (const c of EXPOSED) {
            if (4 + c >= C) continue;
            const v = chFirst ? t.data[(4 + c) * N + n] : t.data[n * C + 4 + c];
            if (v > best) best = v;
        }
        return best;
    }).catch((e) => { console.log("[nsfw] خطا:", String(e.message || e).slice(0, 120)); return null; });
    chain = run.then(() => {}, () => {});     // یکی‌یکی اجرا می‌شن تا CPU سرور قفل نشه
    return run;
}

export const NSFW_THRESHOLD = Number(process.env.NSFW_THRESHOLD) || 0.4;
export function warmup() { return load(); }
