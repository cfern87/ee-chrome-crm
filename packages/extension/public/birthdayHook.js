// Birthdays (BETA): runs in the PAGE's world on facebook.com/events/birthdays
// only (manifest: world MAIN, document_start).
//
// Most months of the Birthdays page never reach the DOM as dates: they arrive
// in Facebook's own GraphQL responses as the page scrolls (measured
// 2026-12-15). The isolated content script can't see those responses, so this
// copies the ones that carry "birthdate" and hands them over with
// window.postMessage. It sends nothing anywhere else and changes no request.
//
// Responses are also kept, so a content script that loads after some of them
// arrived can ask for everything so far ("crm-birthdays-replay").
(function () {
  if (window.__crmBirthdayHook) return;
  window.__crmBirthdayHook = true;
  var SOURCE = 'crm-birthdays';
  var kept = [];
  var MAX_KEPT = 40;
  function forward(text) {
    if (typeof text !== 'string' || text.indexOf('"birthdate"') < 0) return;
    if (kept.length < MAX_KEPT) kept.push(text);
    try { window.postMessage({ source: SOURCE, text: text }, window.location.origin); } catch (e) { /* ignore */ }
  }
  var send = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.send = function () {
    try {
      this.addEventListener('load', function () {
        try {
          if (this.responseType === '' || this.responseType === 'text') forward(this.responseText);
        } catch (e) { /* ignore */ }
      });
    } catch (e) { /* ignore */ }
    return send.apply(this, arguments);
  };
  window.addEventListener('message', function (ev) {
    if (ev.source !== window || !ev.data || ev.data.source !== 'crm-birthdays-replay') return;
    for (var i = 0; i < kept.length; i++) {
      try { window.postMessage({ source: SOURCE, text: kept[i] }, window.location.origin); } catch (e) { /* ignore */ }
    }
  });
})();
