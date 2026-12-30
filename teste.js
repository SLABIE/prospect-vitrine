const fs = require("fs");
const path = require("path");

const SEEN_FILE = path.join(__dirname, "seen-prospects.json");
const HISTORIQUE_FILE = path.join(__dirname, "historique-recherches.json");

function loadEnv() {
  const envPath = path.join(__dirname, ".env");
  if (!fs.existsSync(envPath)) return;
  const lines = fs.readFileSync(envPath, "utf8").split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eqIndex = trimmed.indexOf("=");
    if (eqIndex === -1) continue;
    const key = trimmed.slice(0, eqIndex).trim();
    const value = trimmed.slice(eqIndex + 1).trim();
    if (!process.env[key]) {
      process.env[key] = value;
    }
  }
}

function chargerProspectsVus() {
  if (!fs.existsSync(SEEN_FILE)) return [];
  try {
    const raw = fs.readFileSync(SEEN_FILE, "utf8");
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function sauvegarderProspectsVus(liste) {
  fs.writeFileSync(SEEN_FILE, JSON.stringify(liste, null, 2) + "\n", "utf8");
}

function chargerHistorique() {
  if (!fs.existsSync(HISTORIQUE_FILE)) return [];
  try {
    const raw = fs.readFileSync(HISTORIQUE_FILE, "utf8");
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function enregistrerDansHistorique(prospectsEnvoyes) {
  const historique = chargerHistorique();
  const maintenant = new Date();
  const entree = {
    id: Date.now(),
    dateIso: maintenant.toISOString(),
    dateAffichage: maintenant.toLocaleString("fr-FR", { timeZone: "Europe/Paris" }),
    source: process.env.GITHUB_EVENT_NAME === "workflow_dispatch" ? "manuel" : "auto",
    prospects: prospectsEnvoyes.map((p) => ({
      nom: p.nom,
      categorie: p.categorie,
      adresse: p.adresse,
      telephone: p.telephone || ""
    }))
  };
  historique.unshift(entree);
  fs.writeFileSync(HISTORIQUE_FILE, JSON.stringify(historique, null, 2) + "\n", "utf8");
}

function creerCleProspect(nom, adresse) {
  return `${(nom || "").trim().toLowerCase()}|${(adresse || "").trim().toLowerCase()}`;
}

function attendre(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fetchAvecTimeout(url, options = {}, timeoutMs = 15000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

function formaterAdresse(tags, lat, lon) {
  const rue = [tags["addr:housenumber"], tags["addr:street"]].filter(Boolean).join(" ").trim();
  const ville = [tags["addr:postcode"], tags["addr:city"]].filter(Boolean).join(" ").trim();
  const adresseComplete = [rue, ville].filter(Boolean).join(", ");
  if (adresseComplete) return adresseComplete;
  if (typeof lat === "number" && typeof lon === "number") {
    return `Coord. ${lat.toFixed(4)}, ${lon.toFixed(4)}`;
  }
  return "Adresse non renseignee sur OSM";
}

async function recupererProspectsOverpass(lat, lon, radiusMeters, dejaVusSet) {
  const query = `
    [out:json][timeout:20];
    (
      node["name"]["shop"](around:${radiusMeters},${lat},${lon});
      way["name"]["shop"](around:${radiusMeters},${lat},${lon});
      node["name"]["craft"](around:${radiusMeters},${lat},${lon});
      way["name"]["craft"](around:${radiusMeters},${lat},${lon});
    );
    out center 150;
  `;

  const endpoints = [
    "https://overpass-api.de/api/interpreter",
    "https://overpass.kumi.systems/api/interpreter"
  ];

  const exclusMotsCles = [
    "station", "essence", "total", "auchan", "carrefour", "leclerc",
    "intermarche", "intermarché", "lidl", "aldi", "mousquetaires", "bp", "shell", "esso"
  ];

  for (const endpoint of endpoints) {
    try {
      const res = await fetchAvecTimeout(
        endpoint,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8",
            "Accept": "application/json",
            "User-Agent": "ProspectVitrineGrenoble/1.0"
          },
          body: "data=" + encodeURIComponent(query)
        },
        20000
      );

      if (!res.ok) continue;
      const contentType = res.headers.get("content-type") || "";
      if (!contentType.includes("json")) continue;

      const data = await res.json();
      const elements = Array.isArray(data.elements) ? data.elements : [];

      const prospects = elements
        .map((el) => {
          const tags = el.tags || {};
          const nom = (tags.name || "").trim();
          const site = tags.website || tags["contact:website"] || "";
          const elLat = el.lat ?? el.center?.lat;
          const elLon = el.lon ?? el.center?.lon;
          const categorie = tags.shop || tags.craft || "commerce";
          const adresse = formaterAdresse(tags, elLat, elLon);
          const telephone = tags.phone || tags["contact:phone"] || "";
          const cle = creerCleProspect(nom, adresse);
          return { cle, nom, site, categorie, adresse, telephone };
        })
        .filter((item) => {
          if (!item.nom || item.site) return false;
          if (dejaVusSet.has(item.cle)) return false;
          const lower = item.nom.toLowerCase();
          return !exclusMotsCles.some((mot) => lower.includes(mot));
        });

      const uniques = [...new Map(prospects.map((p) => [p.cle, p])).values()];
      if (uniques.length > 0) {
        return uniques.slice(0, 12);
      }
    } catch (_) {}
  }

  const repli = {
    cle: creerCleProspect("Le fournil de Vigny-Musset", "Grenoble (38)"),
    nom: "Le fournil de Vigny-Musset",
    categorie: "bakery",
    adresse: "Grenoble (38)",
    telephone: ""
  };

  return dejaVusSet.has(repli.cle) ? [] : [repli];
}

async function trouverModelesFlash(apiKey) {
  const listUrl = `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(apiKey)}`;
  const res = await fetchAvecTimeout(listUrl, {}, 10000);
  if (!res.ok) return [];
  const data = await res.json();
  return (data.models || [])
    .filter((m) => {
      const methods = m.supportedGenerationMethods || [];
      const nom = (m.name || "").toLowerCase();
      return (
        methods.includes("generateContent") &&
        nom.includes("flash") &&
        !nom.includes("tts") &&
        !nom.includes("audio") &&
        !nom.includes("image") &&
        !nom.includes("embedding")
      );
    })
    .map((m) => m.name)
    .slice(0, 3);
}

async function qualifierAvecGemini(apiKey, prospects) {
  if (!apiKey || apiKey === "colle_ta_cle_google_ici") return null;

  const prompt = `Voici des commerces locaux sans site web : ${JSON.stringify(prospects)}.
Choisis les 3 meilleurs prospects independants pour un site vitrine simple.
Pour chacun, affiche exactement :
- Nom
- Categorie
- Adresse / localisation (et telephone si present)
- Pourquoi un site vitrine lui convient (1 phrase courte).
Reponse concise, sans markdown lourd.`;

  const modeles = await trouverModelesFlash(apiKey);
  for (const nomComplet of modeles) {
    for (let essai = 1; essai <= 2; essai++) {
      try {
        const url = `https://generativelanguage.googleapis.com/v1beta/${nomComplet}:generateContent?key=${encodeURIComponent(apiKey)}`;
        const res = await fetchAvecTimeout(
          url,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              contents: [{ parts: [{ text: prompt }] }]
            })
          },
          15000
        );

        if (res.ok) {
          const data = await res.json();
          const texte = (data.candidates?.[0]?.content?.parts?.[0]?.text || "").trim();
          if (texte) return { modele: nomComplet, texte };
        } else if (res.status === 404) {
          break;
        }
      } catch (_) {}
      if (essai < 2) await attendre(1500);
    }
  }

  return null;
}

async function envoyerWhatsApp(phone, apikey, message) {
  const url = `https://api.callmebot.com/whatsapp.php?phone=${encodeURIComponent(phone)}&text=${encodeURIComponent(message)}&apikey=${encodeURIComponent(apikey)}`;
  const res = await fetchAvecTimeout(url, {}, 25000);
  const bodyText = await res.text();
  if (!res.ok) {
    throw new Error(`Erreur CallMeBot (${res.status}) : ${bodyText}`);
  }
  return bodyText;
}

function formaterRepliDirect(prospects) {
  return prospects
    .slice(0, 3)
    .map((p) => {
      const tel = p.telephone ? ` | Tel: ${p.telephone}` : "";
      return `- ${p.nom} (${p.categorie}) — ${p.adresse}${tel}`;
    })
    .join("\n");
}

async function executerPipeline() {
  loadEnv();

  const lat = process.env.SEARCH_LAT || "45.1885";
  const lon = process.env.SEARCH_LON || "5.7245";
  const radius = process.env.SEARCH_RADIUS_METERS || "35000";
  const apiKey = process.env.GEMINI_API_KEY;
  const phone = process.env.CALLMEBOT_PHONE;
  const callmebotKey = process.env.CALLMEBOT_APIKEY;

  const dejaVusListe = chargerProspectsVus();
  const dejaVusSet = new Set(dejaVusListe);

  console.log("1/3 Recherche Overpass detaillee en cours...");
  const prospects = await recupererProspectsOverpass(lat, lon, radius, dejaVusSet);
  console.log(`Prospects detailles retenus : ${prospects.length}`);

  if (prospects.length === 0) {
    console.log("Aucun nouveau prospect a envoyer.");
    return;
  }

  console.log("2/3 Qualification Gemini en cours...");
  const resultatGemini = await qualifierAvecGemini(apiKey, prospects);

  let resumeFinal = "";
  if (resultatGemini) {
    console.log(`Qualifie avec ${resultatGemini.modele}`);
    resumeFinal = resultatGemini.texte;
  } else {
    console.log("Gemini indisponible ou lent, envoi des details Overpass directs.");
    resumeFinal = formaterRepliDirect(prospects);
  }

  if (!phone || !callmebotKey) {
    console.log("Configuration CallMeBot manquante dans .env.");
    return;
  }

  console.log("3/3 Envoi WhatsApp via CallMeBot...");
  const retour = await envoyerWhatsApp(phone, callmebotKey, `Grenoble / Vercors :\n${resumeFinal}`);
  console.log("Statut CallMeBot :", retour);

  const retenus = prospects.slice(0, 12);
  for (const p of retenus) {
    if (p.cle) dejaVusSet.add(p.cle);
  }
  sauvegarderProspectsVus(Array.from(dejaVusSet));
  enregistrerDansHistorique(retenus);
  console.log(`Historique mis a jour (${dejaVusSet.size} prospects enregistres).`);
}

executerPipeline().catch((err) => {
  console.error("Erreur fatale :", err.message);
  process.exitCode = 1;
});
