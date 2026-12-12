سرور بازی دوز برای Railway
==========================
این پوشه یک سرور کامل Node.js هست (بدون هیچ پکیج اضافه) و همون کاری رو می‌کنه که Cloudflare Worker می‌کرد:
بازی آنلاین، حساب کاربری، رتبه‌بندی، دوستان، دعوت و چت.

فایل‌ها: index.mjs (سرور)، app.mjs (حساب/رتبه‌بندی/دوستان)، hub.mjs (واسط بازی)،
package.json، .node-version، railway.json

مراحل
-----
۱) یک مخزن جدید توی گیت‌هاب بساز (مثلاً tictactoe-server) و همه‌ی فایل‌های این پوشه رو توش آپلود کن.
   (مخزن جدا بهتره تا با سایت قاطی نشه.)
۲) توی railway.com با گیت‌هاب وارد شو. New Project ← Deploy from GitHub repo ← همون مخزن.
۳) بعد از دیپلوی: سرویس رو باز کن ← Settings ← Networking ← Generate Domain.
   آدرسی مثل xxxx.up.railway.app می‌گیری.
۴) (مهم، برای اینکه حساب‌ها پاک نشن) سرویس ← Volumes (یا راست‌کلیک روی بوم ← Volume) ← یک Volume بساز و Mount path رو بذار: /data
   بعد توی Variables این رو اضافه کن:   DB_PATH = /data/ttt.db
   بدون Volume با هر دیپلوی جدید همه‌ی حساب‌ها و رتبه‌ها پاک میشن.
۵) آدرس رو توی config.js سایت بذار (wss، نه https):
   window.TTT_CONFIG = { relay: "wss://xxxx.up.railway.app" };
۶) آدرس https://xxxx.up.railway.app رو توی مرورگر باز کن: باید بنویسه tictactoe server is running

اگه بعداً سایتت آدرس دیگه‌ای داشت: Variables ← ALLOWED_ORIGINS (با کاما جدا). پیش‌فرض:
https://py1290.github.io,https://localhost,http://localhost,capacitor://localhost
