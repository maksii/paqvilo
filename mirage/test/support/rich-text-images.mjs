// The table that the rich text editor stores its images in, set up as in the Power Pages tutorial on Learn.
export const FILE_TABLE = 'msdyn_richtextfile';
const text = { dataverseType: 'nvarchar', maxLength: 200 };

/** Adds the table; `operations` null leaves out its Global table permission. */
export function addRichTextFiles(initial, operations = ['read', 'create', 'update', 'delete']) {
  initial.mappings[FILE_TABLE] = {
    entitySet: 'msdyn_richtextfiles',
    idColumn: 'msdyn_richtextfileid',
    nameColumn: 'msdyn_name',
    fields: {
      msdyn_name: text,
      msdyn_parententityname: text,
      msdyn_parententity_fieldname: text,
      msdyn_parentid: text,
      msdyn_imageblob: { dataverseType: 'image', canStoreFullImage: true },
      msdyn_fileblob: { dataverseType: 'file' },
    },
  };
  initial.tables[FILE_TABLE] = [];
  if (operations)
    initial.permissions.push({ id: 'images', entity: FILE_TABLE, scope: 'global', roles: ['Member'], operations });
}

export const RICH_TEXT_FILE_SETTINGS = {
  'Webapi/msdyn_richtextfile/enabled': 'true',
  'Webapi/msdyn_richtextfile/fields':
    'msdyn_richtextfileid,msdyn_name,msdyn_imageblob,msdyn_fileblob,msdyn_parententityname,msdyn_parententity_fieldname,msdyn_parentid,statecode,statuscode',
};
