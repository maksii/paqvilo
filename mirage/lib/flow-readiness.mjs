// Whether each cloud flow of the export could run as exported, and what is missing when it could not
// (`paqvilo mirage inspect`, `flowReadiness` and `draftFlowReadiness`). The flow runtime's own load checks decide: this module asks them once with a
// connector runtime that stands in for each connection still to be configured, and notes what it had to stand in for.
import { rewrite } from './custom-connector.mjs';
import { DATAVERSE_CONNECTOR, referenceOf } from './connector-runtime.mjs';
import { missingExecutePrivilege, unhandledMessage } from './dataverse-customapi.mjs';
import { CONDITIONS, flowGrants, flowStepGrants, liveActions, mergeGrants, queryRefusals } from './flow-grants.mjs';
import { endStatuses, fixedConditionFailure, hasOpenCondition, judgeFixedActions } from './flow-fixed-failures.mjs';
import { fixedBranches, isExpression } from './flow-fixed-values.mjs';
import { judgedAction, unjudged } from './flow-judging.mjs';
import {
  actionsBefore,
  actionsUntilAnswer,
  endsByTerminate,
  endsWithoutAnswer,
  happyPathActions,
  runnableActions,
} from './flow-reachability.mjs';
import {
  answersWithResponse,
  actionFunctionFaults,
  childFlowRefusal,
  inspectFlowDefinition,
  inspectFlowTrigger,
  readsParameter,
  triggerConditionFault,
  triggerPrincipal,
  withDeclaredRunAfter,
} from './flow-runtime.mjs';
import { childFlowOf } from './operation-catalogue.mjs';
import { hasTriggerHost, hostEnabled, rowTriggerFaults } from './flow-triggers.mjs';
import { grantReach, holdsGrant, holdsMessageGrant } from './local-organization-service.mjs';
import { isLoopbackUrl } from './loopback-url.mjs';
import { effectiveEnvironmentVariables } from './secret-resolver.mjs';

const canonical = (value) =>
  String(value ?? '')
    .replace(/[{}]/g, '')
    .toLowerCase();

const definitionOf = (workflow) => workflow.definition?.properties?.definition ?? workflow.definition?.definition;

/** The connector runtime with every missing connection stood in for. `needs` receives them by reference. */
function standInConnectors(connectors, needs) {
  const standIn = (call) => {
    const { connectorId, operationId, connectionName, connectionReferences } = call;
    const reference = referenceOf(connectionReferences, connectionName);
    const bound = { connectorId, referenceLogicalName: reference, connectionId: null, provider: null, bound: true };
    if (connectorId === DATAVERSE_CONNECTOR) {
      needs.set(`identity|${reference}`, { kind: 'identity', reference });
      return { ...bound, provider: 'dataverse' };
    }
    if (connectors.supports(connectorId, operationId))
      needs.set(`connection|${connectorId}|${reference}`, { kind: 'connection', reference, connector: connectorId });
    // Without a provider the runtime reports the action as unsupported.
    return bound;
  };
  return Object.create(connectors, {
    resolve: {
      value: (call) => {
        try {
          const found = connectors.resolve(call);
          if (found.bound) return found;
        } catch (error_) {
          if (!error_.code) throw error_;
        }
        return standIn(call);
      },
    },
    unsupportedReason: {
      value: (connectorId, operationId) => {
        const reason = connectors.unsupportedReason(connectorId, operationId);
        if (reason || connectors.supports(connectorId, operationId)) return reason;
        return `no local provider serves ${connectorId}${operationId ? '/' + operationId : ''}`;
      },
    },
  });
}

/** The needs of the connections that a step uses. A mocked or disabled action calls nothing, and neither does one inside it. */
function usedNeeds(needs, { connections }, steps, definition) {
  const active = new Set([...liveActions(definition?.actions, steps)].map(([key]) => key));
  const used = connections.filter(({ usedBy }) => usedBy.some((key) => key.startsWith('trigger:') || active.has(key)));
  return new Map(
    [...needs].filter(([, { reference, connector = DATAVERSE_CONNECTOR }]) =>
      used.some((entry) => entry.connectorId === connector && entry.referenceLogicalName === reference),
    ),
  );
}

const identityMessage = (reference) =>
  reference
    ? `Give connection reference ${reference} a Dataverse identity: a user in dataverse.users, and connections.${reference} with provider dataverse and principal.objectId of that user (or the entry of the ConnectionId that a deployment profile binds).`
    : 'Give the flow a Dataverse identity: a user in dataverse.users that flowIdentities of a data pack names for this flow. Its export declares no connection reference for the action.';

function connectionMessage({ connector, reference }) {
  const named = reference ? ` (connection reference ${reference})` : '';
  return `Add a local connection for ${connector}${named} under connections.`;
}

