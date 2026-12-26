const contacts = [
  {
    contactid: 'c1410000-0000-4000-8000-000000000001',
    firstname: 'Avery',
    lastname: 'Grant',
    fullname: 'Avery Grant',
    emailaddress1: 'avery@example.test',
    statecode: 0,
    statuscode: 1,
    pqdemo_allowaction: true,
  },
  {
    contactid: 'c1410000-0000-4000-8000-000000000002',
    firstname: 'Morgan',
    lastname: 'Vale',
    fullname: 'Morgan Vale',
    emailaddress1: 'morgan@example.test',
    statecode: 0,
    statuscode: 1,
    pqdemo_allowaction: false,
  },
];

export default {
  id: 'implicit-grant',
  name: 'Implicit grant demo',
  description: 'Invented contacts for the guide access demo.',
  matches: ({ portal }) => portal?.website?.name === 'Implicit grant demo',
  presets: () => ({
    'implicit-grant-demo': {
      name: 'Guide access decisions',
      description: 'Two active contacts with different guide access.',
      mappings: { contact: { entitySet: 'contacts', idColumn: 'contactid' } },
      tables: { contact: contacts },
      permissionSource: 'exported',
      settings: { permissionMode: 'enforce' },
    },
  }),
  personaCatalog: {
    version: 1,
    groups: [{ id: 'demo-contacts', label: 'Demo contacts' }],
    personas: [
      {
        key: 'allowed',
        contactId: contacts[0].contactid,
        label: contacts[0].fullname,
        group: 'demo-contacts',
        description: 'Active contact with permission to open the guide.',
      },
      {
        key: 'denied',
        contactId: contacts[1].contactid,
        label: contacts[1].fullname,
        group: 'demo-contacts',
        description: 'Active contact without permission to open the guide.',
      },
    ],
  },
};
