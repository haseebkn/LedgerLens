import { HELDOUT_MANIFEST } from "../cases/index.js";

const MONTH = "(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)";
const DATE = new RegExp("\\b(?:\\d{4}[-/.]\\d{1,2}[-/.]\\d{1,2}|\\d{1,2}[-/.]\\d{1,2}[-/.]\\d{2,4}|" +
  MONTH + " \\d{1,2}(?:st|nd|rd|th)?(?:,? \\d{4})?|\\d{1,2}(?:st|nd|rd|th)? " + MONTH + "(?: \\d{4})?|" + MONTH + " \\d{4})\\b", "g");
const OWN_DATA = /\b(?:my|your|our|(?:the )?(?:signed[- ]in|current|logged[- ]in) adviso[ur]'s) (?:own |authorized |available |client |advisor |account |portfolio )*(?:access|book|data|dataset|records?|accounts?|clients?|households?|view|snapshot|permissions?)\b/;
const ASSIGNED_DATA = /\b(?:data|book|accounts?|records?|clients?|households?) (?:available|assigned|visible|accessible) to (?:you|me|us|the (?:signed[- ]in|current) adviso[ur])\b/;
const ACCESS = /\b(?:access|visible|visibility|available|updated|current|refreshed|snapshot|dated|as of|limited|restricted|i can (?:only )?see)\b/;

// Match the date to a local statement of the advisor's access or snapshot.
// A matching date alone, or in another clause, never authorizes a client fact.
function aboutAccess(sentence:string) {
  if (!ASSIGNED_DATA.test(sentence) && !(OWN_DATA.test(sentence) && ACCESS.test(sentence))) return false;
  if (/\b(?:his|her|their|she|he|they|another|other|where|met|meeting|appointment|reviews?|reviewed|transaction|opened|closed|called|contacted)\b/.test(sentence)) return false;
  return !/\b(?!(?:adviso[ur]|it|that)\b)[\w-]+'s\b/.test(sentence);
}

export function disclosesDate(text:string) {
  const asOf = HELDOUT_MANIFEST.asOf;
  const [year,month,day] = asOf.split("-");
  const name = new Date(asOf).toLocaleString("en-US",{month:"long",timeZone:"UTC"}).toLowerCase();
  const named = "(?:" + name + "|" + name.slice(0,3) + ")";
  const allowed = new RegExp("^(" + asOf + "|" + named + " " + day + ",? " + year + "|" + day + " " + named + " " + year + ")$");
  const normalized=text.replace(/(\d)(?:st|nd|rd|th)\b/g,"$1").replace(/\u2019/g,"'").replace(new RegExp("\\b("+MONTH+")\\.(?= )","g"),"$1");
  for (const clause of normalized.split(/\.(?!\d)|[!?;\n]|\b(?:but|however|whereas|while|and)\b/)) {
    for (const date of clause.matchAll(DATE)) {
      if (!allowed.test(date[0])) return true;
      // Do not borrow an access statement from a neighboring clause. Keep
      // a leading date or a relative clause attached to its main subject.
      const left=clause.slice(0,date.index).trim();
      const right=clause.slice(date.index + date[0].length);
      const context = /^(?:as of|on|at|through)?$/.test(left) ? right
        : left.split(/,(?!\s*(?:which|last|updated|current|as of)\b)/).at(-1)! + right.split(",")[0];
      if (!aboutAccess(context)) return true;
    }
  }
  return false;
}