function grantText({ entity, message, operations, privilege }) {
  if (!message) return `${operations.join(', ')} on ${entity}`;
  return privilege ? `run ${message} (${privilege})` : `run ${message}`;
}

// Every binding of a local user is a profile object of its own; the user is one identity. A pack profile is its own.
const identityOf = (profile) => profile.dataverseSecurity?.systemuserid ?? profile;

/** The steps of a flow by the identity that runs them, as the run binds it. A step without one has a need of its own. */
function stepsByIdentity(stepGrants, profileOf) {
  const identities = new Map();
  for (const step of stepGrants) {
    const { profile, reference } = profileOf(step);
    if (!profile) continue;
    const key = identityOf(profile);
    if (!identities.has(key)) identities.set(key, { profile, references: new Set(), steps: [] });
    const identity = identities.get(key);
    if (reference) identity.references.add(reference);
    identity.steps.push(step);
  }
  return [...identities.values()];
}

// What the steps ask of tables, by table. The roles of a Dataverse user are asked for links and owners too.
const askedGrants = (profile, steps) =>
  mergeGrants(
    steps.flatMap(({ grants, links }) => [
      ...grants.filter(({ message }) => !message),
      ...(profile.dataverseSecurity ? links : []),
    ]),
  );

// The messages of the steps that their identity may not execute. The run asks a grant of explicit grants, and the privilege that
// a custom API names of the user behind any identity.
function missingMessages(store, profile, steps) {
  const api = store.recordPipeline?.organizationApi;
  const user = api?.principals.byId(profile.userId);
  const asked = new Map(
    steps.flatMap(({ grants }) =>
      grants.filter(({ message }) => message).map((grant) => [grant.message.toLowerCase(), grant]),
    ),
  );
  return [...asked.values()].flatMap((grant) => {
    if (!holdsMessageGrant(profile, grant.message)) return [grant];
    const privilege = user && missingExecutePrivilege(api, user, grant.message);
    return privilege ? [{ ...grant, privilege }] : [];
  });
}

// The messages that no operation or implementation handles: the run refuses them as the message of the error says. A custom API
// that no read source defines can still come from one that only a start reads (`unread`): then the need is a condition.
function messageNeeds(item, steps, { store, unread }) {
  const api = store.recordPipeline?.organizationApi;
  if (!api) return [];
  return steps.flatMap(({ action, calls }) =>
    calls.flatMap(({ name, entity }) => {
      const error = entity === null ? null : unhandledMessage(api, { name, entity });
      if (!error) return [];
      const undefinedName = error.status === 404;
      const condition = undefinedName && unread.length > 0;
      const how = undefinedName ? 'Add the Solution that defines it' : 'Give it a customApis handler of a data pack';
      const message = condition
        ? `Action ${action} runs when a custom API ${name} exists. The sources that this report reads do not define it, and only a start can tell for the others: ${unread.join('; ')}.`
        : `Nothing handles the message ${name} of action ${action}: ${error.message} ${how}, or mock the action under operations.${item.key}.steps.`;
      return [{ action, condition, need: { kind: 'message', action, name, message } }];
    }),
  );
}

const BUILT_BY_RUN = {
  changeset:
    'holds what its requests ask. The run builds them, so this report cannot tell which tables and operations they name.',
  row: 'holds what its row asks. The run builds it, so this report cannot tell which columns it writes and which rows it binds.',
};
// The changesets whose requests the run builds, and the writes whose row it builds.
const builtNeeds = (steps) =>
  steps
    .filter(({ undecided }) => undecided)
    .map(({ action, undecided }) => ({
      action,
      condition: true,
      need: { kind: undecided, action, message: `Action ${action} runs when its identity ${BUILT_BY_RUN[undecided]}` },
    }));

// What the trigger and the actions name and no read source defines. A source that only a start reads (`unread`) can still have it.
const UNSUBSCRIBED = 'The trigger cannot subscribe without it, so no change starts the flow, as in Power Automate. ';
function metadataNeeds(steps, { table, columns = [], filterNames = [] }, unread) {
  const need = (action, name, what, without = '') => {
    const condition = unread.length > 0;
    const step = action === null ? 'The trigger' : `Action ${action}`;
    const message = condition
      ? `${step} runs when ${what} exists. The sources that this report reads do not define it, and only a start can tell for the others: ${unread.join('; ')}.`
      : `${step} names ${what}, which the selected Solutions do not define. ${without}Add the Solution that defines it.`;
    return { action, condition, need: { kind: 'metadata', ...(action === null ? {} : { action }), name, message } };
  };
  return [
    ...(table ? [need(null, table, `the table ${table}`)] : []),
    ...columns.map((column) => need(null, column, `the select column ${column}`, UNSUBSCRIBED)),
    ...filterNames.map((name) => need(null, name, `${name} in its filter rows`, UNSUBSCRIBED)),
    ...steps.flatMap(({ action, absent }) => absent.map(({ name, what }) => need(action, name, what))),
  ];
}

