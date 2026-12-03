import {customFilename, defaultNaming, identify, isSupplement, lookup, lookupPmid, namingSettings, normalizeDoi, normalizePmid, paperFilename, parseUrl, urlKey} from "./papers.js";

const sitePermission = {origins: ["https://*/*"]};
const script = {
  id: "article-metadata",
  matches: sitePermission.origins,
  js: ["article-page.js"],
  runAt: "document_idle",
};
const recordLifetime = 2 * 60 * 60 * 1000;
let registration = Promise.resolve();
let pendingWrite = Promise.resolve();

function syncSiteAccess() {
  registration = registration.catch(() => {}).then(async () => {
    const granted = await chrome.permissions.contains(sitePermission);
    const registered = (await chrome.scripting.getRegisteredContentScripts({ids: [script.id]})).length > 0;
    if (granted && !registered) await chrome.scripting.registerContentScripts([script]);
    if (!granted) {
      if (registered) await chrome.scripting.unregisterContentScripts({ids: [script.id]});
      await pendingWrite;
      await chrome.storage.session.remove("articles");
    }
  });
  return registration;
}

chrome.permissions.onAdded.addListener(() => { syncSiteAccess().catch(console.error); });
chrome.permissions.onRemoved.addListener(() => { syncSiteAccess().catch(console.error); });
chrome.runtime.onStartup.addListener(() => { syncSiteAccess().catch(console.error); });
chrome.runtime.onInstalled.addListener(() => { syncSiteAccess().catch(console.error); });

chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (message?.kind === "setup" && sender.url === chrome.runtime.getURL("setup.html")) {
    syncSiteAccess().then(() => reply(true), () => reply(false));
    return true;
  }
  const page = urlKey(sender.url);
  const pdfUrl = urlKey(message?.pdfUrl);
  if (message?.kind !== "article" || sender.frameId !== 0 || !page || !pdfUrl || page === pdfUrl || isSupplement(pdfUrl)) return;
  const {title, year, family} = message;
  if (typeof title !== "string" || title.length > 4096 || pdfUrl.length > 8192 ||
      !/^[12]\d{3}$/.test(year) || (family != null && (typeof family !== "string" || family.length > 256))) return;
  const doi = normalizeDoi(message.doi);
  const pmid = normalizePmid(typeof message.pmid === "string" && message.pmid.length <= 32 ? message.pmid : null);
  const journal = typeof message.journal === "string" && message.journal.length <= 4096 ? message.journal : null;
  pendingWrite = pendingWrite.catch(() => {}).then(async () => {
    if (!await chrome.permissions.contains(sitePermission)) return;
    const {articles = []} = await chrome.storage.session.get("articles");
    const now = Date.now();
    const retained = articles.filter(article => now - article.time < recordLifetime
      && !(article.page === page && article.pdfUrl === pdfUrl));
    await chrome.storage.session.set({
      articles: [...retained.slice(-255), {page, pdfUrl, title, year, family, doi, journal, pmid, time: now}],
    });
  });
  pendingWrite.then(() => reply(true), () => reply(false));
  return true;
});

function tokenlessPdfKey(value) {
  const key = urlKey(value);
  if (!key) return null;
  const url = new URL(key);
  if (!/\.pdf$/i.test(url.pathname) || url.searchParams.getAll("token").length !== 1
      || !url.searchParams.get("token")) return null;
  url.searchParams.delete("token");
  return url.href;
}

function scienceDirectPagePii(value) {
  const url = parseUrl(value);
  if (url?.host !== "www.sciencedirect.com") return null;
  return /^\/science\/article\/pii\/(S\d{16})\/?$/.exec(url.pathname)?.[1] ?? null;
}

function scienceDirectPdfPii(value) {
  const url = parseUrl(value);
  if (url?.host !== "pdf.sciencedirectassets.com") return null;
  const pii = /^\/\d+\/1-s2\.0-S[\dX]{16}\/1-s2\.0-(S\d{16})\/main\.pdf$/.exec(url.pathname)?.[1];
  const queryIds = url.searchParams.getAll("pii");
  return pii && (!queryIds.length || (queryIds.length === 1 && queryIds[0] === pii)) ? pii : null;
}

