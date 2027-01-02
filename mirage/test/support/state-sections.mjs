// Fills the sections of a state that hold no rows with invented entries, in the numbers and depth of a large organization
// at `size` 1: what an import finds and records, table permissions, rules, runs, audited changes and stored files.
const entries = (count, make) =>
  Object.fromEntries(Array.from({ length: count }, (_, n) => [`invented-${n}`, make(n)]));
const list = (count, make) => Array.from({ length: count }, (_, n) => make(n));

export function fillSections(state, size) {
  const many = (count) => Math.round(count * size),
    { dataverse } = state;
  dataverse.securityDiagnostics = list(many(15_000), (n) => ({
    code: 'SOLUTION_ROLE_PRIVILEGE_UNKNOWN',
    severity: 'warning',
    role: `Role ${n % 60}`,
    privilege: `prvReadx_absent${n}`,
    message: `Role ${n % 60} grants prvReadx_absent${n}, which no table of the organization has.`,
  }));
  dataverse.managedLayers = {
    ...dataverse.managedLayers,
    ...entries(many(4_000), (n) => ({
      solution: `Layer${n % 9}`,
      values: { name: `Component ${n}`, state: { value: 1 } },
    })),
  };
  dataverse.auditDetails = entries(many(2_000), (n) => ({
    oldValue: { x_name: `Old ${n}` },
    newValue: { x_name: `New ${n}` },
  }));
  dataverse.files = {
    ...dataverse.files,
    ...entries(many(500), (n) => ({ name: `file${n}.txt`, blocks: [{ at: 0, length: n }] })),
  };
  state.simulator.flowRuns = entries(many(150), (n) => ({
    processId: 'invented',
    input: { row: { x_name: `Row ${n}` } },
    journal: entries(40, (step) => ({ status: 'Succeeded', outputs: { body: { x_name: `Step ${step}` } } })),
  }));
  const permission = (n) => ({
    id: `invented-${n}`,
    name: `Permission ${n}`,
    entity: `x_absent${n}`,
    scope: 'global',
    read: true,
    roles: ['Invented'],
    relationship: { entity: 'x_absent', from: 'x_a', to: 'x_b' },
  });
  state.permissions = [...state.permissions, ...list(many(600), permission)];
  state.configuredPermissions = list(many(600), permission);
  state.plugins = [
    ...state.plugins,
    ...list(many(25), (n) => ({
      id: `invented-${n}`,
      entity: 'x_absent',
      operations: ['create'],
      set: Object.fromEntries(list(80, (at) => [`x_c${at}`, { value: at }])),
    })),
  ];
}