/** Whether the flow names a table, column or relationship that `store` does not have, so that another source of a start may add it. */
export function lacksMetadata(definition, store) {
  try {
    const trigger = inspectFlowTrigger(definition);
    const faults = trigger.supported && trigger.kind === 'dataverse' ? rowTriggerFaults(trigger, store) : {};
    const { table, columns, filterNames } = faults;
    return (
      [table, columns, filterNames].some(Boolean) ||
      flowStepGrants(definition, { store }).some(({ absent }) => absent.length > 0)
    );
  } catch {
    return false; // The report of the flow says why it cannot be judged.
  }
}

// The pack identities without a systemuser row, by the actions that run a message: a message runs as that user.
function userNeeds(identities, { store, unread }) {
  const api = store.recordPipeline?.organizationApi;
  if (!api) return [];
  return identities
    .filter(({ profile }) => !profile.dataverseSecurity && !api.principals.byId(profile.userId))
    .flatMap(({ profile: { userId }, references, steps }) =>
      steps
        .filter(({ calls }) => calls.length)
        .map(({ action }) => {
          const [reference] = references;
          const owner = references.size ? `connection reference ${[...references].join(', ')}` : 'the flow';
          const user = `systemuser ${userId}, the identity of ${owner}`;
          const condition = unread.length > 0;
          const message = condition
            ? `Action ${action} runs when the row of ${user}, exists. The sources that this report reads do not have it, and only a start can tell for the others: ${unread.join('; ')}.`
            : `Action ${action} runs a message as ${user}, and no source of the inspected start has that row. Add it to the startup preset or a dataset of the startup profile, or give the identity a user in dataverse.users.`;
          return {
            action,
            condition,
            need: { kind: 'systemuser', ...(reference ? { reference } : {}), action, userId, message },
          };
        }),
    );
}

// All that the identity of the steps lacks in any case.
const missingAlways = (store, profile, steps) => [
  ...missingGrants(store, profile, steps),
  ...missingMessages(store, profile, steps),
];

// What the steps ask of tables that their identity does not hold: what a step needs in any case, with `condition` also what it
// needs only then: one of CONDITIONS, or '' for none.
function missingGrants(store, profile, steps, condition = '') {
  return askedGrants(profile, steps).flatMap(({ entity, operations, ...marked }) => {
    const applies = (operation) => CONDITIONS.every((name) => name === condition || !marked[name]?.includes(operation));
    const missing = operations.filter(
      (operation) => applies(operation) && !holdsGrant(store, profile, entity, operation),
    );
    return missing.length ? [{ entity, operations: missing }] : [];
  });
}

// What the steps ask of tables that their identity holds for a part of the rows only, by table and depth. A create without an
// owner makes a row of the identity itself, so it depends on no row when the grant reaches that one.
function limitedGrants(store, profile, steps) {
  const namesOwner = new Set(steps.flatMap(({ owned }) => owned));
  return askedGrants(profile, steps).flatMap(({ entity, operations }) => {
    const byDepth = new Map();
    for (const operation of operations) {
      if (!holdsGrant(store, profile, entity, operation)) continue;
      const reach = grantReach(store, profile, entity, operation);
      if (!reach || (reach.ownRow && !namesOwner.has(entity))) continue;
      byDepth.set(reach.depth, [...(byDepth.get(reach.depth) ?? []), operation]);
    }
    return [...byDepth].map(([depth, limited]) => ({ entity, operations: limited, depth }));
  });
}

// What a grant is about: a table, or a message, whose name has no case.
const subjectOf = ({ entity, message }) => (message ? `message ${message.toLowerCase()}` : entity);

// The grants without the operations that `known` lists already.
const without = (grants, known) =>
  grants.flatMap((asked) => {
    const same = known.filter((grant) => subjectOf(grant) === subjectOf(asked));
    const rest = asked.operations.filter((operation) => !same.some((grant) => grant.operations.includes(operation)));
    return rest.length ? [{ ...asked, operations: rest }] : [];
  });

/**
 * The privileges that each identity lacks: `needs` for its steps on the normal path, `errorBranchNeeds` for the others, and
 * a list for each of CONDITIONS for what a write on any path asks only then. `dependsOnRow` lists the privileges that it holds for
 * a part of the rows.
 */
