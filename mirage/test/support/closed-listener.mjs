import assert from 'node:assert/strict';

/*
 * A listener that has closed gives its ephemeral port back to the machine, and any other listener can be given that
 * port at once (Windows reuses a freed port immediately; other processes of a test run listen on ephemeral ports all
 * the time). "The connection is refused" therefore does not prove a close. A test proves it by identity instead: it
 * checks while the listener runs that `ours()` recognises its answer, and after the close that nothing at the origin
 * answers that way any more (no answer at all, or another service's).
 */

/** Asserts that nothing at `origin` answers as the closed listener; `ours()` resolves true for that listener's answer. */
export async function assertListenerClosed(origin, ours, message = `${origin} still answers as the closed listener`) {
  assert.equal(await ours(), false, message);
}

/** The instance id a Mirage listener at `origin` names in its identity document, or null when nothing answers so. */
export async function mirageInstance(origin) {
  try {
    const response = await fetch(new URL('/.well-known/paqvilo', origin));
    if (response.status !== 200) return null;
    return (await response.json())?.instance?.id ?? null;
  } catch {
    return null;
  }
}

/** Asserts that the Mirage listener at `origin`, whose identity document named `instance` while it ran, no longer answers. */
export async function assertRuntimeClosed(origin, instance, message) {
  assert.ok(instance, `${origin} named its instance while it ran`);
  await assertListenerClosed(origin, async () => (await mirageInstance(origin)) === instance, message);
}

/**
 * The key id of the local identity provider at `origin`: its first provider's signing key, created for that provider
 * instance. Null when nothing answers as an identity provider.
 */
export async function identityProviderKey(origin) {
  try {
    const page = await (await fetch(`${origin}/`)).text();
    const authority = /<code>(https?:\/\/[^<]+\/)<\/code>/.exec(page)?.[1];
    if (!authority || new URL(authority).origin !== origin) return null;
    const keys = await (await fetch(`${authority}discovery/keys`)).json();
    return keys?.keys?.[0]?.kid ?? null;
  } catch {
    return null;
  }
}
