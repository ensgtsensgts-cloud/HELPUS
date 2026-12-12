/* Ibo — assistant Help Us. Answers ANY free question in Darija, Modern Standard Arabic or French.
   1. Online, with a key on the server (Groq / Gemini free tier, or Claude): /api/assistant.
   2. Otherwise, on the phone, with no key and no internet: the semantic matcher of ibo_kb.js
      (TF-IDF over words + character trigrams, ~50 intents), then a keyword engine as last resort.
   Voice: speech recognition (Chrome, needs network) + speech synthesis (works offline when a voice is installed). */
(() => {
  const FW = window.FW;
  const $ = (s) => document.querySelector(s);
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

  const S = {
    ar: {
      title: "إيبو • المساعد", hello: "مرحبا، أنا إيبو 🤖 مساعد Help Us. اسألني على الحرائق، الإسعاف، الأرقام، ولا قلّي «شفت دخان» ونعاونك تبلّغ.",
      ph: "اكتب سؤالك...", send: "إرسال", mic: "تكلّم", speak: "قراءة الأجوبة بالصوت",
      chips: [["🔥 شفت دخان", "شفت دخان"], ["🩹 حروق", "كيفاش نداوي حرق"], ["📞 الأرقام", "أرقام الطوارئ"], ["📊 الخطر اليوم", "واش هو الخطر اليوم"], ["📡 بلا شبكة", "ماكانش لا انترنت لا ريزو"], ["🛰️ الأقمار", "واش هو NDVI"]],
      offline_note: "(بدون إنترنت: أجوبة محلية)",
      a: {
        report: "إذا شفت نار ولا دخان: اتصل بـ 14 دروك، ومن بعد صوّر وبلّغ هنا. حدّد مكان النار على الخريطة إذا كان بعيد عليك.",
        report_off: "ماكانش إنترنت: اضغط على «SMS مع GPS» ولا اتصل بـ 14 مباشرة. الـ GPS يخدم بلا إنترنت.",
        burns: "برّد الحرق بماء جاري فاتر 20 دقيقة، نحّي الخواتم والحوايج اللي ماشي لاصقين، وغطّيه بقماش نظيف. لا ثلج لا زيت لا معجون. اتصل بـ 14 إذا كان كبير ولا فالوجه ولا عند طفل.",
        during: "ابعد عكس الريح ولهبط، ما تقربش باش تصوّر. فالدخان: اطّاطا وحط قماش مبلول على نيفك. خلّي الطريق للحماية المدنية.",
        before: "ما تشعلش النار فالغابة، ما ترميش السجائر ولا الزجاج، ونقّي الحشيش اليابس 50 متر حول الدار.",
        after: "ما ترجعش حتى تسمحلك السلطات، ورد بالك من الجمر والشجر المحروق، وبلّغ إذا شعلت النار من جديد.",
        numbers: "الحماية المدنية 14 ولا 1021، الغابات 1070، الدرك 1055، الشرطة 1548. هاهم فصفحة الطوارئ.",
        call14: "راني نعيط للحماية المدنية 14.", call1070: "راني نعيط لمحافظة الغابات 1070.",
        sms: "حضّرتلك الـ SMS فيه موقعك ورابط الخريطة. غير ابعثو.",
        risk: (r) => `خطر الحريق اليوم ${r}.`, risk_none: "ما عنديش معلومات الطقس دروك. افتح الخريطة كي يرجع الإنترنت.",
        map: "هاهي الخريطة.", sat: "هاهي صور الأقمار الصناعية.", firms: "هاهي النقاط الحرارية تاع NASA.", risk_layer: "هاهي خريطة الخطر المحسوبة بالأقمار الصناعية.",
        locate: "راني نحوّس على موقعك بالـ GPS.", status: (s) => `آخر تبليغ تاعك: ${s}.`, status_none: "ما بلّغت على حتى حريق من هاد التيليفون.",
        install: "باش تثبّت التطبيق: اضغط على «ثبّت التطبيق» الفوق، ولا فالآيفون: مشاركة ثم «إضافة إلى الشاشة الرئيسية».",
        hello: "مرحبا! كيفاش نعاونك؟", thanks: "العفو، ربي يحفظك. ما تنساش: 14 فحالة الخطر.",
        help: "نقدر نعاونك تبلّغ على حريق، نعطيك الأرقام، نشرحلك الإسعاف ونصائح الوقاية، ونقولك الخطر اليوم.",
        unknown: "ما فهمتش مليح. جرّب: «شفت دخان»، «حروق»، «الأرقام»، «الخطر اليوم»، «بلا شبكة»، «واش هو NDVI». ومع الإنترنت ومفتاح Groq ولا Gemini فالخادم، نجاوب على أي سؤال.",
        mic_no: "الميكروفون ما يخدمش هنا (لازم Chrome و HTTPS). اكتب سؤالك."
      }
    },
    fr: {
      title: "Ibo • Assistant", hello: "Bonjour, je suis Ibo 🤖 l'assistant Help Us. Posez-moi vos questions sur les feux, les secours, les numéros, ou dites « je vois de la fumée ».",
      ph: "Écrivez votre question...", send: "Envoyer", mic: "Parler", speak: "Lire les réponses à voix haute",
      chips: [["🔥 Je vois de la fumée", "je vois de la fumée"], ["🩹 Brûlure", "que faire pour une brûlure"], ["📞 Numéros", "numéros d'urgence"], ["📊 Risque du jour", "quel est le risque aujourd'hui"], ["📡 Sans réseau", "pas de réseau du tout"], ["🛰️ Satellites", "c'est quoi le dNBR"]],
      offline_note: "(hors ligne : réponses locales)",
      a: {
        report: "Si vous voyez du feu ou de la fumée : appelez le 14 maintenant, puis photographiez et signalez ici. Placez le feu sur la carte s'il est loin de vous.",
        report_off: "Pas d'internet : touchez « SMS avec GPS » ou appelez directement le 14. Le GPS marche sans internet.",
        burns: "Refroidissez la brûlure 20 minutes à l'eau courante tiède, retirez bagues et vêtements non collés, couvrez d'un linge propre. Ni glace, ni huile, ni dentifrice. Appelez le 14 si elle est étendue, au visage, aux mains ou chez un enfant.",
        during: "Éloignez-vous contre le vent et vers le bas de la pente, ne vous approchez pas pour filmer. Dans la fumée : baissez-vous, tissu mouillé sur le nez. Laissez passer les secours.",
        before: "Pas de feu en forêt, ni mégots ni verre jetés, et débroussaillez 50 mètres autour des maisons.",
        after: "Ne revenez pas sans l'accord des autorités, attention aux braises et aux arbres brûlés, signalez toute reprise.",
        numbers: "Protection Civile 14 ou 1021, Forêts 1070, Gendarmerie 1055, Police 1548. Ils sont dans l'écran Urgence.",
        call14: "J'appelle la Protection Civile, le 14.", call1070: "J'appelle la Conservation des Forêts, le 1070.",
        sms: "Le SMS avec votre position et le lien de carte est prêt. Il ne reste qu'à l'envoyer.",
        risk: (r) => `Le risque de feu aujourd'hui est ${r.toLowerCase()}.`, risk_none: "Je n'ai pas la météo pour l'instant. Ouvrez la carte quand internet revient.",
        map: "Voici la carte.", sat: "Voici l'image satellite.", firms: "Voici les points chauds NASA.", risk_layer: "Voici la carte de risque calculée par satellite.",
        locate: "Je cherche votre position GPS.", status: (s) => `Votre dernier signalement : ${s}.`, status_none: "Aucun signalement envoyé depuis ce téléphone.",
        install: "Pour installer : bouton « Installer l'app » en haut, ou sur iPhone : Partager puis « Sur l'écran d'accueil ».",
        hello: "Bonjour ! Comment puis-je aider ?", thanks: "Avec plaisir. N'oubliez pas : le 14 en cas de danger.",
        help: "Je peux vous aider à signaler un feu, donner les numéros, expliquer les premiers secours et la prévention, et dire le risque du jour.",
        unknown: "Je n'ai pas bien compris. Essayez : « fumée », « brûlure », « numéros », « risque du jour », « sans réseau », « NDVI ». Avec internet et une clé Groq ou Gemini sur le serveur, je réponds à toute question.",
        mic_no: "Le micro n'est pas disponible ici (Chrome et HTTPS nécessaires). Écrivez votre question."
      }
    }
  };
  const L = () => S[FW.lang()];
  const history = [];

  // ------------------------------------------------------------ UI
  const fab = document.createElement("button");
  fab.id = "iboFab"; fab.className = "ibo-fab"; fab.setAttribute("aria-label", "Ibo");
  fab.innerHTML = `<img src="img/logo.png" alt=""><span>🤖</span>`;
  document.body.appendChild(fab);

  const panel = document.createElement("div");
  panel.id = "iboPanel"; panel.className = "ibo hidden"; panel.setAttribute("role", "dialog");
  panel.innerHTML = `
    <div class="ibo-head"><img src="img/logo.png" alt=""><b id="iboTitle"></b>
      <label class="ibo-tts" title=""><input type="checkbox" id="iboTts"> 🔊</label>
      <button id="iboClose" class="ibo-x" aria-label="close">✕</button></div>
    <div id="iboLog" class="ibo-log" aria-live="polite"></div>
    <div id="iboChips" class="ibo-chips"></div>
    <form id="iboForm" class="ibo-form">
      <button type="button" id="iboMic" class="ibo-mic" aria-label="mic">🎤</button>
      <input id="iboInput" autocomplete="off" maxlength="300">
      <button id="iboSend" class="ibo-send">➤</button>
    </form>`;
  document.body.appendChild(panel);

  const log = $("#iboLog");
  let greeted = false;

  function renderStatic() {
    $("#iboTitle").textContent = L().title;
    $("#iboInput").placeholder = L().ph;
    $(".ibo-tts").title = L().speak;
    $("#iboChips").innerHTML = "";
    L().chips.forEach(([label, q]) => {
      const b = document.createElement("button"); b.type = "button"; b.textContent = label;
      b.onclick = () => handle(q); $("#iboChips").appendChild(b);
    });
  }
  function open() {
    renderStatic(); panel.classList.remove("hidden"); fab.classList.add("hidden");
    if (!greeted) { bot(L().hello, false); greeted = true; }
    setTimeout(() => $("#iboInput").focus(), 100);
  }
  function close() { panel.classList.add("hidden"); fab.classList.remove("hidden"); try { speechSynthesis.cancel(); } catch {} }
  fab.onclick = open; $("#iboClose").onclick = close;
  $("#iboTts").checked = localStorage.getItem("fw_tts") === "1";
  $("#iboTts").onchange = (e) => localStorage.setItem("fw_tts", e.target.checked ? "1" : "0");

  function bubble(cls, html) {
    const d = document.createElement("div"); d.className = cls; d.innerHTML = html;
    log.appendChild(d); log.scrollTop = log.scrollHeight; return d;
  }
  function bot(text, voice = true, note = "") {
    bubble("ibo-a", esc(text) + (note ? `<small>${esc(note)}</small>` : ""));
    history.push({ role: "assistant", text });
    if (voice && $("#iboTts").checked && window.speechSynthesis) {
      speechSynthesis.cancel();
      const u = new SpeechSynthesisUtterance(text); u.lang = FW.lang() === "ar" ? "ar-DZ" : "fr-FR"; speechSynthesis.speak(u);
    }
  }

  // ------------------------------------------------------------ actions the assistant can run in the app
  const ACT = {
    go: (v) => { if (["map", "report", "radar", "sos", "tips"].includes(v)) { FW.go("v-" + v); if (v !== "map") close(); } },
    call: (n) => { if (/^(14|1021|1070|1055|1548)$/.test(n)) location.href = "tel:" + n; },
    sms: async () => { const href = await FW.smsHref(); if (href) location.href = href; },
    layer: (n) => { FW.showLayer(n); FW.go("v-map"); },
    locate: () => { FW.locate(); FW.go("v-map"); },
    tip: (s) => { FW.openTip(s); close(); }
  };
  async function run(actions) { for (const a of actions || []) { try { await ACT[a.name]?.(a.arg); } catch {} } }

  // ------------------------------------------------------------ offline engine (Arabic, Darija, French)
  function local(raw) {
    if (window.IBO_KB) {
      const m = window.IBO_KB.match(raw, { lang: FW.lang(), online: navigator.onLine, risk: FW.risk(), status: FW.lastStatus() });
      if (m) return m;
    }
    return keywords(raw);
  }
  function keywords(raw) {
    const t = raw.toLowerCase(), A = L().a, on = navigator.onLine;
    const has = (re) => re.test(t);
    const out = (say, ...actions) => ({ say, actions });
    if (has(/(^|\s)(14|1021)(\s|$)|عيط|اتصل|appel|appelle/) && has(/حماية|14|pompier|protection/)) return out(A.call14, { name: "call", arg: "14" });
    if (has(/1070|غاب|forêt|foret|forest/) && has(/عيط|اتصل|appel|رقم|numéro|numero/)) return out(A.call1070, { name: "call", arg: "1070" });
    if (has(/sms|مسج|ميساج|رسالة|message/)) return out(A.sms, { name: "sms", arg: "" });
    if (has(/انترنت|إنترنت|internet|réseau|reseau|شبكة|ريزو|connexion|4g/)) return out(A.report_off, { name: "sms", arg: "" });
    if (has(/حرق|حروق|محروق|brûl|brul|burn/)) return out(A.burns, { name: "tip", arg: "burns" });
    if (has(/(واش|ماذا|كيفاش) (ندير|نعمل|أفعل|افعل) (وقت|أثناء|اثناء|كي|في)|أثناء الحريق|اثناء الحريق|pendant (le|un) feu|que faire (pendant|si|en cas)|réagir|reagir|نهرب|évac|evac|واش ندير/)) return out(A.during, { name: "tip", arg: "during" });
    if (has(/وقاية|نصائح|نصيحة|prévention|prevention|conseil|éviter|eviter|قبل الحريق|avant le feu/)) return out(A.before, { name: "tip", arg: "before" });
    if (has(/بعد الحريق|après le feu|apres le feu|après un feu/)) return out(A.after, { name: "tip", arg: "after" });
    if (has(/دخان|نار|حريق|شعلت|تشعل|fumée|fumee|feu|incendie|flamme|smoke|fire|بلغ|بلّغ|signal/))
      return on ? out(A.report, { name: "go", arg: "report" }) : out(A.report_off, { name: "sms", arg: "" });
    if (has(/رقم|أرقام|ارقام|نيمرو|numéro|numero|urgence|طوارئ|طوارء|sos/)) return out(A.numbers, { name: "go", arg: "sos" });
    if (has(/قمر|ساتل|satellite/)) return out(A.sat, { name: "layer", arg: "satellite" });
    if (has(/nasa|firms|نقاط حرار|points chauds|hotspot/)) return out(A.firms, { name: "layer", arg: "firms" });
    if (has(/خريطة الخطر|carte de risque|carte des risques/)) return out(A.risk_layer, { name: "layer", arg: "risk" });
    if (has(/خطر|risque|danger|طقس|météo|meteo|سخانة|ريح|vent/)) {
      const r = FW.risk(); return out(r ? A.risk(r) : A.risk_none, { name: "go", arg: "map" });
    }
    if (has(/وين راني|موقعي|où suis|ou suis|ma position|gps/)) return out(A.locate, { name: "locate", arg: "" });
    if (has(/statut|status|حالة|تبليغي|mon signalement/)) { const s = FW.lastStatus(); return out(s ? A.status(s) : A.status_none); }
    if (has(/ثبت|ثبّت|install|تطبيق|application/)) return out(A.install);
    if (has(/خريطة|carte|map/)) return out(A.map, { name: "go", arg: "map" });
    if (has(/شكرا|يعطيك|merci|thanks/)) return out(A.thanks);
    if (has(/سلام|مرحبا|صباح|مساء|bonjour|salut|bonsoir|hello|ahlan|اهلا|أهلا/)) return out(A.hello);
    if (has(/مساعدة|عاوني|aide|help|واش تقدر|que peux/)) return out(A.help);
    return out(A.unknown);
  }

  // ------------------------------------------------------------ one question → one answer
  async function handle(text) {
    text = String(text || "").trim(); if (!text) return;
    bubble("ibo-u", esc(text)); history.push({ role: "user", text });
    const typing = bubble("ibo-a ibo-typing", "…");
    let r = null, note = "";
    if (navigator.onLine) {
      try {
        const ctrl = new AbortController(); const tm = setTimeout(() => ctrl.abort(), 9000);
        const res = await fetch("/api/assistant", { method: "POST", signal: ctrl.signal, headers: { "content-type": "application/json" },
          body: JSON.stringify({ text, lang: FW.lang(), history: history.slice(-7, -1), state: FW.state() }) });
        clearTimeout(tm); r = await res.json();
        if (r.fallback || r.error) r = null;
      } catch { r = null; }
    } else note = L().offline_note;
    if (!r) { r = local(text); if (navigator.onLine && !note) note = ""; }
    typing.remove();
    bot(r.say, true, note);
    await run(r.actions);
  }
  $("#iboForm").onsubmit = (e) => { e.preventDefault(); const v = $("#iboInput").value; $("#iboInput").value = ""; handle(v); };

  // ------------------------------------------------------------ voice input
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  let rec = null;
  $("#iboMic").onclick = () => {
    if (!SR || !navigator.onLine) { bot(L().a.mic_no, false); return; }
    if (rec) { rec.stop(); return; }
    rec = new SR(); rec.lang = FW.lang() === "ar" ? "ar-DZ" : "fr-FR"; rec.interimResults = false;
    $("#iboMic").classList.add("on");
    rec.onresult = (e) => handle(e.results[0][0].transcript);
    rec.onerror = (e) => { if (["not-allowed", "service-not-allowed"].includes(e.error)) bot(L().a.mic_no, false); };
    rec.onend = () => { rec = null; $("#iboMic").classList.remove("on"); };
    try { rec.start(); } catch { rec = null; $("#iboMic").classList.remove("on"); }
  };

  FW.onLang(() => { if (!panel.classList.contains("hidden")) renderStatic(); });
  window.IBO = { open, ask: handle };
})();
