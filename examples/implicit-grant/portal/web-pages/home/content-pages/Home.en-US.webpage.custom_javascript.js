(() => {
  'use strict';

  const panel = document.querySelector('[data-contact-demo]');
  if (!panel) return;

  const button = panel.querySelector('[data-testid="contact-action"]');
  if (!button) return;
  const status = panel.querySelector('[data-testid="action-status"]');
  const signIn = panel.querySelector('[data-contact-sign-in]');
  const guide = panel.querySelector('[data-testid="contact-guide"]');
  const reference = panel.querySelector('[data-testid="action-reference"]');
  const referenceValue = reference.querySelector('code');
  const copyStatus = reference.querySelector('.contact-demo__copy-status');
  const action = 'open-guide';
  const german = panel.lang === 'de-DE';
  const stageLabels = german
    ? {
        waiting: 'Ausstehend',
        pending: 'Wird geprüft',
        passed: 'Abgeschlossen',
        denied: 'Verweigert',
        failed: 'Fehlgeschlagen',
      }
    : { waiting: 'Waiting', pending: 'In progress', passed: 'Completed', denied: 'Denied', failed: 'Failed' };
  const copy = german
    ? {
        configuration: 'Richten Sie die Portal-Client-ID und eine externe Funktions-URL ein.',
        signedOut: 'Ihre Sitzung ist abgelaufen. Melden Sie sich erneut an, um Zugriff anzufragen.',
        tokenRefused: 'Power Pages konnte das Token nicht ausstellen.',
        stateMismatch: 'Power Pages hat einen anderen Anfragestatus zurückgegeben. Versuchen Sie es erneut.',
        tokenFormat: 'Power Pages hat ein unerwartetes Tokenformat zurückgegeben. Versuchen Sie es erneut.',
        tokenUnreachable: 'Die Tokenanfrage an Power Pages wurde nicht abgeschlossen. Versuchen Sie es erneut.',
        tokenRejected: 'Die Funktion hat das Token abgelehnt. Fragen Sie den Zugriff erneut an.',
        serviceUnavailable: 'Die Funktion konnte den Zugriff nicht prüfen. Versuchen Sie es in Kürze erneut.',
        throttled: (seconds) => `Die Zugriffsprüfung ist ausgelastet. Versuchen Sie es in ${seconds} Sekunden erneut.`,
        unexpectedReply: 'Die Funktion hat unerwartet geantwortet. Versuchen Sie es erneut.',
        functionUnreachable: 'Die Funktion ist nicht erreichbar. Versuchen Sie es erneut.',
        requestingToken: 'Identitätstoken bei Power Pages anfordern…',
        checkingAccess: 'Zugriff auf den Leitfaden prüfen…',
        denied: 'Ihr Kontakt ist nicht berechtigt, diesen Leitfaden zu öffnen.',
        allowed: 'Zugriff gewährt. Der Leitfaden ist verfügbar.',
        copied: 'Anfragereferenz kopiert.',
        copyManually: 'Automatisches Kopieren ist nicht verfügbar. Markieren und kopieren Sie die Referenz.',
      }
    : {
        configuration: 'Configure the portal client ID and an external Function URL.',
        signedOut: 'Your session has ended. Sign in again to request access.',
        tokenRefused: 'Power Pages could not issue the token.',
        stateMismatch: 'Power Pages returned a different request state. Try again.',
        tokenFormat: 'Power Pages returned an unexpected token format. Try again.',
        tokenUnreachable: 'The Power Pages token request did not complete. Try again.',
        tokenRejected: 'The Function rejected the token. Request access again.',
        serviceUnavailable: 'The Function could not complete the access check. Try again shortly.',
        throttled: (seconds) => `The access check is busy. Try again in ${seconds} seconds.`,
        unexpectedReply: 'The Function returned an unexpected reply. Try again.',
        functionUnreachable: 'The Function is unreachable. Try again.',
        requestingToken: 'Requesting an identity token from Power Pages…',
        checkingAccess: 'Checking access to the guide…',
        denied: 'Your contact does not have permission to open this guide.',
        allowed: 'Access granted. The guide is ready.',
        copied: 'Request reference copied.',
        copyManually: 'Automatic copying is unavailable. Select the reference and copy it manually.',
      };

  function setStage(name, state) {
    const stage = panel.querySelector(`[data-contact-stage="${name}"]`);
    stage.dataset.state = state;
    stage.querySelector('[data-stage-status]').textContent = stageLabels[state];
  }

  function setStatus(state, message) {
    status.dataset.state = state;
    status.textContent = message;
  }

  function showReference(value) {
    const valid = typeof value === 'string' && /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(value);
    referenceValue.textContent = valid ? value : '';
    copyStatus.textContent = '';
    reference.hidden = !valid;
  }

  reference.querySelector('[data-copy-reference]').addEventListener('click', async () => {
    const value = referenceValue.textContent;
    if (!value) return;
    let message = copy.copied;
    try {
      await navigator.clipboard.writeText(value);
    } catch {
      message = copy.copyManually;
    }
    if (referenceValue.textContent === value) copyStatus.textContent = message;
  });

  class RequestFailure extends Error {
    constructor(state, message, correlationId) {
      super(message);
      this.state = state;
      this.correlationId = correlationId;
    }
  }

  function functionUrl() {
    const url = URL.canParse(panel.dataset.functionUrl) ? new URL(panel.dataset.functionUrl) : null;
    const isLoopback = (hostname) => ['localhost', '127.0.0.1', '[::1]'].includes(hostname);
    const localHttp = url?.protocol === 'http:' && isLoopback(url.hostname) && isLoopback(location.hostname);
    if (
      !url ||
      (!localHttp && url.protocol !== 'https:') ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      url.origin === location.origin ||
      !/^[A-Za-z0-9-]{1,36}$/.test(panel.dataset.clientId)
    ) {
      throw new RequestFailure('configuration-error', copy.configuration);
    }
    return url;
  }

  function randomChallenge() {
    const bytes = crypto.getRandomValues(new Uint8Array(15));
    return btoa(String.fromCodePoint(...bytes))
      .replaceAll('+', '-')
      .replaceAll('/', '_');
  }

  function sessionExpired(response) {
    if (response.type === 'opaqueredirect' || response.status === 401) return true;
    try {
      return JSON.parse(response.headers.get('X-Responded-JSON'))?.status === 401;
    } catch {
      return false;
    }
  }

  async function portalToken(state, nonce) {
    const query = new URLSearchParams({ client_id: panel.dataset.clientId, state, nonce, response_type: 'token' });
    const response = await fetch('/_services/auth/token?' + query, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'X-Requested-With': 'XMLHttpRequest' },
      cache: 'no-store',
      redirect: 'manual',
      signal: AbortSignal.timeout(10000),
    });
    if (sessionExpired(response)) throw new RequestFailure('sign-in', copy.signedOut);
    if (!response.ok) {
      const error = await response.json().catch(() => null);
      const id = /^PortalSTS\d{4}$/.test(error?.ErrorId) ? ` (${error.ErrorId})` : '';
      throw new RequestFailure('token-error', copy.tokenRefused + id, error?.CorrelationId);
    }
    if (response.headers.get('state') !== state) {
      throw new RequestFailure('token-error', copy.stateMismatch);
    }
    const token = (await response.text()).trim();
    if (token.length >= 16 * 1024 || !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(token)) {
      throw new RequestFailure('token-error', copy.tokenFormat);
    }
    return token;
  }

  async function contactAction(url, token, nonce) {
    const response = await fetch(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, nonce, ...(german ? { locale: 'de-DE' } : {}) }),
      credentials: 'omit',
      cache: 'no-store',
      redirect: 'error',
      signal: AbortSignal.timeout(15000),
    });
    const result = await response.json().catch(() => null);
    const requestReference = result?.correlationId ?? response.headers.get('X-Correlation-Id');
    if (response.status === 401) {
      throw new RequestFailure('invalid-token', copy.tokenRejected, requestReference);
    }
    if (response.status === 429 || response.status === 502 || response.status === 503) {
      const wait = Number(response.headers.get('Retry-After'));
      throw new RequestFailure(
        'service-unavailable',
        Number.isInteger(wait) && wait > 0 && wait <= 600 ? copy.throttled(wait) : copy.serviceUnavailable,
        requestReference,
      );
    }
    if (response.status === 403 && result?.action === action && result.decision === 'denied') return result;
    if (
      response.ok &&
      result?.action === action &&
      result.decision === 'allowed' &&
      typeof result.guide?.title === 'string' &&
      typeof result.guide?.text === 'string'
    )
      return result;
    throw new RequestFailure('function-error', copy.unexpectedReply, requestReference);
  }

  button.addEventListener('click', async () => {
    if (button.getAttribute('aria-disabled') === 'true') return;
    button.setAttribute('aria-disabled', 'true');
    guide.hidden = true;
    guide.removeAttribute('aria-labelledby');
    guide.replaceChildren();
    showReference(null);
    setStage('token', 'waiting');
    setStage('function', 'waiting');
    setStage('dataverse', 'waiting');
    let currentStage;
    try {
      const url = functionUrl();
      currentStage = 'token';
      setStage('token', 'pending');
      setStatus('checking', copy.requestingToken);
      const state = randomChallenge();
      const nonce = randomChallenge();
      const token = await portalToken(state, nonce);

      setStage('token', 'passed');
      currentStage = 'function';
      setStage('function', 'pending');
      setStatus('checking', copy.checkingAccess);
      const result = await contactAction(url, token, nonce);

      setStage('function', 'passed');
      showReference(result.correlationId);
      if (result.decision === 'denied') {
        setStage('dataverse', 'denied');
        setStatus('denied', copy.denied);
        return;
      }

      setStage('dataverse', 'passed');
      const title = document.createElement('h3');
      title.id = 'contact-guide-title';
      title.textContent = result.guide.title;
      const content = document.createElement('p');
      content.textContent = result.guide.text;
      guide.append(title, content);
      guide.setAttribute('aria-labelledby', title.id);
      guide.hidden = false;
      setStatus('allowed', copy.allowed);
    } catch (error) {
      if (currentStage) setStage(currentStage, 'failed');
      if (error instanceof RequestFailure) {
        setStatus(error.state, error.message);
        showReference(error.correlationId);
        if (error.state === 'sign-in') {
          signIn.hidden = false;
          button.hidden = true;
          signIn.focus();
        }
      } else if (currentStage === 'token') {
        setStatus('token-error', copy.tokenUnreachable);
      } else {
        setStatus('function-error', copy.functionUnreachable);
      }
    } finally {
      button.removeAttribute('aria-disabled');
    }
  });
})();
