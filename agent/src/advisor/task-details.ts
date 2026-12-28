import { financialFigures } from "../lib/grounding.js";

/**
 * Approving a task saves its title, priority and due date. The summary only
 * appears on the proposal card, so a detail written there alone never reaches
 * the task list. Report those details, in the summary's own words.
 *
 * An address or contact detail is always part of the task, even when the
 * advisor only said "her new address". Figures and dates also explain why a
 * task was proposed, so they count only when the advisor stated them. Names
 * and topics recur in ordinary prose and are left to the tool description.
 */
export function detailsMissingFromTitle(
  task: { title: string; summary: string; due_date?: string }, request = "",
): string[] {
  const saved = task.title + " " + (task.due_date ?? "");
  const kept = keys([...contacts(saved, "giu"), ...figures(saved)]);
  const asked = keys(figures(request));
  const needed = [...contacts(task.summary), ...figures(task.summary).filter(detail => asked.has(detail.key))];
  return [...new Set(needed.filter(detail => !kept.has(detail.key)).map(detail => detail.text))];
}

/** Details with the same key are the same fact written differently. */
interface Detail { key: string; text: string }
const keys = (details: Detail[]) => new Set(details.map(detail => detail.key));

// A capitalized name must sit between the number and the street type, so that
// "12 month review in St. John's" is not read as an address.
const STREET = "\\b(\\d{1,6}[A-Za-z]?\\s+(?:(?:\\p{Lu}|\\d)[\\p{L}\\d'\u2019.-]*\\s+){1,4}?)" +
  "(?:Street|St|Avenue|Ave|Road|Rd|Boulevard|Blvd|Drive|Dr|Lane|Ln|Court|Ct|Crescent|Cres|Place|Pl|Terrace|Highway|Hwy|Way|" +
  "Circle|Cir|Square|Sq|Trail|Trl|Parkway|Pkwy)\\b";
const EMAIL = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g;
const PHONE = /(?<!\d)\(?\d{3}\)?[-. ]\d{3}[-. ]\d{4}(?!\d)/g;

function contacts(text: string, flags = "gu"): Detail[] {
  return [
    ...[...text.matchAll(new RegExp(STREET, flags))].map(m => (
      { key: "street " + m[1]!.toLowerCase().replace(/[^\p{L}\d]+/gu, " ").trim(), text: m[0] })),
    ...[...text.matchAll(EMAIL)].map(m => ({ key: m[0].toLowerCase(), text: m[0] })),
    ...[...text.matchAll(PHONE)].map(m => ({ key: "phone " + m[0].replace(/\D/g, ""), text: m[0] })),
  ];
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const DATE = new RegExp("\\b(?:\\d{4}-(\\d{2})-(\\d{2})|(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|" +
  "aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\\.? (\\d{1,2})(?:st|nd|rd|th)?)\\b", "gi");
const SHARES = /\b(\d[\d,]*(?:\.\d+)?) shares?\b/gi;

function figures(text: string): Detail[] {
  return [
    ...[...financialFigures(text)].filter(f => !f.conflict).map(f => ({ key: f.kind + " " + f.value, text: f.figure.trim() })),
    ...[...text.matchAll(SHARES)].map(m => ({ key: "shares " + Number(m[1]!.replaceAll(",", "")), text: m[0] })),
    // The year is often left out when an advisor names a date.
    ...[...text.matchAll(DATE)].map(m => ({ text: m[0],
      key: "date " + Number(m[1] ?? MONTHS.indexOf(m[3]!.slice(0, 3).toLowerCase()) + 1) + "-" + Number(m[2] ?? m[4]) })),
  ];
}
