# J.A.R.V.I.S — دليل التشغيل والتسليم

ملف واحد فيه كل مميزات JARVIS، وطريقة إعداد كل واحدة، وإزاي تتأكد إنها شغالة.

## الفحص الشامل (ابدأ بيه دايماً)

```
npm.cmd run doctor
```

بيفحص كل ميزة على الخدمة الحقيقية ويطبع:
- ✅ شغالة
- ❌ فيها مشكلة، ومعاها طريقة الحل
- ➖ اختيارية ومش متظبطة

مابيطبعش أي مفتاح ولا أي محتوى شخصي، وبيصرف **طلب واحد** بس من الطلبات الببلاش.

## التشغيل اليومي

```
npm.cmd run dev
```

افتح `http://localhost:3000` في **Microsoft Edge** (عشان الأصوات الطبيعية)، واضغط **ENGAGE**.

| الاختصار | بيعمل إيه |
| --- | --- |
| `Space` | اتكلم دلوقتي |
| `Esc` | وقّف الكلام أو الرد |
| `/` | اكتب أمر |
| `M` | كتم الصوت |
| ⚙ | اختيار الصوت والسرعة |

## المميزات وإعداد كل واحدة

كل الإعدادات بتتكتب في ملف **`.env.local`**، وده الملف الوحيد اللي البرنامج بيقراه، ومش بيترفع على GitHub. بعد أي تعديل فيه: `Ctrl+C` في الترمينال، وبعدين `npm.cmd run dev`.

| الميزة | الإعداد في `.env.local` | ملاحظات |
| --- | --- | --- |
| **العقل** (العقلين ببلاش + احتياطي بفلوس) | `OPENROUTER_API_KEY=sk-or-v1-...` | في openrouter.ai/settings/privacy فعّل **Allow free endpoints that train on request data**. ولو مش عايز تصرف خالص: `HERMES_PAID_FALLBACK=off` |
| **اسمك** في الترحيب | `JARVIS_USER_NAME=Akram` و `JARVIS_USER_NAME_AR=أكرم` | |
| **اللغة** | مش محتاجة إعداد | بيرد بنفس لغتك: عربي أو فرانكو بيرد عليهم بالعربي المصري، وإنجليزي بالإنجليزي |
| **الذاكرة والمهام** | مش محتاجة إعداد | بتتحفظ في فولدر `.jarvis` على جهازك |
| **Outlook** (الإيميل والكالندر) | `N8N_OUTLOOK_URL=https://akramstack.duckdns.org/webhook/jarvis-outlook` و `N8N_WEBHOOK_SECRET=...` | بيقرا بس، عن طريق workflow **JARVIS · Outlook bridge** في n8n. **الكالندر** محتاج صلاحية **Calendars.Read** في تطبيق Azure، وبعدها **Reconnect** في n8n |
| **n8n** (تنبيه لما workflow يقع) | `N8N_BASE_URL=https://akramstack.duckdns.org` و `N8N_API_KEY=...` | المفتاح من n8n: **Settings** ثم **n8n API** |
| **GitHub** (المشاريع والـ PRs والـ CI) | `GITHUB_TOKEN=github_pat_...` | Fine-grained token، وكل الصلاحيات **Read-only** |
| **Notion** (الصفحات والمهام) | `NOTION_TOKEN=ntn_...` | لازم تعمل **Connections** للـ integration على كل صفحة عايز JARVIS يقراها |
| **الاجتماعات بأي لغة** (Cicada) | `JARVIS_MEETINGS_DIR=D:/Meetings` | في Cicada: **Settings** ثم **General** ثم **Save to folder** على نفس الفولدر |
| **ملفاتك وملاحظاتك** | `JARVIS_KNOWLEDGE_DIR=D:/Notes` | اختياري. بيقرا ملفات md و txt و csv و json |
| **احتياطي من غير نت** | سطّب Ollama واكتب `ollama pull hermes3` | اختياري، وبطيء على جهازك الحالي |

## الاجتماعات مع ناس بلغات تانية (Cicada)

- **إنك تفهمهم:** Cicada شغال، وبتظهرلك ترجمة إنجليزي لأي لغة: إيطالي، إسباني، ألماني، فرنساوي...
- **إنهم يفهموك:** في Teams أو Zoom، خلي الميكروفون **CABLE Output**. بعدها **دوس Ctrl اليمين واستمر دايس** واتكلم إنجليزي، وهيسمعوك بلغتهم.
- في **Settings** ثم **Interpreting**:
  - **Language I speak**: English
  - **Language the online people hear**: The other side's language
- **في الاجتماعات العادية**، رجّع الميكروفون للميكروفون العادي.
- ⚠️ صوت الاجتماع بيتبعت لخدمة Ling عشان يتحوّل لكلام. **اتأكد من سياسة الشركة**، و**قول للناس في الاجتماع** إنك بتستخدم ترجمة وتسجيل.

## لوحة Needs you

دي اللوحة اللي على الشمال. بتتحدّث كل 10 دقايق، ومش بتستخدم أي موديل، فمش بتصرف حاجة. وبتجمعلك:
- المهام المتأخرة، واللي عليها النهارده أو بكره
- الإيميلات المهمة أو اللي عليها flag ولسه ماتقرتش
- الاجتماعات اللي فاضل عليها أقل من 3 ساعات
- طلبات المراجعة في GitHub، والـ CI اللي واقع
- المهام المتأخرة في Notion
- الـ workflows اللي واقعة في n8n
- المهام اللي طلعت من الاجتماعات في آخر أسبوع

## لو حاجة وقفت

| اللي ظهرلك | الحل |
| --- | --- |
| `User not found` أو `rejected the API key` | اعمل مفتاح OpenRouter جديد من **نفس الحساب** (Personal) |
| `Every model is busy or today's free limit is used up` | الحد اليومي ببلاش خلص: 50 طلب، أو 1000 لو إجمالي اللي اشتريته على OpenRouter وصل $10. استنى لبكره |
| `Outlook sign-in in n8n expired` | في n8n: **Credentials** ثم **Microsoft Outlook account** ثم **Reconnect** |
| `calendar access denied` | ضيف **Calendars.Read** في Azure، واعمل **Reconnect** |
| `npm.ps1 cannot be loaded` | استخدم `npm.cmd` بدل `npm` |
| صوت JARVIS آلي | افتحه في **Edge**، واختار صوت من ⚙ |

## الأمان

- `.env.local` مش بيترفع على GitHub، ومتبعتش أي مفتاح في أي شات.
- كل الربط **قراءة بس**: JARVIS مابيبعتش إيميلات، ولا بيعدّل في GitHub أو Notion أو n8n.
- الموديلات الببلاش ممكن تحتفظ بالكلام اللي بيوصلها، فماتسألهاش عن بيانات عملاء سرية.
