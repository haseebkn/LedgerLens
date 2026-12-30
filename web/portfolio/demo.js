"use strict";

const $ = selector => document.querySelector(selector);
const data = JSON.parse($("#snapshot").textContent);
const { review, lookup } = data;
const labels = { equity: "Equity", fixed_income: "Fixed income", cash: "Cash" };
const fmt = n => n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const signed = n => (n > 0 ? "+" : "") + fmt(n);
const total = (rows, key) => rows.reduce((n, row) => n + Math.round(row[key] * 100), 0) / 100;
const escapeText = text => String(text).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
const date = new Date(data.asOf + "T00:00:00Z").toLocaleDateString("en-US", {
  timeZone: "UTC", month: "short", day: "numeric", year: "numeric",
});
$("#date").textContent = "As of " + date;

const questions = document.querySelectorAll("[data-view]");
const search = $("#search");
const dialog = $("dialog");
let current, sortBy, descending;

function summaryCard(label, amount, caption, breakdown) {
  return `<section class="balance">
    <h2>${label}</h2><strong>${amount}</strong><p>${caption}</p>
    <div class="breakdown">${breakdown}</div></section>`;
}

function reviewSummary() {
  const accounts = review.accounts.map(a => `<div><span>${escapeText(a.type)}</span>${fmt(a.value)}</div>`).join("");
  const custodianCount = new Set(review.accounts.map(a => a.custodian)).size;
  let offset = 0;
  const slices = review.allocation.map(a => {
    const part = `<circle class="${a.group}" cx="60" cy="60" r="49" fill="none" pathLength="100"
      stroke-width="16" stroke-dasharray="${Math.max(0, a.actual - 0.8)} 100" stroke-dashoffset="${-offset}"/>`;
    offset += a.actual;
    return part;
  }).join("");
  const rows = review.allocation.map(a => `<tr>
    <th scope="row"><i class="dot ${a.group}"></i>${labels[a.group]}</th>
    <td>${fmt(a.actual)}%</td><td>${a.target}%</td>
    <td>${signed(a.drift)} pp</td></tr>`).join("");
  return summaryCard("Total assets", fmt(review.assets), `${review.accounts.length} accounts · ${custodianCount} custodians`, accounts) +
    `<section class="card allocation"><h2>Asset allocation</h2>
      <div class="visual">
        <svg viewBox="0 0 120 120" aria-hidden="true">${slices}</svg>
        <table aria-label="Allocation compared with targets">
          <thead><tr><th>Asset class</th><th>Actual</th><th>Target</th><th>Drift</th></tr></thead>
          <tbody>${rows}</tbody>
        </table>
      </div>
      <p>Drift is the difference from target in percentage points.</p>
    </section>`;
}

function lookupSummary() {
  const holders = lookup.rows;
  const ranked = [...holders].sort((a, b) => b.value - a.value);
  const leaders = ranked.slice(0, 3).map(r => `<div class="leader">
    <span>${escapeText(r.name)}</span><div class="track"><i style="width:${100 * r.value / ranked[0].value}%"></i></div>
    <strong>${fmt(r.value)}</strong></div>`).join("");
  return summaryCard("Households holding MSFT", holders.length, "Across this advisor’s active accounts",
    `<div><span>Shares</span>${total(holders, "shares").toLocaleString("en-US")}</div>
     <div><span>Market value</span>${fmt(total(holders, "value"))}</div>`) +
    `<section class="card leaders"><h2>Largest MSFT positions</h2>${leaders}
      <p>Market value by household, combined across custodians.</p></section>`;
}

const columns = {
  review: [["symbol", "Symbol"], ["group", "Asset class"], ["shares", "Shares"], ["value", "Market value"],
    ["weight", "Weight"], ["gain", "Unrealized gain"]],
  lookup: [["name", "Household"], ["shares", "Shares"], ["value", "MSFT value"], ["assets", "Total assets"]],
};

function cell(row, key) {
  const value = row[key];
  switch (key) {
    case "group": return `<i class="dot ${value}"></i>${labels[value]}`;
    case "name": return value === review.name ? `<button class="quiet" id="priya">${escapeText(value)} ↗</button>` : escapeText(value);
    case "symbol": return `<b>${escapeText(value)}</b>`;
    case "weight": return `<span class="track"><i style="width:${value}%"></i></span>${fmt(value)}%`;
    case "shares": return value.toLocaleString("en-US", { maximumFractionDigits: 4 });
    case "gain": return `<span class="${value >= 0 ? "positive" : "negative"}">${signed(value)}</span>`;
    default: return fmt(value);
  }
}