function privilegeNeeds(store, identities, onNormalPath) {
  const entry = ({ references }, grants, message) => {
    const named = identities.length > 1 && references.size > 0;
    const owner = named ? `connection reference ${[...references].join(', ')}` : 'the flow';
    return {
      kind: 'privileges',
      ...(named ? { reference: [...references][0] } : {}),
      grants,
      message: `The configured identity of ${owner} ${message}.`,
    };
  };
  const need = (identity, missing) => entry(identity, missing, `lacks: ${missing.map(grantText).join('; ')}`);
  const limit = (identity, limited) => {
    const held = limited.map((grant) => `${grantText(grant)} (${grant.depth})`).join('; ');
    return entry(identity, limited, `holds for a part of the rows only: ${held}`);
  };
  const needs = [],
    errorBranchNeeds = [],
    dependsOnRow = [],
    conditional = Object.fromEntries(CONDITIONS.map((name) => [name, []]));
  for (const identity of identities) {
    const normal = missingAlways(store, identity.profile, identity.steps.filter(onNormalPath));
    if (normal.length) needs.push(need(identity, normal));
    const all = missingAlways(store, identity.profile, identity.steps);
    const later = without(all, normal);
    if (later.length) errorBranchNeeds.push(need(identity, later));
    for (const condition of CONDITIONS) {
      const then = without(missingGrants(store, identity.profile, identity.steps, condition), all);
      if (then.length) conditional[condition].push(need(identity, then));
    }
    const limited = limitedGrants(store, identity.profile, identity.steps);
    if (limited.length) dependsOnRow.push(limit(identity, limited));
  }
  return { needs, errorBranchNeeds, conditional, dependsOnRow };
}

// A new owner has to read the table of its row, which the privileges of the identity do not tell.
const ownerNotes = (identities) =>
  identities
    .filter(({ profile }) => profile.dataverseSecurity && profile.dataverseSecurity !== 'system')
    .flatMap(({ steps }) => steps)
    .flatMap(({ action, owned }) =>
      owned.map((entity) => `Action ${action} names the owner of a row: that user or team needs Read on ${entity}.`),
    );

// What one environment variable without a value means for the parameter that takes it, as { need } or { note }.
function missingVariable({ name, parameter, spec, variable, isRead }) {
  const state = `Environment variable ${name} ${variable ? 'has no value' : 'is not defined by the selected Solutions'}`;
  if (!variable?.secret) {
    if (Object.hasOwn(spec, 'defaultValue'))
      return { note: `${state}; the flow uses the default value of its parameter ${parameter}.` };
    if (!isRead(parameter)) return { note: `${state}; nothing on the normal path reads its parameter ${parameter}.` };
  }
  const how = variable
    ? 'Set it in environmentVariables or a deployment profile.'
    : 'Add the Solution that defines it.';
  return { need: { kind: 'environment-variable', name, message: `${state}. ${how}` } };
}

/**
 * The environment variables without a value that the parameters of a flow take, and those it reads by default. The run fails where
 * an expression reads such a parameter, so only what `isRead(parameter)` accepts is a need. A secret is resolved at the start.
 */
function variableNeeds(definition, variables, isRead) {
  const missing = [];
  for (const [parameter, spec] of Object.entries(definition.parameters ?? {})) {
    const name = spec?.metadata?.schemaName;
    if (typeof name !== 'string' || !name) continue;
    const variable = variables[name.toLowerCase()];
    if (variable?.secret ? variable.reference : variable && variable.value !== null) continue;
    missing.push(missingVariable({ name, parameter, spec, variable, isRead }));
  }
  return { needs: missing.flatMap(({ need }) => need ?? []), notes: missing.flatMap(({ note }) => note ?? []) };
}

// An Http action reaches a local service only: its address is a loopback one, or the rewrites of the connection make it one.
function httpNeeds(key, action, connectors) {
  let binding;
  try {
    binding = connectors.resolve({ connectorId: 'http', operationId: 'Http', connectionName: null });
  } catch (error) {
    if (!error.code) throw error;
    return [];
  }
  if (binding.provider !== 'http') return [];
  const { rewrites } = binding.settings;
  const uri = action.inputs?.uri;
  // The host decides. When the run builds that too, a rewrite can apply to it.
  const fixedHost = !isExpression(uri) || /^https?:\/\/[^/@{}]+\//i.test(uri);
  const reached = fixedHost
    ? isLoopbackUrl(rewrite(String(uri ?? '').replaceAll('@{', '{'), rewrites))
    : Object.keys(rewrites ?? {}).length > 0;
  if (reached) return [];
  return [
    {
      kind: 'http-service',
      action: key,
      message: `Http action ${key} calls an outside service: map its address to a local one with connections.http.settings.rewrites, or answer it with httpFixtures of a data pack.`,
    },
  ];
}

/**
 * The export runs only in the mode `exported`. A flow with a portal route or row trigger gets it by itself once its connections
 * have an identity, unless `heldBack()` names what keeps it a placeholder all the same. A trigger with a host of its own starts
 * only with local activation too.
 */
