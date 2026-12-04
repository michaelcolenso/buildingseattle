// Entity watchlist sign-up forms (contractor, neighborhood, address).
// Served as a static asset so CSP forbids inline scripts and on* handlers.
(function () {
  document.querySelectorAll('form[data-watchlist-form]').forEach(function (form) {
    var button = form.querySelector('button[type="submit"]');
    var emailInput = form.querySelector('input[name="email"]');
    var errorEl = form.querySelector('[data-watchlist-error]');
    var statusEl = form.parentElement ? form.parentElement.querySelector('[data-watchlist-status]') : null;
    if (!button || !emailInput) return;
    var defaultLabel = button.textContent;

    form.addEventListener('submit', async function (event) {
      event.preventDefault();
      if (errorEl) {
        errorEl.textContent = '';
        errorEl.hidden = true;
      }
      emailInput.removeAttribute('aria-invalid');
      button.disabled = true;
      button.textContent = 'Saving...';

      var payload = {
        email: emailInput.value,
        entity_type: form.getAttribute('data-entity-type') || '',
        entity_value: form.getAttribute('data-entity-value') || '',
      };
      var turnstile = form.querySelector('[name="cf-turnstile-response"]');
      if (turnstile && turnstile.value) payload.turnstile_token = turnstile.value;

      try {
        var response = await fetch('/watchlists/subscribe', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        var result = await response.json().catch(function () { return {}; });
        if (!response.ok) {
          var err = new Error(result.error || 'Subscription failed');
          err.serverMessage = result.error;
          throw err;
        }
        form.hidden = true;
        if (statusEl) {
          var label = form.getAttribute('data-entity-label') || 'this page';
          statusEl.textContent = 'Check your inbox to confirm your watchlist for ' + label + '.';
          statusEl.hidden = false;
          statusEl.focus();
        }
      } catch (err) {
        if (errorEl) {
          errorEl.textContent = (err && err.serverMessage) || "We couldn't save your watchlist. Check your connection and try again.";
          errorEl.hidden = false;
        }
        emailInput.setAttribute('aria-invalid', 'true');
        emailInput.focus();
        button.disabled = false;
        button.textContent = defaultLabel;
        if (window.turnstile && typeof window.turnstile.reset === 'function') window.turnstile.reset();
      }
    });
  });
})();
