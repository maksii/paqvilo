// A loopback Dataverse API over one invented table of notes with a name and a file column, signed in as one application,
// and a call that sends its bearer (or another Authorization, or none) and reads the answer as text and JSON.
import { emptyState } from '../../lib/data.mjs';
import { jsonOf, signedInDataverse } from './signed-in-dataverse.mjs';

function notesState(note) {
  const state = emptyState();
  state.mappings.z_note = {
    logicalName: 'z_note',
    entitySet: 'z_notes',
    idColumn: 'z_noteid',
    nameColumn: 'z_label',
    fields: { z_label: { dataverseType: 'nvarchar' }, z_doc: { dataverseType: 'file', MaxSizeInKB: 64 } },
  };
  state.tables.z_note = [{ z_noteid: note, z_label: 'one', statecode: 0, statuscode: 1 }];
  return state;
}

/** Starts the API with the note `note`; `call(path, { method, headers, body, bearer })` answers { status, headers, text, json }; `token` is the signed-in bearer. */
export async function fileNotesDataverse(t, { app, secret, note }) {
  const { api, token } = await signedInDataverse(t, { app, secret, state: notesState(note) });
  const call = async (path, { method = 'GET', headers = {}, body, bearer = `Bearer ${token}` } = {}) => {
    const response = await fetch(`${api.origin}/api/data/v9.2/${path}`, {
      method,
      headers: { ...(bearer ? { authorization: bearer } : {}), ...headers },
      body,
    });
    const text = await response.text();
    return { status: response.status, headers: response.headers, text, json: jsonOf(text) };
  };
  return { api, call, token };
}
