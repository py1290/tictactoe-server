// فیلتر ساده‌ی اسم‌های نامناسب (فقط حروف انگلیسی، چون اسم کاربری فقط انگلیسیه)
// لیست رو می‌تونی با متغیر BAD_WORDS (جدا شده با کاما) توی Railway بلندتر کنی.
const DEFAULT = [
    "fuck", "shit", "bitch", "cunt", "pussy", "nigg", "porn", "whore", "slut", "rape",
    "jende", "koskesh", "kosnane", "kosmadar", "kirkhar", "kharkos", "madarjende", "kiremkhar",
];
const LEET = { "0": "o", "1": "i", "3": "e", "4": "a", "5": "s", "7": "t", "8": "b" };

export function normalizeName(s) {
    return String(s).toLowerCase().replace(/[0-9]/g, (c) => LEET[c] || "").replace(/_/g, "");
}
export function makeBadCheck(extra = []) {
    const list = DEFAULT.concat(extra.map((x) => normalizeName(x)).filter((x) => x.length >= 3));
    return (name) => {
        const n = normalizeName(name);
        return list.some((w) => n.includes(w));
    };
}