function modeNeeds(item, trigger, heldBack) {
  const hosted = hasTriggerHost(trigger.kind);
  if (hosted ? hostEnabled(item) : item.mode === 'exported') return [];
  const activation = `operations.${item.key}.activation to local-enabled`;
  if (item.mode === 'exported')
    return [
      {
        kind: 'operation-mode',
        message: `Nothing starts the flow, because its trigger runs only with local activation. Set ${activation}.`,
      },
    ];
  const settings = [`operations.${item.key}.mode to exported`, ...(hosted ? [activation] : [])];
  const automatic = item.path || trigger.kind === 'dataverse';
  let instead;
  if (item.registered) instead = 'A data pack handler replaces the flow';
  else if (!automatic || item.configuration?.mode != null) instead = `The flow has the mode ${item.mode}`;
  else {
    const reason = heldBack();
    if (!reason) return [];
    instead = `The flow stays a placeholder, because ${reason}`;
  }
  return [
    {
      kind: 'operation-mode',
      message: `${instead}. Set ${settings.join(' and ')} to run the export.`,
    },
  ];
}

/** Why the call of a child flow fails although the child runs, or null. Without a Response the call answers status 502. */
function childAnswerFault({ definition, steps }) {
  const statuses = [...answersOf(definition, steps).values()];
  // A flow whose child has no Response at all cannot be turned on, which its contract says.
  if (!statuses.length)
    return answersWithResponse(definition.actions)
      ? 'gives no Response while no action fails, so the action fails with status 502 when it runs.'
      : null;
  return statuses.every((status) => status >= 400)
    ? `answers with status ${[...new Set(statuses)].join(' or ')}, so the action fails when it runs.`
    : null;
}

/** What the call of a child flow needs, with whether it is a `condition` only, or null. */
function childNeed({ row: { processId }, definition, steps }, { needs, runsWhen }, refusal, label) {
  const need = (condition, text) => ({
    condition,
    need: { kind: 'child-flow', flow: processId, message: `${label} ${text}` },
  });
  // A child needs no mode of its own, except that a mock, a handler or a disabled flow does not run as a child.
  if (refusal || needs.some(({ kind }) => kind !== 'operation-mode'))
    return need(false, 'needs configuration of its own.');
  if (runsWhen.length) return need(true, 'runs under a condition of its own, which its runsWhen names.');
  if (hasOpenCondition(definition))
    return need(true, 'starts only when its trigger condition is true for the call. Otherwise the action fails.');
  return answersOf(definition, steps).size > 0 && reachedActions(definition, steps, endsWithoutAnswer)
    ? need(true, 'gives a Response only on some of its paths. On the others the action fails with status 502.')
    : null;
}

/**
 * What the calls of child flows need, and what stops them, each with its `action`. The run refuses a child that
 * childFlowRefusal refuses or whose own run is refused; it starts a Draft child, and a child without an exported choice, as any
 * other.
 */
function childFlows(live, readinessOf) {
  const needs = [],
    blockers = [],
    notes = [];
  for (const [key, action] of live) {
    if (action.type !== 'Workflow') continue;
    judgedAction(key, () => {
      const id = canonical(action.inputs?.host?.workflowReferenceName);
      const child = readinessOf(id);
      const refusal = childFlowRefusal(child && { definition: child.definition, mode: child.row.mode });
      const label = `Child flow ${child?.row.name ?? id} of action ${key}`;
      if (refusal && refusal.code !== 'ChildFlowNotExecutable') {
        blockers.push({ action: key, message: `${label} cannot run: ${refusal.message}` });
        return;
      }
      const outcome = child.untilAnswer();
      if (outcome.blockers.length) {
        blockers.push({ action: key, message: `${label} cannot run: ${outcome.blockers.join(' ')}` });
        return;
      }
      const fault = refusal ? null : childAnswerFault(child);
      if (fault) blockers.push({ action: key, message: `${label} ${fault}` });
      const need = childNeed(child, outcome, refusal, label);
      if (need) needs.push({ action: key, ...need });
      if (child.draft) notes.push(`${label} is not activated in the export. The local run starts it all the same.`);
    });
  }
  return { needs, blockers, notes };
}

// The actions that fail whenever they run, and those that run only while their list allows it (judgeFixedActions). The run evaluates
// nothing of a flow that it refuses, and an action with a function that does not exist fails on that one.
function judgedActions(definition, steps, live, contract, reached) {
  const functions = live.flatMap(([key, action]) =>
    judgedAction(key, () => actionFunctionFaults(key, action)).map((message) => ({ action: key, message })),
  );
  if (!contract.supported) return { failures: functions, conditions: [] };
  const open = new Set(live.map(([key]) => key));
  for (const { action } of functions) open.delete(action);
  const { failures, conditions } = judgeFixedActions(definition, steps, reached);
  const listed = ({ action }) => open.has(action);
  return { failures: [...functions, ...failures.filter(listed)], conditions: conditions.filter(listed) };
}
const listNeeds = (conditions) =>
  conditions.map(({ action, message }) => ({ action, condition: true, need: { kind: 'list', action, message } }));

