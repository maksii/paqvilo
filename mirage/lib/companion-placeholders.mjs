// The ${name} placeholders of the settings of a companion service: what each setting takes, and what it refuses.
import { nameChoices } from './close-matches.mjs';
import { ESCAPE, IDENTITY, PLACEHOLDER } from './startup-profiles.mjs';

export const SECRETS = new Set(['clientSecret', 'storageConnectionString', 'serviceBusConnectionString']);
// A name in capitals is an environment variable of a shell or program, which Mirage does not replace.
const SHELL_NAME = /^[A-Z_][A-Z\d_]*$/;

// The placeholders nearest to `text` and all that its setting takes.
function choicesOf(text, { urls, secrets }) {
  const identity = Array.from(IDENTITY.keys()).filter((field) => secrets || !SECRETS.has(field));
  const known = ['origin', ...identity, ...Array.from(urls.keys(), (service) => service + '.origin')];
  return nameChoices(text.slice(2, -1), known, 'placeholders');
}

/** The value of the identity placeholder `text`, or the refusal that says what to do about it. */
function identityValue(text, { key, field }, setting, { name, identity, secrets }) {
  const at = `${setting} of companion service ${name}`;
  if (key)
    throw new Error(
      `Unknown placeholder ${text} in ${at}. Write \${${field}}: only origin takes the name of a service.`,
    );
  if (SECRETS.has(field) && !secrets)
    throw new Error(`${text} in ${at} is a secret. Only env and environmentVariables of a service take it.`);
  if (!identity[field]) throw new Error(`Unavailable companion identity ${text} in ${at}. ${IDENTITY.get(field)}`);
  return identity[field];
}

// A ${VARIABLE} stays for the program that expands it. In a command, so does every other text that is no placeholder:
// it can be the code of a shell or of another language.
function keptAsWritten(text, { key, field }, setting, scope) {
  const variable = !key && SHELL_NAME.test(field);
  if (!variable && !scope.keepsUnknown)
    throw new Error(
      `Unknown placeholder ${text} in ${setting} of companion service ${scope.name}. ${choicesOf(text, scope)} ` +
        `Write $${text} for the text ${text} itself.`,
    );
  scope.onKept(text, setting, variable ? null : choicesOf(text, scope));
  return text;
}

// Substitute once: neither a supplied credential nor an interpolated URL is itself a template.
function interpolate(value, setting, scope) {
  return value.replace(PLACEHOLDER, (text, key, field) => {
    if (text.startsWith(ESCAPE)) return text.slice(1);
    const url = field === 'origin' && scope.urls.get(key ?? scope.name);
    if (url) return url.origin;
    if (IDENTITY.has(field)) return identityValue(text, { key, field }, setting, scope);
    return keptAsWritten(text, { key, field }, setting, scope);
  });
}

/**
 * `value` with the placeholders of every text in it replaced. `setting` is its place in the service. `scope` has the
 * `name` of the service, the `urls` of the services by name, the `identity` values, `secrets` where the setting takes
 * those that are secret, `keepsUnknown` where unknown texts stay, and `onKept(text, setting, choices)`, which hears of
 * each text that stays as it is.
 */
export function resolveTemplate(value, setting, scope) {
  if (typeof value === 'string') return interpolate(value, setting, scope);
  if (!value || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((entry, index) => resolveTemplate(entry, `${setting}[${index}]`, scope));
  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [key, resolveTemplate(entry, `${setting}.${key}`, scope)]),
  );
}

/** Whether resolveTemplate puts the value of `field` into this text. */
export const usesPlaceholder = (template, field) => template.replaceAll(ESCAPE, '').includes(`\${${field}}`);
