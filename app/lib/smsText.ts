/**
 * Extra alert lines in local languages for SMS. Off unless SMS_LANGUAGES is set in .env.local,
 * e.g. SMS_LANGUAGES=te,hi,ur  (English is always sent first).
 * Note: non-English SMS are Unicode, so each message costs more SMS segments.
 * Have a native speaker check the wording before real use.
 */
export type AlertType = "fire" | "gas" | "intrusion" | "water";

const LINES: Record<string, Record<AlertType, (place: string) => string>> = {
  te: {
    fire: (p) => `సేఫ్‌లింక్: ${p} వద్ద అగ్ని ప్రమాదం. వెంటనే బయటకు రండి. 101 / 112కు కాల్ చేయండి.`,
    gas: (p) => `సేఫ్‌లింక్: ${p} వద్ద గ్యాస్ లీక్. స్విచ్‌లు, మంటలు వాడకండి. కిటికీలు తెరవండి.`,
    intrusion: (p) => `సేఫ్‌లింక్: ${p} వద్ద చొరబాటు అనుమానం. 100 / 112కు కాల్ చేయండి.`,
    water: (p) => `సేఫ్‌లింక్: ${p} వద్ద నీటి లీకేజీ. విద్యుత్ సరఫరా ఆపండి.`,
  },
  hi: {
    fire: (p) => `सेफलिंक: ${p} पर आग। तुरंत बाहर निकलें। 101 / 112 पर कॉल करें।`,
    gas: (p) => `सेफलिंक: ${p} पर गैस रिसाव। स्विच या आग न जलाएं। खिड़कियां खोलें।`,
    intrusion: (p) => `सेफलिंक: ${p} पर घुसपैठ का संदेह। 100 / 112 पर कॉल करें।`,
    water: (p) => `सेफलिंक: ${p} पर पानी का रिसाव। बिजली बंद करें।`,
  },
  ur: {
    fire: (p) => `سیف لنک: ${p} پر آگ۔ فوراً باہر نکلیں۔ 101 / 112 پر کال کریں۔`,
    gas: (p) => `سیف لنک: ${p} پر گیس کا اخراج۔ سوئچ یا آگ استعمال نہ کریں۔ کھڑکیاں کھولیں۔`,
    intrusion: (p) => `سیف لنک: ${p} پر نقب زنی کا شبہ۔ 100 / 112 پر کال کریں۔`,
    water: (p) => `سیف لنک: ${p} پر پانی کا رساؤ۔ بجلی بند کریں۔`,
  },
};

/** "\n<te line>\n<hi line>…" for the languages in SMS_LANGUAGES, or "" when none are set. */
export function localLines(type: AlertType, place: string) {
  const langs = (process.env.SMS_LANGUAGES ?? "")
    .split(",")
    .map((l) => l.trim().toLowerCase())
    .filter((l) => l in LINES);
  return langs.map((l) => `\n${LINES[l][type](place)}`).join("");
}