async function determine(item, signal) {
  const urls = [item.url, item.finalUrl];
  const keys = new Set(urls.map(urlKey).filter(Boolean));
  const ids = urls.map(identify).filter(Boolean);
  const {articles = []} = await chrome.storage.session.get("articles");
  const active = articles.filter(record => Date.now() - record.time < recordLifetime);
  const referrer = urlKey(item.referrer);
  const pagePii = scienceDirectPagePii(referrer);
  const pdfPii = scienceDirectPdfPii(item.finalUrl || item.url);
  const exact = active.filter(record => keys.has(record.pdfUrl));
  const signedKeys = new Set(urls.map(tokenlessPdfKey).filter(Boolean));
  const records = exact.length ? exact : active.filter(record =>
    (record.page === referrer && signedKeys.has(tokenlessPdfKey(record.pdfUrl)))
    || (pdfPii && pdfPii === pagePii && scienceDirectPagePii(record.page) === pdfPii));
  const dois = new Set([...ids.filter(id => id.type === "doi").map(id => id.id), ...records.map(record => record.doi)].filter(Boolean));
  const pmcids = new Set(ids.filter(id => id.type === "pmcid").map(id => id.id));
  const bioinformatics = ids.filter(id => id.type === "bioinformatics");
  const [location] = bioinformatics;
  if (dois.size > 1 || pmcids.size > 1 || bioinformatics.some(id =>
    id.volume !== location.volume || id.issue !== location.issue || id.page !== location.page)) return null;
  const names = new Set(records.map(paperFilename).filter(Boolean));
  if (names.size > 1) return null;

  const [doi] = dois;
  const [pmcid] = pmcids;
  if (pmcid) {
    const record = await lookup({type: "pmcid", id: pmcid}, signal);
    if (!record || (doi && record.doi && doi !== record.doi)) return null;
    const name = paperFilename(record);
    return name && (!names.size || names.has(name)) ? record : null;
  }
  const identifier = doi && (ids.length || !names.size) ? {type: "doi", id: doi} : location;
  if (identifier) {
    const record = await lookup(identifier, signal);
    const name = paperFilename(record);
    if (!name) return null;
    const matchingYears = record.publicationYears ?? [record.year];
    return !names.size || matchingYears.some(year => names.has(paperFilename({...record, year}))) ? record : null;
  }
  return records.filter(record => paperFilename(record)).at(-1);
}

chrome.downloads.onDeterminingFilename.addListener((item, suggest) => {
  const mime = item.mime?.split(";")[0].trim().toLowerCase();
  const pdf = mime === "application/pdf"
    || ((!mime || mime === "application/octet-stream") && /\.pdf$/i.test(item.filename));
  if (!pdf || ![item.url, item.finalUrl].some(urlKey)
      || [item.url, item.finalUrl, item.filename?.split(/[\\/]/).at(-1)].some(isSupplement)) {
    suggest();
    return;
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 3000);
  let fallback = null;
  const deadline = new Promise(resolve => controller.signal.addEventListener("abort", () => resolve(fallback), {once: true}));
  const filenameForDownload = async () => {
    const [record, stored] = await Promise.all([
      determine(item, controller.signal),
      chrome.storage.local.get("naming").catch(() => ({})),
    ]);
    if (!record) return null;
    fallback = paperFilename(record);
    const naming = namingSettings(stored.naming?.template, stored.naming?.space) ?? defaultNaming;
    const doi = normalizeDoi(record.doi);
    if (naming.template.includes("{pmid}") && !record.pmid && doi) {
      const pmid = await lookupPmid(doi, controller.signal).catch(() => null);
      return customFilename({...record, pmid}, naming) ?? fallback;
    }
    return customFilename(record, naming) ?? fallback;
  };
  Promise.race([filenameForDownload(), deadline]).catch(() => fallback).then(filename => {
    clearTimeout(timeout);
    if (filename) suggest({filename, conflictAction: "uniquify"});
    else suggest();
  });
  return true;
});