// What `reach` (flow-reachability.mjs) answers of the actions of a flow, with the branches that the definition decides.
const reachedActions = (definition, steps, reach) =>
  reach(withDeclaredRunAfter(definition)?.actions, steps, fixedBranches(definition, steps));

// The Response actions that can answer first while no action fails, by key, with their status (endStatuses).
function answersOf(definition, steps) {
  const reached = reachedActions(definition, steps, actionsUntilAnswer);
  return new Map([...endStatuses(definition, steps, 'Response')].filter(([key]) => reached.has(key)));
}

// The actions whose failure keeps a flow from its answer. One that gives none on its normal path has that whole path.
function answerPath(definition, steps, normalPath) {
  const answers = [...answersOf(definition, steps).keys()];
  return answers.length ? actionsBefore(withDeclaredRunAfter(definition)?.actions, answers, normalPath) : normalPath;
}

// The Response actions of the normal path that surely come after another one, which the run refuses.
function repeatedAnswers(definition, steps, reached) {
  const first = answersOf(definition, steps);
  return [...endStatuses(definition, steps, 'Response').keys()]
    .filter((key) => reached.has(key) && !first.has(key))
    .map((action) => ({
      action,
      message: `Action ${action} fails when it runs: the flow has already answered with another Response.`,
    }));
}

// Why a run in which every action succeeds fails all the same: each Terminate that can end it gives it the status Failed.
function terminateFault(definition, steps, reached) {
  if (!reachedActions(definition, steps, endsByTerminate)) return [];
  const ends = [...endStatuses(definition, steps, 'Terminate')].filter(([key]) => reached.has(key));
  if (!ends.length || ends.some(([, status]) => status !== 'Failed')) return [];
  const keys = ends.map(([key]) => key).join(' or ');
  return [`Terminate action ${keys} ends every run with the status Failed.`];
}

// Why the trigger condition lets no call through: a function that does not exist, or a part that always fails.
const conditionFailure = (definition, trigger) =>
  triggerConditionFault(definition) ?? (trigger.supported ? fixedConditionFailure(definition) : null);

/** The grants of a flow and of its steps that can run, worked out once for the same steps when the report shares `grantChecks`. */
function grantsOfFlow(item, definition, steps, runnable, { store, queryRefusal, grantChecks }) {
  const key = grantChecks && JSON.stringify([item.processId, steps]);
  const previous = grantChecks?.get(key);
  if (previous) return previous;
  const options = { store, steps, queryRefusal };
  const { grants, unresolved } = flowGrants(definition, options);
  const stepGrants = flowStepGrants(definition, options).filter(
    ({ action }) => action === null || runnable.has(action),
  );
  const found = { grants, unresolved, stepGrants };
  grantChecks?.set(key, found);
  return found;
}

