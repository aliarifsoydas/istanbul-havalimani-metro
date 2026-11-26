// İSPARK otoparklarını raylı sistem / Metrobüs istasyonlarıyla eşleştirir.
//
// Girdi : worker.js içindeki NETWORK (istasyon koordinatları)
//         İBB İSPARK açık servisi (api.ibb.gov.tr/ispark) — otopark, koordinat, tarife
// Çıktı : park/otopark-istasyon.json
//         park/osrm-onbellek.json (yürüyüş mesafesi önbelleği; silinirse yeniden sorulur)
//
//   node park/eslestir.mjs      # önbellek boşken ~30 dk (OSRM'ye 2,5 sn'de bir istek)
//
// Yöntem, worker.js'teki aktarma hesabıyla aynı ilkelere dayanır:
//   1. Kuş uçuşu ON_ELEME metre içindeki istasyonlar aday alınır. Bu yalnızca bir
//      hesap sınırıdır, tasarım eşiği değil: otopark "uzak" diye elenmez, yürüme
//      süresi toplam süreye eklenir ve uzak otopark kendi kendini cezalandırır.
//   2. Yürüyüş mesafesi OSRM foot profilinden gelir; kuş uçuşu kullanılmaz.
//      (Sağlama: Küçükçekmece Metrobüs ↔ Marmaray bu servisle 697 m — README 694 m.)
//   3. Yürüme süresi = metre / 80 (worker.js ile aynı hız).
//
// Bilinen sınırlar: istasyon koordinatı girişi değil istasyonun merkezini
// gösterir; istasyona doğrudan bağlı zemin altı otoparklarda yüzey rotası gerçek
// yürüyüşten uzun çıkabilir. Otopark koordinatı İSPARK'ın verdiği tek noktadır.
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const ISPARK = "https://api.ibb.gov.tr/ispark";
const OSRM = "https://routing.openstreetmap.de/routed-foot/table/v1/foot/";
const UA = { "User-Agent": "istanbul-metro-eslestir/1" };
const ON_ELEME = 800;   // m, kuş uçuşu — hesap sınırı
const YURUME = 80;      // m/dk — worker.js ile aynı

const bekle = (ms) => new Promise((r) => setTimeout(r, ms));
const rad = (d) => (d * Math.PI) / 180;
function kusUcusu(a, b) {
  const x = Math.sin(rad(b[0] - a[0]) / 2) ** 2 +
    Math.cos(rad(a[0])) * Math.cos(rad(b[0])) * Math.sin(rad(b[1] - a[1]) / 2) ** 2;
  return 2 * 6371000 * Math.asin(Math.sqrt(x));
}
async function getir(url, deneme = 3) {
  for (let k = 1; ; k++) {
    try {
      const res = await fetch(url, { headers: UA, signal: AbortSignal.timeout(30000) });
      if (res.status === 429 && k < deneme) { await bekle(60000); continue; }  // hız sınırı: üstüne gitme
      if (!res.ok) throw new Error("HTTP " + res.status);
      return await res.json();
    } catch (e) {
      if (k >= deneme) throw e;
      await bekle(5000);
    }
  }
}

