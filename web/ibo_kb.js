/* Ibo — local knowledge base + semantic matcher (works with no API key and no internet).
   Each intent has example sentences in Darija, Modern Standard Arabic and French. A question is
   normalised (Arabic diacritics, alef/ya/ta-marbuta forms, French accents), turned into word
   + character-trigram features, weighted by TF-IDF, and compared with every example (cosine).
   Character trigrams make it tolerant to Darija spelling variants and typos.
   Answers: { ar, fr } strings or functions (ctx) => string; act = app action. */
(() => {
  "use strict";

  const KB = [
    // ---------------------------------------------------------------- emergencies
    { id: "report_fire", kw: /دخان|نار|حريق|تشعل|شعلت|fum[eé]e|feu|incendie|flamme|smoke|fire|يحرق|تحرق/,
      ex: ["شفت دخان", "كاين دخان فالغابة", "راهي شاعلة النار", "رأيت حريقا في الغابة", "هناك نار قرب الطريق", "كاين حريق", "نار كبيرة فالجبل", "شعلت النار فالغابة",
           "je vois de la fumée", "il y a un feu dans la forêt", "incendie près de chez moi", "des flammes sur la colline", "je veux signaler un feu", "comment signaler un incendie", "كيفاش نبلغ على حريق", "بغيت نبلغ"],
      a: { ar: (c) => c.online ? "إذا شفت نار ولا دخان: اتصل بـ 14 دروك، ومن بعد صوّر وبلّغ هنا. حدّد مكان النار على الخريطة إذا كانت بعيدة عليك." : "ماكانش إنترنت: اتصل بـ 14 ولا ابعث SMS بالموقع. إذا حتى الشبكة ماكانش، افتح «رادار» باش التبليغ يمر من تيليفون لتيليفون.",
           fr: (c) => c.online ? "Si vous voyez du feu ou de la fumée : appelez le 14 maintenant, puis photographiez et signalez ici. Placez le feu sur la carte s'il est loin de vous." : "Pas d'internet : appelez le 14 ou envoyez le SMS avec la position. Sans aucun réseau, ouvrez « Radar » : le signalement passera de téléphone en téléphone." },
      act: (c) => c.online ? { name: "go", arg: "report" } : { name: "sms", arg: "" } },
    { id: "trapped", kw: /محاصر|حاصر|encercl|pi[eé]g|coinc/,
      ex: ["راني محاصر بالنار", "النار دايرة بيا", "أنا محاصر بالحريق", "je suis encerclé par le feu", "le feu m'entoure", "je suis piégé par l'incendie", "ما نقدرش نخرج النار قريبة"],
      a: { ar: "اتصل بـ 14 دروك وقول وين راك. روح لمكان بلا حشيش (طريق، حجر، أرض محروقة من قبل)، اطّاطا وغطّي راسك ونيفك بقماش مبلول، وما تجريش طالع فالجبل.",
           fr: "Appelez le 14 immédiatement et donnez votre position. Allez vers une zone sans végétation (route, rochers, zone déjà brûlée), baissez-vous, couvrez tête et nez d'un tissu mouillé, ne courez pas vers le haut de la pente." },
      act: { name: "call", arg: "14" } },
    { id: "smoke_inhal", kw: /اختنق|ضيق|تنفس|respir|asphyx|tousse|intoxi/,
      ex: ["شميت الدخان ونحس بالضيق", "اختناق بالدخان", "صعوبة في التنفس بسبب الدخان", "j'ai respiré de la fumée", "intoxication par la fumée", "il tousse beaucoup à cause de la fumée", "ما نقدرش نتنفس"],
      a: { ar: "اخرج للهواء النقي، اقعد مستقيم وتنفس بشوية. إذا كاين ضيق كبير، دوخة ولا شفايف زرق: اتصل بـ 14 فوراً.",
           fr: "Sortez à l'air frais, restez assis bien droit et respirez calmement. Gêne importante, vertiges ou lèvres bleues : appelez le 14 tout de suite." },
      act: { name: "call", arg: "14" } },
    { id: "burns", kw: /حرق|حروق|محروق|br[uû]l|burn/,
      ex: ["كيفاش نداوي حرق", "تحرقت", "إسعاف الحروق", "علاج الحرق", "que faire pour une brûlure", "je me suis brûlé", "premiers secours brûlure", "ولدي تحرق"],
      a: { ar: "برّد الحرق بماء جاري فاتر 20 دقيقة، نحّي الخواتم والحوايج اللي ماشي لاصقين، وغطّيه بقماش نظيف. لا ثلج لا زيت لا معجون. اتصل بـ 14 إذا كان كبير ولا فالوجه ولا عند طفل.",
           fr: "Refroidissez la brûlure 20 minutes à l'eau courante tiède, retirez bagues et vêtements non collés, couvrez d'un linge propre. Ni glace, ni huile, ni dentifrice. Appelez le 14 si elle est étendue, au visage, aux mains ou chez un enfant." },
      act: { name: "tip", arg: "burns" } },
    { id: "car", kw: /طوموبيل|سيارة|كرهبة|voiture|v[eé]hicule|auto/,
      ex: ["راني فالطوموبيل والنار قريبة", "ماذا أفعل إذا كنت في السيارة أثناء الحريق", "je suis en voiture près d'un feu", "que faire en voiture face à un incendie"],
      a: { ar: "ما تخرجش تجري. وقّف فمكان بلا شجر، سكّر الشبابك والتهوية، خلّي المحرك والضو شاعلين، اطّاطا تحت الشبابك وغطّي روحك، واتصل بـ 14.",
           fr: "Ne sortez pas en courant. Arrêtez-vous loin des arbres, fermez vitres et aération, laissez moteur et phares allumés, baissez-vous sous les vitres, couvrez-vous et appelez le 14." } },
    { id: "house", kw: /الدار|داري|منزل|بيت|maison|domicile/,
      ex: ["النار قريبة من الدار", "كيفاش نحمي داري من الحريق", "الحريق يقترب من المنزل", "le feu approche de ma maison", "comment protéger ma maison du feu"],
      a: { ar: "سكّر الشبابك والبيبان، نحّي الحوايج اللي تشعل (حطب، قارورات غاز) بعيد على الحيط، بلّل ما حول الدار إذا تقدر، وكي تقولك السلطات اخرج: اخرج بلا تعطيل.",
           fr: "Fermez fenêtres et portes, éloignez ce qui brûle (bois, bouteilles de gaz) des murs, arrosez les abords si possible, et partez sans attendre si les autorités le demandent." } },
    { id: "evac_bag", kw: /شنطة|حقيبة|sac|kit|إخلاء|اخلاء|évacu|evacu/,
      ex: ["واش نوجد للإخلاء", "حقيبة الطوارئ", "ماذا آخذ معي عند الإخلاء", "que prendre en cas d'évacuation", "kit d'urgence incendie"],
      a: { ar: "حضّر شنطة: أوراق الهوية، الدوا، ماء، شاحن التيليفون، مصباح، كمامات وقماش، وحوايج من القطن. خلّي الطوموبيل فيها الليصانص ووجهها للخروج.",
           fr: "Préparez un sac : papiers d'identité, médicaments, eau, chargeur, lampe, masques ou tissus, vêtements en coton. Voiture avec le plein, garée dans le sens du départ." } },
    { id: "extinguisher", kw: /extincteur|مطفأة|طفاية|طفّاية|اطفاء|إطفاء|éteindre|eteindre/,
      ex: ["كيفاش نستعمل الطفاية", "طريقة استعمال مطفأة الحريق", "comment utiliser un extincteur", "comment éteindre un petit feu", "كيفاش نطفي نار صغيرة"],
      a: { ar: "قاعدة PASS: اسحب المسمار، وجّه للقاعدة تاع النار، اضغط، وحرّك يمين ويسار. ابقى والريح من موراك وخلّي طريق للهروب. إذا كبرت النار: اخرج واتصل بـ 14.",
           fr: "Méthode PASS : tirez la goupille, visez la base des flammes, pressez, balayez de gauche à droite. Vent dans le dos, une sortie derrière vous. Si le feu grandit : partez et appelez le 14." } },
    { id: "animals", kw: /غنم|ماشية|حيوان|بقر|كلب|b[eé]tail|animaux|troupeau/,
      ex: ["واش ندير بالغنم وقت الحريق", "الماشية والحريق", "que faire de mon troupeau pendant un incendie", "protéger les animaux du feu"],
      a: { ar: "إذا عندك الوقت: خرّج الماشية بكري لمكان بلا حشيش ولا محروث. ما ترجعش للنار باش تجيبهم، حياتك قبل كلش.",
           fr: "Si vous en avez le temps, sortez tôt les bêtes vers une zone sans herbe ou labourée. Ne retournez jamais dans le feu pour elles : votre vie d'abord." } },

    // ---------------------------------------------------------------- calls, sms, offline
    { id: "call14", kw: /14|1021|حماية|pompier|protection civile/,
      ex: ["عيط للحماية المدنية", "اتصل بالحماية المدنية", "appelle les pompiers", "appeler la protection civile", "عيطلي 14", "appelle le 14"],
      a: { ar: "راني نعيط للحماية المدنية 14.", fr: "J'appelle la Protection Civile, le 14." }, act: { name: "call", arg: "14" } },
    { id: "call1070", kw: /1070|غابات|for[eê]ts/,
      ex: ["عيط للغابات", "اتصل بمحافظة الغابات", "appelle les forêts", "appeler la conservation des forêts", "رقم الغابات"],
      a: { ar: "راني نعيط لمحافظة الغابات 1070.", fr: "J'appelle la Conservation des Forêts, le 1070." }, act: { name: "call", arg: "1070" } },
    { id: "sms", kw: /sms|مسج|ميساج|رسالة|message/,
      ex: ["ابعث ميساج", "حضر الرسالة مع الموقع", "envoie un sms", "prépare le sms avec ma position", "بغيت نبعث sms"],
      a: { ar: "حضّرتلك الـ SMS فيه موقعك ورابط الخريطة. غير ابعثو.", fr: "Le SMS avec votre position et le lien de carte est prêt. Il ne reste qu'à l'envoyer." },
      act: { name: "sms", arg: "" } },
    { id: "no_internet", kw: /انترنت|إنترنت|internet|4g|connexion/,
      ex: ["ماكانش انترنت", "ما عنديش الانترنت", "لا يوجد إنترنت", "je n'ai pas internet", "pas de connexion", "sans internet comment signaler"],
      a: { ar: "بلا إنترنت: اضغط «SMS مع GPS» ولا عيّط لـ 14 مباشرة. الـ GPS يخدم بلا إنترنت.", fr: "Sans internet : touchez « SMS avec GPS » ou appelez directement le 14. Le GPS marche sans internet." },
      act: { name: "sms", arg: "" } },
    { id: "no_network", kw: /ريزو|شبكة|réseau|reseau|reseaux|gsm|radar|mesh|تغطية/,
      ex: ["ماكانش لا انترنت لا ريزو", "لا توجد شبكة ولا إنترنت", "pas de réseau du tout", "aucun réseau ni internet", "كيفاش يخدم الرادار", "c'est quoi le radar", "le mode mesh"],
      a: { ar: "بلا حتى شبكة: التبليغ يتحفظ فالتيليفون. فصفحة «رادار» تقدر تعطيه لتيليفون آخر برمز QR، ولا لعلبة البرج بالبلوتوث. أول تيليفون يلقى الشبكة يبعثو، والبرج يرحّلو بـ LoRa.",
           fr: "Sans aucun réseau, le signalement est gardé sur le téléphone. Dans « Radar », donnez-le à un autre téléphone par QR ou au boîtier de la tour en Bluetooth. Le premier téléphone qui trouve du réseau l'envoie ; la tour le relaie en LoRa." },
      act: { name: "go", arg: "radar" } },
    { id: "numbers", kw: /رقم|أرقام|ارقام|نيمرو|num[eé]ro|urgence|طوارئ|sos/,
      ex: ["أرقام الطوارئ", "واش هو رقم الحماية", "les numéros d'urgence", "quel numéro appeler", "نيمرو الحماية"],
      a: { ar: "الحماية المدنية 14 ولا 1021، الغابات 1070، الدرك 1055، الشرطة 1548. هاهم فصفحة الطوارئ.",
           fr: "Protection Civile 14 ou 1021, Forêts 1070, Gendarmerie 1055, Police 1548. Ils sont dans l'écran Urgence." },
      act: { name: "go", arg: "sos" } },

    // ---------------------------------------------------------------- advice
    { id: "during", kw: /أثناء|اثناء|وقت|pendant|r[eé]agir|نهرب|fuir/,
      ex: ["واش ندير وقت الحريق", "ماذا أفعل أثناء الحريق", "que faire pendant un feu", "comment réagir face à un incendie", "وين نهرب", "comment fuir un incendie"],
      a: { ar: "ابعد عكس الريح ولهبط، ما تقربش باش تصوّر. فالدخان: اطّاطا وحط قماش مبلول على نيفك. خلّي الطريق للحماية المدنية.",
           fr: "Éloignez-vous contre le vent et vers le bas de la pente, ne vous approchez pas pour filmer. Dans la fumée : baissez-vous, tissu mouillé sur le nez. Laissez passer les secours." },
      act: { name: "tip", arg: "during" } },
    { id: "before", kw: /وقاية|نصائح|نصيحة|pr[eé]vention|conseil|[eé]viter|نتفادى/,
      ex: ["نصائح الوقاية", "كيفاش نتفادى الحرائق", "كيف نمنع حرائق الغابات", "conseils de prévention", "comment éviter les feux de forêt"],
      a: { ar: "ما تشعلش النار فالغابة، ما ترميش السجائر ولا الزجاج، ونقّي الحشيش اليابس 50 متر حول الدار.",
           fr: "Pas de feu en forêt, ni mégots ni verre jetés, et débroussaillez 50 mètres autour des maisons." },
      act: { name: "tip", arg: "before" } },
    { id: "after", kw: /بعد|apr[eè]s/,
      ex: ["واش ندير بعد الحريق", "ماذا أفعل بعد الحريق", "que faire après le feu", "après un incendie"],
      a: { ar: "ما ترجعش حتى تسمحلك السلطات، ورد بالك من الجمر والشجر المحروق، وبلّغ إذا شعلت النار من جديد.",
           fr: "Ne revenez pas sans l'accord des autorités, attention aux braises et aux arbres brûlés, signalez toute reprise." },
      act: { name: "tip", arg: "after" } },
    { id: "bbq", kw: /شواء|شوا|بربكيو|كانون|barbecue|bbq|m[eé]choui|grillade|camping|ردم|زبل|d[eé]chets/,
      ex: ["نقدر نشوي فالغابة", "هل يمكنني الشواء قرب الغابة", "est-ce que je peux faire un barbecue en forêt", "brûler des déchets dans le jardin", "حرق الزبل فالجردة", "feu de camp autorisé"],
      a: { ar: "ممنوع تشعل النار داخل الغابة ولا قريب منها (أقل من 200 م)، خاصة فالصيف ونهار الريح. إذا شويت فالدار: بعيد على الشجر، ماء قريب، وطفّي الجمر كامل. Help Us يصنّف الشواء البعيد على الغابة «نشاط حراري محدود» بلا إنذار.",
           fr: "Interdit de faire du feu en forêt ou à moins de 200 m, surtout l'été et par vent. Chez vous : loin des arbres, de l'eau à portée, braises bien éteintes. Help Us classe un barbecue loin de la forêt en « activité thermique limitée », sans alarme." } },
    { id: "cigarette", kw: /سيجار|دخان السجائر|mégot|megot|cigarette/,
      ex: ["السيجارة تشعل الغابة", "هل السجائر تسبب الحرائق", "un mégot peut-il déclencher un feu", "jeter une cigarette par la fenêtre"],
      a: { ar: "واه، عقب سيجارة مشعول يكفي باش يشعل الحشيش اليابس. طفّيها مليح وما ترميهاش من الطوموبيل.",
           fr: "Oui : un mégot mal éteint suffit à enflammer l'herbe sèche. Éteignez-le bien et ne le jetez jamais par la fenêtre." } },
    { id: "causes", kw: /أسباب|اسباب|سبب|causes?|pourquoi/,
      ex: ["واش هي أسباب الحرائق", "ما هي أسباب حرائق الغابات", "quelles sont les causes des feux de forêt", "pourquoi il y a des incendies l'été"],
      a: { ar: "أغلب الحرائق سببها الإنسان: حرق الأعشاب والزبل، السجائر، النار تاع الشواء، وأحياناً إشعال متعمد. والسخانة، الجفاف والريح يزيدوها تنتشر.",
           fr: "La plupart des feux sont d'origine humaine : brûlages, mégots, barbecues, parfois des actes volontaires. Chaleur, sécheresse et vent les font se propager." } },
    { id: "law", kw: /قانون|عقوبة|ممنوع|loi|interdit|amende|sanction/,
      ex: ["واش هي العقوبة على حرق الغابة", "هل إشعال النار في الغابة ممنوع", "est-ce interdit de faire du feu en forêt", "quelle sanction pour un incendie volontaire"],
      a: { ar: "إشعال النار فالغابة ممنوع ويعاقب عليه القانون، والحرق المتعمد جريمة خطيرة. للتفاصيل اسأل محافظة الغابات 1070 ولا الدرك 1055.",
           fr: "Faire du feu en forêt est interdit et puni par la loi ; l'incendie volontaire est un crime grave. Pour les détails : Forêts 1070 ou Gendarmerie 1055." } },
    { id: "volunteer", kw: /تطوع|متطوع|نعاون|b[eé]n[eé]vol|aider/,
      ex: ["كيفاش نتطوع", "بغيت نعاون فالحرائق", "comment devenir bénévole", "je veux aider contre les incendies"],
      a: { ar: "تقدر تتطوع مع الهلال الأحمر الجزائري ولا الجمعيات البيئية، وتعاون فالتشجير. فوقت الحريق: ما تدخلش للنار، خلّي الخدمة للحماية المدنية.",
           fr: "Engagez-vous avec le Croissant-Rouge Algérien ou une association environnementale, et participez au reboisement. Pendant un feu, n'entrez jamais dans la zone : c'est le rôle de la Protection Civile." } },
    { id: "reforest", kw: /تشجير|غرس|reboisement|planter|arbres?/,
      ex: ["إعادة التشجير بعد الحريق", "كيفاش نغرسو الشجر", "le reboisement après un incendie", "quels arbres planter"],
      a: { ar: "بعد الحريق، محافظة الغابات تحدد المساحة المحروقة (بالأقمار الصناعية dNBR) وتبرمج التشجير بأنواع محلية تقاوم الجفاف، مع حماية الأرض من الانجراف.",
           fr: "Après un feu, les Forêts mesurent la zone brûlée (dNBR par satellite) et programment un reboisement en essences locales résistantes à la sécheresse, en protégeant le sol de l'érosion." } },

    // ---------------------------------------------------------------- app data
    { id: "risk", kw: /خطر|risque|danger|طقس|m[eé]t[eé]o|سخانة|ريح|vent/,
      ex: ["واش هو الخطر اليوم", "ما هو خطر الحريق اليوم", "quel est le risque aujourd'hui", "risque de feu du jour", "كيفاش الطقس اليوم"],
      a: { ar: (c) => c.risk ? `خطر الحريق اليوم ${c.risk}.` : "ما عنديش معلومات الطقس دروك. افتح الخريطة كي يرجع الإنترنت.",
           fr: (c) => c.risk ? `Le risque de feu aujourd'hui est ${c.risk.toLowerCase()}.` : "Je n'ai pas la météo pour l'instant. Ouvrez la carte quand internet revient." },
      act: { name: "go", arg: "map" } },
    { id: "risk_index", kw: /مؤشر|indice|calcul|comment.*risque/,
      ex: ["كيفاش تحسبو الخطر", "كيف يتم حساب مؤشر الخطر", "comment est calculé le risque", "c'est quoi l'indice de risque"],
      a: { ar: "مؤشر من 0 لـ 11: الحرارة القصوى، الرطوبة الدنيا، سرعة الريح، وعدد الأيام بلا مطر (Open-Meteo). ونموذج Help Us يعطي رأي ثاني على الانتشار.",
           fr: "Un indice de 0 à 11 : température maximale, humidité minimale, vent et jours sans pluie (Open-Meteo). Le modèle Help Us donne un second avis sur la propagation." } },
    { id: "satellite", kw: /قمر|ساتل|satellite|صور جوية/,
      ex: ["وريلي الأقمار الصناعية", "عرض صور القمر الصناعي", "montre l'image satellite", "vue satellite"],
      a: { ar: "هاهي صور الأقمار الصناعية.", fr: "Voici l'image satellite." }, act: { name: "layer", arg: "satellite" } },
    { id: "firms", kw: /nasa|firms|حرارية|points chauds|hotspot|viirs|modis/,
      ex: ["النقاط الحرارية تاع ناسا", "ما هو نظام FIRMS", "c'est quoi NASA FIRMS", "points chauds satellite", "VIIRS MODIS"],
      a: { ar: "FIRMS تاع NASA يعطي النقاط الحرارية من الأقمار VIIRS (375 م) و MODIS (1 كم) فأقل من 3 ساعات. Help Us يحسب منها المساحة، الاتجاه والشدة. هاهي على الخريطة.",
           fr: "NASA FIRMS fournit les points chauds des satellites VIIRS (375 m) et MODIS (1 km) en moins de 3 h. Help Us en tire la surface, la direction et l'intensité. Les voici sur la carte." },
      act: { name: "layer", arg: "firms" } },
    { id: "risk_layer", kw: /خريطة الخطر|carte de risque|carte des risques/,
      ex: ["وريلي خريطة الخطر", "خريطة المخاطر", "affiche la carte de risque"],
      a: { ar: "هاهي خريطة الخطر المحسوبة بالأقمار الصناعية.", fr: "Voici la carte de risque calculée par satellite." }, act: { name: "layer", arg: "risk" } },
    { id: "locate", kw: /موقعي|وين راني|o[uù] suis|ma position|gps/,
      ex: ["وين راني", "حدد موقعي", "où suis-je", "trouve ma position"],
      a: { ar: "راني نحوّس على موقعك بالـ GPS.", fr: "Je cherche votre position GPS." }, act: { name: "locate", arg: "" } },
    { id: "status", kw: /حالة|تبليغي|statut|status|mon signalement/,
      ex: ["واش صرا فالتبليغ تاعي", "ما حالة بلاغي", "où en est mon signalement", "statut de mon signalement"],
      a: { ar: (c) => c.status ? `آخر تبليغ تاعك: ${c.status}.` : "ما بلّغت على حتى حريق من هاد التيليفون.",
           fr: (c) => c.status ? `Votre dernier signalement : ${c.status}.` : "Aucun signalement envoyé depuis ce téléphone." } },
    { id: "install", kw: /ثبت|ثبّت|install|تنزيل|télécharg/,
      ex: ["كيفاش نثبت التطبيق", "تثبيت التطبيق", "comment installer l'application", "télécharger l'app"],
      a: { ar: "باش تثبّت التطبيق: اضغط «ثبّت التطبيق» الفوق، ولا فالآيفون: مشاركة ثم «إضافة إلى الشاشة الرئيسية».",
           fr: "Pour installer : bouton « Installer l'app » en haut, ou sur iPhone : Partager puis « Sur l'écran d'accueil »." } },
    { id: "map", kw: /خريطة|carte|map/,
      ex: ["افتح الخريطة", "وريلي الخريطة", "ouvre la carte", "montre la carte"],
      a: { ar: "هاهي الخريطة.", fr: "Voici la carte." }, act: { name: "go", arg: "map" } },

    // ---------------------------------------------------------------- remote sensing + project (jury)
    { id: "ndvi", kw: /ndvi/,
      ex: ["واش هو NDVI", "ما هو مؤشر NDVI", "c'est quoi le NDVI", "indice de végétation"],
      a: { ar: "NDVI = (تحت الأحمر القريب − الأحمر) / (تحت الأحمر القريب + الأحمر). يقيس صحة الغطاء النباتي من −1 لـ +1؛ الغابة الكثيفة فوق 0.6.",
           fr: "NDVI = (PIR − Rouge) / (PIR + Rouge). Il mesure la vigueur de la végétation de −1 à +1 ; une forêt dense dépasse 0,6." } },
    { id: "ndmi", kw: /ndmi|رطوبة النبات|humidit[eé] de la v[eé]g/,
      ex: ["واش هو NDMI", "مؤشر رطوبة النبات", "c'est quoi le NDMI", "humidité de la végétation satellite"],
      a: { ar: "NDMI = (NIR − SWIR1) / (NIR + SWIR1) من Sentinel-2. كي يكون منخفض النبات ناشف ويشعل بالزربة: ندخلوه فخريطة الخطر.",
           fr: "NDMI = (PIR − SWIR1) / (PIR + SWIR1) sur Sentinel-2. Bas = végétation sèche et très inflammable : il entre dans la carte de risque." } },
    { id: "dnbr", kw: /dnbr|nbr|محروقة|br[uû]l[eé]e|s[eé]v[eé]rit/,
      ex: ["كيفاش تحسبو المساحة المحروقة", "ما هو dNBR", "c'est quoi le dNBR", "calcul de la surface brûlée", "sévérité du feu"],
      a: { ar: "NBR = (NIR − SWIR2)/(NIR + SWIR2). dNBR = NBR قبل − NBR بعد الحريق (Sentinel-2). فوق 0.66 = حرق شديد حسب تصنيف USGS.",
           fr: "NBR = (PIR − SWIR2)/(PIR + SWIR2). dNBR = NBR avant − NBR après le feu (Sentinel-2). Au-delà de 0,66 : sévérité forte (classes USGS)." } },
    { id: "gee", kw: /earth engine|gee|sentinel|landsat|t[eé]l[eé]d[eé]tection|استشعار/,
      ex: ["واش هو Google Earth Engine", "الاستشعار عن بعد في المشروع", "télédétection dans le projet", "Sentinel-2 Google Earth Engine"],
      a: { ar: "نستعملو Google Earth Engine: خريطة الخطر (AHP: الغطاء ESA WorldCover، NDVI، NDMI، الانحدار، البعد على السكنات، تاريخ الحرائق) وخريطة المساحات المحروقة dNBR من Sentinel-2.",
           fr: "Google Earth Engine produit la carte de risque (AHP : ESA WorldCover, NDVI, NDMI, pente, distance au bâti, historique des feux) et la carte des zones brûlées dNBR Sentinel-2." } },
    { id: "sat_details", kw: /مساحة|اتجاه|شدة|surface|direction|intensit|frp/,
      ex: ["كيفاش تعرفو اتجاه الحريق", "كيف تحسبون مساحة الحريق وشدته", "comment calculez-vous la direction de propagation", "intensité du feu FRP"],
      a: { ar: "المساحة = عدد البكسلات × 14 هكتار (VIIRS). الاتجاه = جمع شعاع الريح وشعاع الصعود فالانحدار، مثلاً «شمال-شرق 45°». الشدة من FRP: أقل من 10 ميغاواط منخفضة، فوق 100 حرجة.",
           fr: "Surface = pixels × 14 ha (VIIRS). Direction = somme du vecteur vent et du vecteur pente, ex. « Nord-Est 45° ». Intensité par la FRP : < 10 MW faible, > 100 MW critique." } },
    { id: "towers", kw: /برج|أبراج|ابراج|tour|vigie|guet/,
      ex: ["واش هي أبراج المراقبة", "كيفاش يخدم البرج", "à quoi servent les tours de guet", "les tours de surveillance"],
      a: { ar: "أبراج المراقبة فيها كاميرا ذكية ولا مستشعر حراري وعلبة LoRa بالطاقة الشمسية. كي يجيها إنذار من تيليفون ولا تشوف دخان، توقّعو وتبعثو لمركز القيادة بـ LoRa ولا بالساتل.",
           fr: "Les tours de guet ont une caméra IA ou un capteur thermique et un boîtier LoRa solaire. Quand elles reçoivent une alerte d'un téléphone ou voient de la fumée, elles la signent et l'envoient au centre par LoRa ou satellite." },
      act: { name: "layer", arg: "incidents" } },
    { id: "lora", kw: /lora|868|433|sx1278|rfm95/,
      ex: ["واش هو LoRa", "c'est quoi LoRa", "comment marche la radio LoRa"],
      a: { ar: "LoRa راديو بطاقة ضعيفة فـ 433 ميغاهرتز (SX1278/RFM95)، يوصل لـ 15 حتى 20 كم بين الجبال بلا إنترنت ولا شبكة. فالنموذج الأولي محاكى بحسابات حقيقية للإشارة.",
           fr: "LoRa est une radio basse consommation à 433 MHz (SX1278/RFM95) qui porte à 15–20 km en relief, sans internet ni GSM. Dans le prototype, elle est simulée avec un vrai bilan de liaison." } },
    { id: "ai_photo", kw: /yolo|ذكاء|ia |intelligence|تحليل الصورة|classification|إنذار كاذب|fausse alerte/,
      ex: ["كيفاش الذكاء الاصطناعي يعرف الحريق", "كيف تتجنبون الإنذارات الكاذبة", "comment l'IA reconnaît un feu", "comment évitez-vous les fausses alertes", "YOLO"],
      a: { ar: "الصورة تتحلل فالتيليفون وفالخادم (YOLOv8 ولا طريقة الألوان). ومن بعد نزيدو السياق: غابة قريبة، الطقس، عدد الشهود، الساتل. الشواء البعيد على الغابة = «نشاط حراري محدود» بلا إنذار.",
           fr: "La photo est analysée sur le téléphone puis sur le serveur (YOLOv8 ou méthode couleurs), puis on ajoute le contexte : forêt proche, météo, témoins, satellite. Un barbecue loin de la forêt = « activité thermique limitée », sans alarme." } },
    { id: "agencies", kw: /وكالة|هيئات|agence|gendarmerie|croissant|درك|هلال/,
      ex: ["شكون يستعمل لوحة القيادة", "ما هي الهيئات المشاركة", "quelles agences utilisent le tableau de bord", "le centre de commandement multi-agences"],
      a: { ar: "مركز القيادة فيه 4 حسابات: الحماية المدنية (الشاحنات والماء)، محافظة الغابات (الغطاء النباتي والأبراج)، الدرك الوطني (غلق الطرق والتحقيق)، والهلال الأحمر (الإجلاء والإسعاف).",
           fr: "Le centre de commandement a 4 comptes : Protection Civile (engins, eau), Forêts (végétation, tours), Gendarmerie (routes, enquête), Croissant-Rouge (évacuation, secours)." } },
    { id: "project", kw: /help us|helpus|مشروع|projet|فريق|[eé]quipe|eco.?aware/,
      ex: ["واش هو Help Us", "عرفنا بالمشروع", "présente le projet Help Us", "c'est quoi cette application", "شكون الفريق"],
      a: { ar: "Help Us منصة جزائرية للكشف المبكر والإنذار السريع: تطبيق المواطن (حتى بلا شبكة)، أبراج مراقبة، أقمار صناعية NASA و Sentinel، ذكاء اصطناعي، ومركز قيادة لأربع هيئات. من فريق HELP US لـ ECO-AWARE 2026 بتلمسان.",
           fr: "Help Us est une plateforme algérienne de détection précoce et d'alerte rapide : app citoyenne (même sans réseau), tours de guet, satellites NASA et Sentinel, IA et centre de commandement pour 4 agences. Par l'équipe HELP US, ECO-AWARE 2026, Tlemcen." } },

    // ---------------------------------------------------------------- small talk
    { id: "who", kw: /شكون|من أنت|qui es|t'es qui|اسمك/,
      ex: ["شكون نتا", "من أنت", "qui es-tu", "comment tu t'appelles"],
      a: { ar: "أنا إيبو 🤖 مساعد Help Us. نخدم حتى بلا إنترنت.", fr: "Je suis Ibo 🤖, l'assistant de Help Us. Je fonctionne même sans internet." } },
    { id: "thanks", kw: /شكرا|يعطيك|بارك الله|merci|thanks/,
      ex: ["شكرا", "يعطيك الصحة", "merci beaucoup", "شكرا بزاف"],
      a: { ar: "العفو، ربي يحفظك. ما تنساش: 14 فحالة الخطر.", fr: "Avec plaisir. N'oubliez pas : le 14 en cas de danger." } },
    { id: "hello", kw: /سلام|مرحبا|صباح|مساء|bonjour|salut|bonsoir|hello|اهلا|أهلا/,
      ex: ["السلام عليكم", "صباح الخير", "مرحبا", "bonjour", "salut", "bonsoir"],
      a: { ar: "مرحبا! كيفاش نعاونك؟", fr: "Bonjour ! Comment puis-je aider ?" } },
    { id: "help", kw: /مساعدة|عاوني|aide|help|واش تقدر|que peux/,
      ex: ["واش تقدر تدير", "ساعدني", "que peux-tu faire", "aide-moi"],
      a: { ar: "نقدر نعاونك تبلّغ على حريق (حتى بلا شبكة)، نعطيك الأرقام، الإسعافات، نصائح الوقاية، الخطر اليوم، ونشرحلك الأقمار الصناعية والأبراج.",
           fr: "Je peux vous aider à signaler un feu (même sans réseau), donner les numéros, les premiers secours, la prévention, le risque du jour, et expliquer satellites et tours de guet." } },
    // ---------------------------------------------------------------- v5 : boussole, objet suspect, drone, reflet, tour
    { id: "compass", kw: /بوصلة|اتجاه|azimut|boussole|cap |triangul|direction du feu/,
      ex: ["كيفاش نستعمل البوصلة", "النار بعيدة عليا كيفاش نحدد الاتجاه", "واش هي البوصلة فالتطبيق", "comment utiliser la boussole", "le feu est loin comment donner la direction", "c'est quoi la triangulation", "كيفاش تحسبو مكان النار", "azimut du feu"],
      a: { ar: "فصفحة التبليغ: وجّه التيليفون نيشان للنار، البوصلة تعطي الزاوية (0° = الشمال). علّم «النار بعيدة عليا» وابعث. كي يبعثو جوج ولا ثلاثة ناس من بلايص مختلفة، السيرفر يقاطع الخطوط ويلقى مكان النار (تثليث). إذا الحساس ما خدمش، استعمل الشريط اليدوي.",
           fr: "Dans « Signaler » : pointez le téléphone vers le feu, la boussole donne l'azimut (0° = Nord). Cochez « le feu est loin de moi » et envoyez. Quand 2 ou 3 personnes visent depuis des endroits différents, le serveur croise les lignes et localise le feu (triangulation). Sans capteur, utilisez le curseur manuel." },
      act: { name: "go", arg: "report" } },
    { id: "suspect", kw: /عجلة|عجلات|بنو|pneu|suspect|مشبوه|مشبوهة|criminel|عمدا|متعمد/,
      ex: ["لقيت عجلة سيارة فالغابة", "كاين جسم مشبوه فالغابة", "شفت بنوات مرميين فالغابة", "j'ai trouvé un pneu dans la forêt", "objet suspect en forêt", "quelqu'un a déposé des pneus", "حريق متعمد", "risque d'incendie criminel"],
      a: { ar: "ما تقيسش الجسم وما تحاولش تحرقو ولا تنحيه. ابعد عليه، صوّرو من بعيد واختار نوع «عجلة سيارة / جسم مشبوه» فالتبليغ. ماشي إنذار حريق: يروح أوتوماتيك لإدارة الغابات والدرك الوطني (خطر إشعال متعمد).",
           fr: "Ne touchez pas l'objet, ne tentez ni de le brûler ni de le déplacer. Éloignez-vous, photographiez de loin et choisissez « Pneu / Objet suspect » dans le signalement. Ce n'est pas une alerte feu : il part automatiquement aux Forêts et à la Gendarmerie (risque d'incendie criminel)." },
      act: { name: "go", arg: "report" } },
    { id: "drone", kw: /درون|طيارة|drone|capsule|كبسول/,
      ex: ["واش يدير الدرون", "كيفاش يخدم الدرون", "comment fonctionne le drone", "c'est quoi le drone-in-a-box", "الطيارة بلا طيار تطفي النار", "les capsules extinctrices", "شحال يدير الدرون باش يوصل"],
      a: { ar: "Drone-in-a-Box (محاكاة فالديمو): كي البرج يأكد النار، الدرون يطلع وحدو من الصندوق بسرعة 70 كم/سا، يوصل فأقل من 5 دقايق فالقطاع، يطيّح كبسولات إطفاء فوق النار ويبعث فيديو مباشر للحماية المدنية والغابات.",
           fr: "Drone-in-a-Box (simulé dans la démo) : dès qu'une tour confirme le feu, le drone décolle seul de sa base à 70 km/h, arrive en moins de 5 min dans le secteur, largue des capsules extinctrices et envoie un flux vidéo à la Protection civile et aux Forêts." } },
    { id: "glare", kw: /انعكاس|زجاج|بلار|reflet|verre|glare|fausse alerte|faux positif/,
      ex: ["الشمس تنعكس على الزجاج والبرج يحسبها نار", "واش هو فلتر الانعكاس", "reflet du soleil sur une bouteille", "comment évitez-vous les fausses alertes du verre", "قرعة زجاج فالغابة", "filtre anti reflet"],
      a: { ar: "البرج ما يطلقش إنذار على الحرارة وحدها: لازم CO₂ يطلع ورادار HB100 يحس بحركة اللهب. إذا كاين غير لمعة/حرارة والـCO₂ عادي (~420) والرادار ساكت، هذا انعكاس زجاج: تنبيه وقائي برتقالي للغابات باش ينحّيو الزجاج قبل ما يشعل.",
           fr: "La tour ne déclenche pas sur la chaleur seule : il faut aussi le CO₂ et la turbulence du radar HB100. Point chaud ou éclat avec CO₂ normal (~420 ppm) et radar calme = reflet de verre : alerte préventive orange aux Forêts pour retirer le verre avant qu'il n'allume un feu." } },
    { id: "tower_auto", kw: /رذاذ|رش|brumis|extinction auto|suppression|خزان|r[eé]servoir|اطفاء اوتوماتيك|إطفاء آلي/,
      ex: ["كيفاش البرج يطفي وحدو", "واش هو الرذاذ الوقائي", "comment la tour éteint le feu", "c'est quoi la brumisation", "شحال فيه الخزان", "niveau du réservoir d'eau de la tour"],
      a: { ar: "كل برج (محاكاة) عندو خزان 3000 لتر و جوج أنظمة: رذاذ وقائي كي السخانة فوق 40° والرطوبة تحت 20%، وإطفاء أوتوماتيكي فأقل من ثانية كي الحرارة + CO₂ + الرادار يأكدو (3/3). الرشاشات توصل غير ~300 متر حول البرج.",
           fr: "Chaque tour (simulée) a un réservoir de 3000 L et deux systèmes : brumisation préventive au-delà de 40 °C et sous 20 % d'humidité, et extinction automatique en moins d'une seconde quand chaleur + CO₂ + radar confirment (3/3). Les buses ne couvrent que ~300 m autour de la tour." } },
    // ---------------------------------------------------------------- v7 : ma position, modes de boussole, carte de risque / zone
    { id: "mypos", kw: /موقعي|بدل الموقع|نبدل البلاصة|ma position|changer.*position|coordonn|إحداثيات|latitude/,
      ex: ["كيفاش نبدل موقعي", "الموقع غالط", "نحب نكتب الإحداثيات", "comment changer ma position", "ma position est fausse", "saisir des coordonnées", "GPS ما خدمش كيفاش نحط البلاصة", "déplacer mon point sur la carte"],
      a: { ar: "فصفحة التبليغ (الخطوة 3): «أعد تحديد موقعي بالـ GPS»، ولا «اختر على الخريطة» واضغط على البلاصة، ولا اكتب خط العرض وخط الطول واضغط «تطبيق». تقدر تاني تسحب النقطة الزرقاء فالخريطة. الموقع الجديد يتبدل فالبلاغ والخريطة والـ SMS.",
           fr: "Dans « Signaler » (étape 3) : « Reprendre ma position GPS », ou « Choisir sur la grande carte » puis touchez l'endroit, ou tapez latitude et longitude puis « Appliquer ». Vous pouvez aussi glisser le point bleu sur la carte. La nouvelle position est utilisée par le signalement, la carte et le SMS." },
      act: { name: "go", arg: "report" } },
    { id: "compass_modes", kw: /اتجاه الريح|ريح|vent|propagation|تقدم|اللهب يمشي|flammes avancent|mode.*boussole/,
      ex: ["كيفاش نعطي اتجاه الريح", "اللهب رايح لواش", "comment indiquer le vent", "les flammes avancent vers où", "واش هي أوضاع البوصلة", "modes de la boussole"],
      a: { ar: "البوصلة فيها 4 أوضاع: 💨 الدخان و🔥 النار (للتثليث)، ➡️ تقدّم اللهب (وين رايحة النار)، و🌬️ الريح (منين جاية). اختار الوضع، وجّه التيليفون، والقيمة تتحفظ وتتبعث مع البلاغ. للريح تقدر تستعمل زر «ريح الأرصاد».",
           fr: "La boussole a 4 modes : 💨 fumée et 🔥 feu (pour la triangulation), ➡️ avancée des flammes (vers où va le feu) et 🌬️ vent (d'où il vient). Choisissez le mode, pointez le téléphone : la valeur est gardée et envoyée avec le signalement. Pour le vent, le bouton « vent de la météo » remplit la valeur." },
      act: { name: "go", arg: "report" } },
    { id: "zone_risk", kw: /منطقة|zone|خريطة الخطر|carte de risque|احتمال/,
      ex: ["كيفاش نعرف الخطر فمنطقة", "خريطة الخطر فارغة", "risque d'une zone", "dessiner une zone", "واش هو احتمال الحريق هنا", "la carte de risque est vide"],
      a: { ar: "خريطة الخطر ما تكونش فارغة: بلا أقمار صناعية تبان شبكة ملوّنة (تقدير محلي، وبلا إنترنت تتحسب فالتيليفون). اضغط «📐 منطقة» ومن بعد زوج زوايا، تخرجلك المعدل والانحراف المعياري واحتمال الخطر المرتفع.",
           fr: "La carte de risque n'est jamais vide : sans image satellite, une grille colorée s'affiche (estimation locale, calculée sur le téléphone sans internet). Touchez « 📐 Zone » puis deux coins : vous obtenez la moyenne, l'écart-type et la probabilité de risque élevé." },
      act: { name: "go", arg: "map" } },
  ];

  // ------------------------------------------------------------ normalisation + features
  function norm(s) {
    return String(s || "").toLowerCase()
      .normalize("NFD").replace(/[̀-ͯ]/g, "")         // French accents
      .replace(/[ً-ٰٟـ]/g, "")                // Arabic diacritics + tatweel
      .replace(/[أإآٱ]/g, "ا").replace(/ة/g, "ه").replace(/ى/g, "ي").replace(/ؤ/g, "و").replace(/ئ/g, "ي")
      .replace(/[^\p{L}\p{N}\s]/gu, " ").replace(/\s+/g, " ").trim();
  }
  const STOP = new Set(["le", "la", "les", "de", "des", "du", "un", "une", "et", "a", "en", "je", "il", "est", "pour", "que", "qui", "ce", "c",
    "في", "من", "على", "الى", "ان", "و", "يا", "هل", "ما", "راني", "واش", "هو", "هي", "تاع"]);
  function feats(text) {
    const f = new Map();
    const add = (k, w) => f.set(k, (f.get(k) || 0) + w);
    for (const w of norm(text).split(" ")) {
      if (!w || STOP.has(w)) continue;
      add("w:" + w, 1.5);
      const stem = w.replace(/^(ال|وال|بال|فال|لل)/, "");
      if (stem !== w && stem.length > 1) add("w:" + stem, 1);
      const p = ` ${stem} `;
      for (let i = 0; i + 3 <= p.length; i++) add("g:" + p.slice(i, i + 3), 1);
    }
    return f;
  }
  // TF-IDF over all examples
  const docs = [];
  KB.forEach((it, k) => it.ex.forEach((e) => docs.push({ k, f: feats(e) })));
  const df = new Map();
  docs.forEach((d) => d.f.forEach((_, t) => df.set(t, (df.get(t) || 0) + 1)));
  const N = docs.length;
  const idf = (t) => Math.log(1 + N / (1 + (df.get(t) || 0)));
  function vec(f) {
    const v = new Map(); let n = 0;
    f.forEach((tf, t) => { const x = (1 + Math.log(tf)) * idf(t); v.set(t, x); n += x * x; });
    return { v, n: Math.sqrt(n) || 1 };
  }
  docs.forEach((d) => (d.vec = vec(d.f)));
  function cos(a, b) {
    let s = 0;
    const [x, y] = a.v.size < b.v.size ? [a, b] : [b, a];
    x.v.forEach((w, t) => { const z = y.v.get(t); if (z) s += w * z; });
    return s / (a.n * b.n);
  }

  /* Best intent for a question. ctx = { lang, online, risk, status }.
     Returns { say, actions, intent, score } or null when nothing is close enough. */
  function match(text, ctx) {
    const q = vec(feats(text));
    const best = new Map();
    docs.forEach((d) => { const s = cos(q, d.vec); if (s > (best.get(d.k) || 0)) best.set(d.k, s); });
    const raw = norm(text);
    let top = null;
    best.forEach((s, k) => {
      const it = KB[k];
      const score = s + (it.kw && (it.kw.test(raw) || it.kw.test(String(text).toLowerCase())) ? 0.15 : 0);
      if (!top || score > top.score) top = { k, score };
    });
    if (!top || top.score < 0.25) return null;
    const it = KB[top.k];
    const ans = it.a[ctx.lang] || it.a.fr;
    const act = typeof it.act === "function" ? it.act(ctx) : it.act;
    return { say: typeof ans === "function" ? ans(ctx) : ans, actions: act ? [act] : [], intent: it.id, score: Math.round(top.score * 100) / 100 };
  }

  window.IBO_KB = { match, norm, size: KB.length, examples: N };
})();