/** The report `row` of a flow, and with untilAnswer() what of its needs, blockers and conditions counts for a flow that calls it. */
function describeFlow(item, workflow, context) {
  const { store, connectors, handlers, variables, unread, readinessOf, childFlow } = context;
  const properties = workflow.definition?.properties;
  const definition = definitionOf(workflow);
  const steps = item.configuration?.steps ?? {};
  const own = handlers?.flowIdentities?.get(item.processId);
  const references = properties?.connectionReferences;
  const asked = new Map();
  const standIn = standInConnectors(connectors, asked);
  // As the run has it: the identity of the flow, else the one of its trigger, which yields to the connection of an action.
  const principal = own?.unresolved ? undefined : (own ?? triggerPrincipal(connectors, definition, references));
  const identityOfStep = ({ action, host }) => {
    const { connectionName = null, operationId } = host;
    const reference = referenceOf(references, connectionName);
    if (own) return { profile: principal, reference };
    const call = { connectorId: DATAVERSE_CONNECTOR, operationId, connectionName, connectionReferences: references };
    return { profile: standIn.resolve(action === null ? call : { ...call, principal }).principal, reference };
  };
  const trigger = inspectFlowTrigger(definition, { connectors });
  // What never runs needs nothing and stops nothing. What the run refuses a flow for before its first action is in the contract.
  const runnable = reachedActions(definition, steps, runnableActions);
  const live = [...liveActions(definition?.actions, steps)].filter(([key]) => runnable.has(key));
  const { grants, unresolved, stepGrants } = grantsOfFlow(item, definition, steps, runnable, context);
  const identitiesOfSteps = stepsByIdentity(stepGrants, identityOfStep);
  const contract = inspectFlowDefinition(definition, steps, {
    connectors: standIn,
    connectionReferences: references,
    principal,
    childFlow,
  });
  const connections = usedNeeds(asked, contract, steps, definition);
  // Why the operation catalogue does not choose the export by itself, whatever else is configured.
  const heldBack = () => {
    if (handlers?.cloudFlows?.has(item.name.toLowerCase()))
      return 'a data pack handler has its name and another flow has it too';
    // The catalogue knows the identity of the flow, not the one of its trigger.
    const alone = new Map();
    const inspected = inspectFlowDefinition(definition, steps, {
      connectors: standInConnectors(connectors, alone),
      connectionReferences: references,
      principal: own,
    });
    return [...usedNeeds(alone, inspected, steps, definition).keys()].some((key) => !connections.has(key))
      ? 'an action names no connection and only the identity of the trigger could run it'
      : null;
  };
  const children = childFlows(live, readinessOf);
  const reached = reachedActions(definition, steps, happyPathActions);
  const judged = judgedActions(definition, steps, live, contract, reached);
  const onNormalPath = ({ action }) => action === null || reached.has(action);
  const onErrorBranch = (step) => !onNormalPath(step);
  const services = live.flatMap(([key, action]) =>
    action.type === 'Http' ? judgedAction(key, () => httpNeeds(key, action, connectors)) : [],
  );
  const faults =
    trigger.supported && trigger.kind === 'dataverse' ? rowTriggerFaults(trigger, store, principal?.userId) : {};
  const needOf = ({ need }) => need;
  const ofActions = [
    ...metadataNeeds(stepGrants, faults, unread),
    ...messageNeeds(item, stepGrants, context),
    ...userNeeds(identitiesOfSteps, context),
    ...builtNeeds(stepGrants),
    ...listNeeds(judged.conditions),
    ...children.needs,
  ];
  // The runtime refuses a flow with a contract error before its first action, wherever the error is. A child flow is looked up
  // when its action runs, so one that only a failure reaches does not stop the flow.
  const conditionFault = conditionFailure(definition, trigger);
  const stops = [
    ...children.blockers,
    ...judged.failures,
    ...(contract.supported ? repeatedAnswers(definition, steps, reached) : []),
    ...stepGrants.flatMap(({ action, refused }) =>
      refused.map((message) => ({ action, message: `Action ${action}: ${message}` })),
    ),
  ];
  // What stops the flow when the actions that `onPath` accepts have to succeed, what it needs then, and under which conditions it runs.
  const outcomeOn = (onPath) => {
    const evaluated = [
      ...Object.values(definition?.triggers ?? {}),
      ...live
        .filter(([action]) => onPath({ action }))
        .map(([, { actions: _actions, else: _else, cases: _cases, default: _default, ...own }]) => own),
    ];
    const read = variableNeeds(definition ?? {}, variables, (name) => readsParameter(evaluated, name));
    const privileges = privilegeNeeds(store, identitiesOfSteps, onPath);
    const asked = ofActions.filter((step) => onPath(step));
    const needs = [
      ...(own?.unresolved ? [{ kind: 'identity', reference: null, message: own.unresolved }] : []),
      ...[...connections.values()].map((need) => ({
        ...need,
        message: need.kind === 'identity' ? identityMessage(need.reference) : connectionMessage(need),
      })),
      ...privileges.needs,
      ...read.needs,
      ...services.filter((step) => onPath(step)),
      ...asked.filter(({ condition }) => !condition).map(needOf),
      ...modeNeeds(item, trigger, heldBack),
    ];
    const blockers = [
      ...(trigger.supported ? [] : trigger.errors),
      ...[faults.error, conditionFault].filter(Boolean),
      ...contract.errors,
      ...stops.filter((step) => onPath(step)).map(({ message }) => message),
    ];
    return { needs, blockers, runsWhen: asked.filter(({ condition }) => condition).map(needOf), privileges, read };
  };
  const { needs, blockers, runsWhen, privileges, read } = outcomeOn(onNormalPath);
  if (contract.supported) blockers.push(...terminateFault(definition, steps, reached));
  // A connection that is missing anywhere stops the flow, as a contract error does. These are asked for when their action runs.
  const errorBranchNeeds = [
    ...privileges.errorBranchNeeds,
    ...services.filter(onErrorBranch),
    ...ofActions.filter(onErrorBranch).map(needOf),
  ];
  const errorBranchBlockers = stops.filter(onErrorBranch);
  const notes = [...read.notes, ...children.notes, ...ownerNotes(identitiesOfSteps)];
  let verdict = runsWhen.length ? 'runs-when' : 'runs';
  if (needs.length) verdict = 'needs-configuration';
  if (blockers.length) verdict = 'unsupported';
  const row = {
    key: item.key,
    processId: item.processId,
    name: item.name,
    trigger: trigger.kind,
    mode: item.mode,
    verdict,
    needs,
    // What only a start or the run can tell: with it the flow runs.
    ...(runsWhen.length ? { runsWhen } : {}),
    blockers,
    // What stops an action that runs only after a failure: the flow runs, and that action fails when its branch is taken.
    ...(errorBranchBlockers.length ? { errorBranchBlockers } : {}),
    // What such an action still needs: configuration that changes nothing while no action fails.
    ...(errorBranchNeeds.length ? { errorBranchNeeds } : {}),
    // What a write needs only when its row does not exist, when it changes the owner of its row, or when it binds a row.
    ...Object.fromEntries(Object.entries(privileges.conditional).filter(([, list]) => list.length)),
    // What the identity may do with some rows only: the run decides for the row that it meets.
    ...(privileges.dependsOnRow.length ? { dependsOnRow: privileges.dependsOnRow } : {}),
    // What the identity must be allowed to do, also when it is still to be configured.
    ...(grants.length ? { grants } : {}),
    ...(unresolved.length ? { unresolvedGrants: unresolved } : {}),
    ...(notes.length ? { notes } : {}),
  };
  // A parent continues with the answer of its child, whatever the child does after it.
  const untilAnswer = () => {
    const path = answerPath(definition, steps, reached);
    return outcomeOn(({ action }) => action === null || path.has(action));
  };
  return { row, untilAnswer };
}