function renderTable() {
  const query = search.value.trim().toLowerCase();
  const all = data[current].rows;
  const rows = all.filter(r => (r.name || r.symbol).toLowerCase().includes(query));
  const compare = (a, b) => typeof a === "number" ? a - b : a.localeCompare(b, "en");
  rows.sort((a, b) => (descending ? -1 : 1) * compare(a[sortBy], b[sortBy]));
  const fields = columns[current];
  const headers = fields.map(([key, label]) => {
    const active = key === sortBy;
    const direction = descending ? "descending" : "ascending";
    return `<th scope="col" aria-sort="${active ? direction : "none"}"><button data-sort="${key}">${label}
      <span aria-hidden="true">${active ? (descending ? "↓" : "↑") : "↕"}</span></button></th>`;
  }).join("");
  const body = rows.map(r => "<tr>" + fields.map(([key, label]) =>
    `<td data-label="${label}">${cell(r, key)}</td>`).join("") + "</tr>").join("");
  $("#count").textContent = query ? rows.length + " of " + all.length : all.length;
  $("#grid").innerHTML = `<table aria-labelledby="tableTitle"><thead><tr>${headers}</tr></thead>
    <tbody>${body}</tbody></table>` + (rows.length ? "" : '<p class="empty">No matches. Try a different search.</p>');
}

function selectView(view) {
  current = view;
  const isReview = view === "review";
  questions.forEach(b => b.setAttribute("aria-pressed", String(b.dataset.view === view)));
  $("#heading").textContent = isReview ? review.name + " · Portfolio review" : "MSFT · Client holdings";
  $("#cite").textContent = isReview ? "[1]  View source" : "[2]  View source";
  $("#summary").innerHTML = isReview ? reviewSummary() : lookupSummary();
  $("#tableTitle").textContent = isReview ? "Security holdings" : "Matching households";
  search.value = "";
  search.placeholder = isReview ? "Search symbols" : "Search households";
  search.setAttribute("aria-label", search.placeholder);
  sortBy = "value";
  descending = true;
  renderTable();
  $("#grid").scrollLeft = 0;
}

function openDialog(title, html) {
  $("#dialogTitle").textContent = title;
  $("#evidence").innerHTML = html;
  dialog.showModal();
  dialog.scrollTop = 0;
}

function evidenceTable(title, fields, rows) {
  return `<h3>${title}</h3><div class="scroll" tabindex="0"><table aria-label="${title}">
    <thead><tr>${fields.map(f => "<th>" + f + "</th>").join("")}</tr></thead>
    <tbody>${rows.map(r => "<tr>" + r.map(v => "<td>" + escapeText(v) + "</td>").join("") + "</tr>").join("")}</tbody>
  </table></div>`;
}

$("#cite").onclick = () => {
  const { id, question } = data[current];
  const intro = `<p>${escapeText(question)}</p><code>${escapeText(id)}</code>`;
  const units = `<p>Valuation date · ${date}. Amounts use the source units. The synthetic records omit the currency code.</p>`;
  if (current === "lookup") {
    openDialog("[2] Client lookup", intro +
      "<p>The find_clients query sums MSFT shares and market value by household across active accounts visible to this advisor.</p>" +
      evidenceTable("Matching rows", ["Household", "Shares", "MSFT value", "Total assets"],
        lookup.rows.map(r => [r.name, r.shares, fmt(r.value), fmt(r.assets)])) + units);
    return;
  }
  openDialog("[1] Portfolio review", intro +
    "<p>The prepare_portfolio_review query combines active accounts across custodians. Each security’s weight uses total assets, including account cash.</p>" +
    evidenceTable("Active accounts", ["Custodian", "Type", "Cash", "Assets"],
      review.accounts.map(r => [r.custodian, r.type, fmt(r.cash), fmt(r.value)])) +
    `<p>${fmt(total(review.rows, "value"))} in securities + ${fmt(total(review.accounts, "cash"))} in account cash = <b>${fmt(review.assets)}</b> in total assets. Cash allocation includes cash-class securities.</p>` +
    evidenceTable("Allocation inputs", ["Asset class", "Value", "Target"], review.allocation.map(a =>
      [labels[a.group], fmt(a.value), a.target + "%"])) +
    evidenceTable("Security totals", ["Symbol", "Shares", "Cost basis", "Market value"], review.rows.map(r =>
      [r.symbol, r.shares, fmt(r.basis), fmt(r.value)])) + units);
};
$("#about").onclick = () => openDialog("How it works", `<p>Choose either question to explore a fictional advisor’s book as of ${date}. Search and sort the results, then open the source to check the numbers.</p>
  <h3>Where the answers come from</h3>
  <p>LedgerLens ran both guided questions against a seeded PostgreSQL database with advisor-level row security. Each source includes the ID of the computed result and the figures behind it.</p>
  <h3>What runs here</h3>
  <p>This page reads a saved snapshot. It works offline, makes no AI calls and sends no information to a server. There is no live account access or trading.</p>`);
$("#close").onclick = () => dialog.close();
search.oninput = renderTable;
$("#grid").onclick = event => {
  if (event.target.closest("#priya")) {
    selectView("review");
    questions[0].focus();
    return;
  }
  const key = event.target.closest("button")?.dataset.sort;
  if (!key) return;
  descending = key === sortBy ? !descending : typeof data[current].rows[0][key] === "number";
  sortBy = key;
  renderTable();
  $(`[data-sort="${key}"]`).focus({ preventScroll: true });
};
questions.forEach(button => {
  button.querySelector("span").textContent = data[button.dataset.view].question;
  button.onclick = () => selectView(button.dataset.view);
});
selectView("review");
