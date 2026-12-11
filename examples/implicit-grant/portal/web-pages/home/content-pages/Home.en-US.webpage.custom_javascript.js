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
  const action = 'open-guide';
  const stageLabels = Object.freeze({
    waiting: 'Waiting',
    pending: 'In progress',
    passed: 'Completed',
    denied: 'Denied',
    failed: 'Failed',
  });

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
    reference.querySelector('code').textContent = valid ? value : '';
    reference.hidden = !valid;
  }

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
      throw new RequestFailure('configuration-error', 'Configure the portal client ID and an external Function URL.');
    }
    return url;
  }

  function randomChallenge() {
    const bytes = crypto.getRandomValues(new Uint8Array(15));
    return btoa(String.fromCharCode(...bytes))
      .replaceAll('+', '-')
      .replaceAll('/', '_');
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
    const session = response.headers.get('X-Responded-JSON');
    if (
      response.type === 'opaqueredirect' ||
      response.status === 401 ||
      (session && JSON.parse(session)?.status === 401)
    ) {
      throw new RequestFailure('sign-in', 'Your session has ended. Sign in to request access again.');
    }
    if (!response.ok) {
      const error = await response.json().catch(() => null);
      const id = /^PortalSTS\d{4}$/.test(error?.ErrorId) ? ` (${error.ErrorId})` : '';
      throw new RequestFailure('token-error', `Power Pages could not issue the token${id}.`, error?.CorrelationId);
    }
    if (response.headers.get('state') !== state) {
      throw new RequestFailure('token-error', 'Power Pages returned a different request state. Try again.');
    }
    const token = (await response.text()).trim();
    if (!/^[\w-]+\.[\w-]+\.[\w-]+$/.test(token)) {
      throw new RequestFailure('token-error', 'Power Pages returned an unexpected token format. Try again.');
    }
    return token;
  }

  async function contactAction(url, token, nonce) {
    const response = await fetch(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, nonce }),
      credentials: 'omit',
      cache: 'no-store',
      redirect: 'error',
      signal: AbortSignal.timeout(15000),
    });
    const result = await response.json().catch(() => null);
    if (response.status === 401) {
      throw new RequestFailure(
        'invalid-token',
        'The Function rejected the token. Try requesting access again.',
        result?.correlationId,
      );
    }
    if (response.status === 502 || response.status === 503) {
      throw new RequestFailure(
        'service-unavailable',
        'The Function could not complete the access check. Try again shortly.',
        result?.correlationId,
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
    throw new RequestFailure('function-error', 'The Function returned an unexpected reply.', result?.correlationId);
  }

  button.addEventListener('click', async () => {
    button.disabled = true;
    guide.hidden = true;
    showReference(null);
    setStage('token', 'waiting');
    setStage('function', 'waiting');
    setStage('dataverse', 'waiting');
    let currentStage;
    try {
      const url = functionUrl();
      currentStage = 'token';
      setStage('token', 'pending');
      setStatus('checking', 'Requesting a token from Power Pages…');
      const state = randomChallenge();
      const nonce = randomChallenge();
      const token = await portalToken(state, nonce);

      setStage('token', 'passed');
      currentStage = 'function';
      setStage('function', 'pending');
      setStatus('checking', 'Checking your contact’s guide access…');
      const result = await contactAction(url, token, nonce);

      setStage('function', 'passed');
      showReference(result.correlationId);
      if (result.decision === 'denied') {
        setStage('dataverse', 'denied');
        setStatus('denied', 'Your contact does not have permission to open this guide.');
        return;
      }

      setStage('dataverse', 'passed');
      guide.querySelector('h3').textContent = result.guide.title;
      guide.querySelector('p').textContent = result.guide.text;
      guide.hidden = false;
      setStatus('allowed', 'Access granted. The guide is ready.');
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
        setStatus('token-error', 'The Power Pages token request did not complete. Try again.');
      } else {
        setStatus(
          'function-error',
          'The Function is unreachable. Check that it is running and allows this portal origin.',
        );
      }
    } finally {
      button.disabled = false;
    }
  });
})();