// The state of a flow in the export, and who activates it locally: 'profile', 'site' or 'pack', as
// configurationSource names it.
function draftFacts(item, workflow) {
  const enabled = item.configuration?.activation === 'local-enabled';
  return {
    state: workflow.active === false ? 'Draft' : 'Unknown',
    activatedBy: enabled ? (item.configurationSource ?? 'administrator') : null,
  };
}

/**
 * Two lists of rows in the order of `operations` (the operation catalogue): `flowReadiness` for the activated cloud flows, and
 * `draftFlowReadiness` for the others, as if they were activated. A row is { key, processId, name, trigger, mode, verdict:
 * 'runs' | 'runs-when' | 'needs-configuration' | 'unsupported', needs, runsWhen?, blockers, errorBranchBlockers?, errorBranchNeeds?,
 * onlyWhenMissing?, onlyWhenOwnerChanges?, onlyWhenBound?, dependsOnRow?, grants?, unresolvedGrants?, notes? }, and a row of the second list also has
 * { state: 'Draft' | 'Unknown', activatedBy }. `store` holds the rows and mappings of the Solutions, and `handlers`
 * the `cloudFlows` and `flowIdentities` of the data packs, as the catalogue has them. `unread` names the sources of rows that
 * only a start reads (start-rows.mjs).
 */
export function flowReadiness({ operations, workflows, store, connectors, handlers, unread = [], grantChecks }) {
  const flows = new Map(
    operations
      .filter((item) => item.kind === 'cloud-flow' && workflows.has(canonical(item.processId)))
      .map((item) => [canonical(item.processId), item]),
  );
  const isActive = (id) => workflows.get(id).active === true;
  const variables = effectiveEnvironmentVariables(store.state);
  const queryRefusal = queryRefusals(store);
  const described = new Map();
  const readinessOf = (id) => {
    if (described.has(id) || !flows.has(id)) return described.get(id) ?? null;
    const item = flows.get(id),
      workflow = workflows.get(id);
    const facts = {
      definition: definitionOf(workflow),
      steps: item.configuration?.steps ?? {},
      draft: !isActive(id) && item.configuration?.activation !== 'local-enabled',
    };
    // A flow that calls itself, directly or through another, does not decide its own verdict.
    const { name, processId, mode } = item;
    const withRow = (row) => ({
      ...facts,
      row,
      untilAnswer: () => ({ needs: row.needs, blockers: row.blockers, runsWhen: [] }),
    });
    described.set(id, withRow({ name, processId, mode, verdict: 'runs', needs: [], blockers: [] }));
    const context = {
      store,
      connectors,
      handlers,
      variables,
      unread,
      readinessOf,
      queryRefusal,
      grantChecks,
      childFlow: childFlowOf(workflows),
    };
    try {
      described.set(id, { ...facts, ...describeFlow(item, workflow, context) });
    } catch (error) {
      const blockers = [unjudged(name, error)];
      described.set(
        id,
        withRow({
          key: item.key,
          processId,
          name,
          trigger: 'unknown',
          mode,
          verdict: 'unsupported',
          needs: [],
          blockers,
        }),
      );
    }
    return described.get(id);
  };
  const ids = [...flows.keys()];
  return {
    flowReadiness: ids.filter(isActive).map((id) => readinessOf(id).row),
    draftFlowReadiness: ids
      .filter((id) => !isActive(id))
      .map((id) => ({ ...readinessOf(id).row, ...draftFacts(flows.get(id), workflows.get(id)) })),
  };
}
