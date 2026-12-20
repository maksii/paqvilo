import { createFormClientRuntime } from '../../lib/model-driven/client-runtime.mjs';

// Start each test with a fresh blank form. Callers supply their own navigation or online/offline handlers.
export function createItemFormClient({ entitySet, ...handlers } = {}) {
  const table = {
    entity: 'x_item',
    idColumn: 'x_itemid',
    nameColumn: 'x_name',
    ...(entitySet ? { entitySet } : {}),
    fields: { x_name: { name: 'x_name', type: 'text' } },
  };
  return createFormClientRuntime({
    table,
    tables: { x_item: table },
    form: { clientEvents: [], attributes: ['x_name'] },
    record: {},
    read: () => null,
    write() {},
    isDirty: () => false,
    controlNames: (name) => (name ? [name] : ['x_name']),
    controlField: (name) => name,
    controlState() {},
    notification() {},
    request: async () => ({}),
    ...handlers,
  });
}