// OSRM yanıtları diskte saklanır: koordinatlar değişmedikçe aynı çift bir daha
// sorulmaz, yarıda kalan çalıştırma kaldığı yerden sürer.
const ONBELLEK_DOSYA = ROOT + "park/osrm-onbellek.json";
const ONBELLEK = JSON.parse(await readFile(ONBELLEK_DOSYA, "utf8").catch(() => "{}"));
const cift = (a, b) => a.join(",") + ">" + b.join(",");
async function yuruyus(c, hedefler) {
  const eksik = hedefler.filter((p) => !(cift(c, p) in ONBELLEK));
  if (eksik.length) {
    // Tek istekte otopark → eksik tüm istasyonlar (OSRM koordinatı lng,lat sırasıyla ister)
    const noktalar = [c, ...eksik].map((p) => p[1] + "," + p[0]).join(";");
    try {
      const t = await getir(`${OSRM}${noktalar}?sources=0&destinations=${eksik.map((_, k) => k + 1).join(";")}&annotations=distance`);
      if (t.code === "Ok") {
        eksik.forEach((p, k) => { if (t.distances[0][k] != null) ONBELLEK[cift(c, p)] = Math.round(t.distances[0][k]); });
        await writeFile(ONBELLEK_DOSYA, JSON.stringify(ONBELLEK, null, 0).replace(/,"/g, ',\n"') + "\n");
      }
    } catch { /* eksik kalanlar aşağıda null döner */ }
    await bekle(2500);                       // herkese açık sunucu: 1 istek/sn bile 429 verdi
  }
  return hedefler.map((p) => ONBELLEK[cift(c, p)] ?? null);
}

// "0-1 Saat : 80,00;1-2 Saat : 90,00;…;Tam Gün : 260,00" → [[1,80],[2,90],…,[24,260]]
// Tanınmayan bir etiket varsa null döner; ham metin ayrıca saklanır, uydurma yok.
function tarifeCoz(ham) {
  if (!ham) return null;
  const out = [];
  for (const parca of ham.split(";").map((s) => s.trim()).filter(Boolean)) {
    const m = parca.match(/^(?:(\d+)-(\d+) Saat|(Tam Gün)) : ([\d.]+),(\d\d)$/);
    if (!m) return null;
    out.push([m[3] ? 24 : +m[2], +(m[4].replace(/\./g, "") + "." + m[5])]);
  }
  return out.length ? out : null;
}

// --- istasyonlar -----------------------------------------------------------
const kaynak = await readFile(ROOT + "worker.js", "utf8");
const NETWORK = JSON.parse(kaynak.match(/^const NETWORK = (\{.*\});?$/m)[1]);
const ISTASYON = [];
for (const [hat, L] of Object.entries(NETWORK.L)) {
  L.n.forEach((ad, i) => ISTASYON.push({ hat, i, ad, p: L.p[i], tur: L.k }));
}

// --- otoparklar ------------------------------------------------------------
const liste = await getir(ISPARK + "/Park");
console.log(`${ISTASYON.length} istasyon, ${liste.length} otopark; ön eleme ${ON_ELEME} m`);

const otoparklar = [];
let osrmYok = 0, tarifeYok = 0;
for (const o of liste.sort((a, b) => a.parkID - b.parkID)) {
  const c = [+o.lat, +o.lng];
  const aday = ISTASYON.map((s) => ({ s, kus: kusUcusu(c, s.p) })).filter((x) => x.kus <= ON_ELEME);
  if (!aday.length) continue;

  const mesafe = await yuruyus(c, aday.map((x) => x.s.p));
  if (mesafe.some((m) => m == null)) osrmYok++;

  const istasyonlar = aday.map((x, k) => {
    // Rota uçları en yakın yola oturtulduğu için kuş uçuşundan kısa çıkabilir; alt sınır kuş uçuşu.
    const yuru = mesafe[k] != null ? Math.round(Math.max(mesafe[k], x.kus)) : null;
    return { hat: x.s.hat, i: x.s.i, ad: x.s.ad, tur: x.s.tur, kus: Math.round(x.kus),
      yuru, dk: yuru == null ? null : Math.max(1, Math.round(yuru / YURUME)) };
  }).sort((a, b) => (a.yuru ?? 1e9) - (b.yuru ?? 1e9) || a.kus - b.kus);

  let detay = {};
  try { detay = (await getir(`${ISPARK}/ParkDetay?id=${o.parkID}`))[0] ?? {}; } catch { /* tarife null kalır */ }
  await bekle(300);
  const tarife = tarifeCoz(detay.tariff);
  if (!tarife) tarifeYok++;

  otoparklar.push({
    id: o.parkID, ad: o.parkName, tip: o.parkType, ilce: o.district,
    lat: c[0], lng: c[1], kap: o.capacity, saat: o.workHours, ucretsizDk: o.freeTime,
    pd: /\bPD\b/.test(o.parkName),          // adında "PD" (Park et Devam et) geçenler
    tarife, tarifeHam: detay.tariff ?? null, aylik: detay.monthlyFee || null,
    istasyonlar,
  });
  const e = istasyonlar[0];
  console.log(`  ${String(o.parkID).padStart(4)} ${o.parkName.slice(0, 44).padEnd(44)} → ${e.hat} ${e.ad}: ${e.yuru ?? "?"} m (kuş uçuşu ${e.kus})`);
}

// --- çıktı -----------------------------------------------------------------
const cikti = {
  uretim: new Date().toISOString().slice(0, 10),
  kaynak: { otopark: ISPARK, yuruyus: "OSRM foot (routing.openstreetmap.de)", istasyon: "worker.js NETWORK" },
  yontem: { onElemeM: ON_ELEME, yurumeMDk: YURUME },
  otoparklar,
};
const satirlar = otoparklar.map((o) => "    " + JSON.stringify(o)).join(",\n");
await writeFile(ROOT + "park/otopark-istasyon.json",
  JSON.stringify({ ...cikti, otoparklar: [] }, null, 2).replace('"otoparklar": []', '"otoparklar": [\n' + satirlar + "\n  ]") + "\n");

const yolDisi = otoparklar.filter((o) => o.tip !== "YOL ÜSTÜ");
const oran = otoparklar.flatMap((o) => o.istasyonlar.slice(0, 1)).filter((s) => s.yuru && s.kus >= 50).map((s) => s.yuru / s.kus);
console.log(`${otoparklar.length} otopark eşleşti (${yolDisi.length} yol dışı, ${otoparklar.filter((o) => o.pd).length} PD)`);
console.log(`  OSRM yanıtsız: ${osrmYok} · tarifesi çözülemeyen: ${tarifeYok}`);
console.log(`  dolambaç (yürüyüş ÷ kuş uçuşu, en yakın istasyon): ortalama ×${(oran.reduce((a, b) => a + b, 0) / oran.length).toFixed(2)}`);
for (const lim of [5, 10, 15]) {
  const f = yolDisi.filter((o) => o.istasyonlar[0].dk != null && o.istasyonlar[0].dk <= lim);
  console.log(`  yol dışı, en yakın istasyona ≤${lim} dk: ${f.length} otopark, ${f.reduce((a, o) => a + o.kap, 0)} araçlık`);
}
