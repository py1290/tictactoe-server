به‌روزرسانی سرور (مخزن py1290/tictactoe-server)
===============================================
۱) این فایل‌ها رو توی مخزن سرور جایگزین/اضافه کن:
   app.mjs  index.mjs  badwords.mjs  admin.html  (hub.mjs و package.json تغییر نکردن)
۲) توی Railway ← سرویس ← Variables ← New Variable:
   ADMIN_KEY = یه رمز بلند و سخت (حداقل ۱۲ حرف). جایی منتشرش نکن.
   (اختیاری) BAD_WORDS = کلمه۱,کلمه۲  ← کلمه‌های ممنوعه‌ی اضافه برای اسم‌ها
۳) Railway خودش دیپلوی می‌کنه. حساب‌های قبلی سالم می‌مونن.
۴) پنل ادمین (روی همین سرور، نه روی سایت بازی):
   https://tictactoe-server-production-947c87ce.up.railway.app/admin
   وارد کردن ADMIN_KEY ← لیست گزارش‌ها، هشدار، بن، رفع بن.
   اگه ADMIN_KEY نذاری این صفحه اصلاً وجود نداره.
