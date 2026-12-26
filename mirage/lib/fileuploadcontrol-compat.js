/*
 * Local equivalent of the platform's /xrm-adx/js/fileuploadcontrol.js (the attach-file control
 * of basic and multistep forms): the Upload button opens the file chooser and the chosen files
 * are listed in the control's file-info area. Each chosen file goes through the platform's file
 * API at once: POST /_api/file/InitializeFileUpload/note
 * (the token, the file's name, size and type, the control's instance id as form session) answers an
 * annotation id and a continuation token, then PUT /_api/file/UploadFileBlock/note sends the
 * bytes. The postback carries the ids in AttachFile_HiddenField_AnnotationIds (a JSON array) and
 * an empty file input; the form service saves the staged files as annotations.
 * What a refused file does was recorded on 2026-12-24, two runs: a file over the form's size or outside its accepted types
 * sends no request; every refused file leaves the list with a message that names it, and the others go on. A file whose
 * block is refused keeps its staged note and leaves Submit disabled. A request that fails without an answer the page can
 * read shows nothing: the file stays in the list with a cancel icon (recorded 2026-12-24, two runs).
 * One block per file stays within the local 8 MiB request and file bounds.
 */
(() => {
  'use strict';
  if (globalThis.selectAttachment) return;
  const byId = (id) => document.getElementById(id);
  const sizeText = (size) => {
    if (size >= 1024 * 1024 * 1024) return (size / (1024 * 1024 * 1024)).toFixed(1) + ' GB';
    if (size >= 1024 * 1024) return (size / (1024 * 1024)).toFixed(1) + ' MB';
    if (size >= 1024) return (size / 1024).toFixed(1) + ' KB';
    return size + ' bytes';
  };
  // The remaining file count the server rendered; 0 when the record's notes use every slot.
  const maxFiles = () => {
    const count = Number.parseInt(byId('AttachFile_HiddenField_MaxFile')?.value ?? '', 10);
    return Number.isInteger(count) && count >= 0 ? count : 1;
  };
  const chosen = [];
  // The note ids of the post, in the order of the choice; a file has an empty place until it is complete.
  const uploaded = [];
  const writeIds = () => {
    const ids = byId('AttachFile_HiddenField_AnnotationIds');
    const complete = uploaded.filter(Boolean);
    if (ids) ids.value = complete.length ? JSON.stringify(complete) : '';
  };
  let retainedCount = 0,
    restored = false;
  const restore = () => {
    const ids = byId('AttachFile_HiddenField_AnnotationIds');
    if (restored || !ids) return;
    restored = true;
    let retained = [];
    try {
      retained = JSON.parse(ids.value || '[]');
    } catch {
      /* Ignore malformed local presentation state. */
    }
    if (Array.isArray(retained)) uploaded.push(...retained.filter((id) => typeof id === 'string'));
    retainedCount = uploaded.length;
    if (retainedCount >= maxFiles()) {
      const button = byId('UploadButton');
      if (button) button.disabled = true;
    }
  };
  const value = (suffix) => byId(`AttachFile${suffix}`)?.value ?? '';
  const token = () =>
    new Promise((resolve, reject) => {
      const deferred = globalThis.shell?.getTokenDeferred?.();
      if (deferred?.done) deferred.done(resolve).fail(reject);
      else resolve(document.querySelector('#antiforgerytoken input[name="__RequestVerificationToken"]')?.value ?? '');
    });
  const send = (method, url, headers, body) =>
    new Promise((resolve, reject) => {
      const request = new XMLHttpRequest();
      request.open(method, url);
      for (const [name, header] of Object.entries(headers)) request.setRequestHeader(name, header);
      request.onload = () => (request.status >= 200 && request.status < 300 ? resolve(request) : reject(request)); // NOSONAR: rejection value is part of the contract
      request.onerror = () => reject(request); // NOSONAR: rejection value is part of the contract
      request.send(body);
    });
  // The form that holds the control.
  const formOf = () =>
    byId('AttachFile')?.closest?.('div:has(> script[data-paqvilo-mirage-form-config])') ?? document.body;
  // Submit is disabled while a file that the server has opened is not complete. A file that fails after that never
  // completes, so Submit stays disabled until the page is loaded again.
  let unfinished = 0;
  const held = new Set();
  const holdSubmit = () => {
    if (!unfinished) {
      for (const button of held) button.disabled = false;
      held.clear();
      return;
    }
    for (const button of formOf()?.querySelectorAll?.('#InsertButton, #UpdateButton, #NextButton') ?? []) {
      if (button.disabled) continue;
      button.disabled = true;
      held.add(button);
    }
  };
  let opening = Promise.resolve();
  const upload = async (file) => {
    const verification = await token();
    const common = { formId: value('_HiddenField_FormID'), formType: value('_HiddenField_FormType') };
    // A file whose type the browser does not know is named application/octet-stream (recorded 2026-12-24, two runs).
    const type = file.type || 'application/octet-stream';
    const headers = {
      __RequestVerificationToken: verification,
      'Content-Type': type,
      // Percent-encoded for every name (recorded 2026-12-24, two runs).
      'x-ms-file-name': encodeURIComponent(file.name),
      'x-ms-file-type': type,
      'x-ms-form-session-id': value('_HiddenField_InstanceId'),
      'X-Requested-With': 'XMLHttpRequest',
    };
    // One file at a time: the first answer can start the visitor session that owns every file of the save.
    const begin = () =>
      send(
        'POST',
        `/_api/file/InitializeFileUpload/note?${new URLSearchParams({ ...common, regardingId: value('_HiddenField_RegardingId') })}`,
        { ...headers, 'x-ms-file-size': String(file.size) },
        null,
      );
    opening = opening.then(begin, begin);
    // No JSON answers the request to open the file: an empty 500, a network error or an HTML 403 were recorded.
    const started = await opening.catch((error) => {
      throw readable(error) ? error : { silent: true }; // NOSONAR: the failure, read by settle
    });
    const { AnnotationId, FileContinuationToken } = JSON.parse(started.responseText);
    unfinished += 1;
    holdSubmit();
    await send(
      'PUT',
      `/_api/file/UploadFileBlock/note?${new URLSearchParams({ chunkSize: String(file.size), fileSize: String(file.size), ...common, noteId: AnnotationId, offset: '0' })}`,
      { ...headers, 'x-ms-file-continuation-token': FileContinuationToken },
      file,
    ).catch((error) => {
      // Recorded for the block: an empty 500 and a network error.
      const silent = !error.status || (error.status === 500 && !error.responseText);
      throw silent ? { silent, noteId: AnnotationId } : error; // NOSONAR: the failure, read by settle
    });
    unfinished -= 1;
    holdSubmit();
    return AnnotationId;
  };
  const readable = (request) => {
    try {
      JSON.parse(request.responseText);
      return true;
    } catch {
      return false;
    }
  };
  // Settled once every chosen file has its answer, for page scripts and tests. A form post does not wait for it: Submit
  // before an answer saves without the file, or with an empty note when only the answer is late (recorded 2026-12-24,
  // two runs).
  globalThis.__ppAttachUploads = Promise.resolve();
  // Files whose upload has no answer yet. A save that leaves them out says so in the console, for the developer only:
  // the page, the post and the saved data stay as on the hosted site.
  let unanswered = 0;
  const postBack = globalThis.__doPostBack;
  if (typeof postBack === 'function' && !postBack.__ppAttachReport) {
    const reporting = function (...args) {
      if (unanswered && /(?:^|\$)(?:InsertButton|UpdateButton|NextButton)$/.test(String(args[0])))
        console.warn(
          `FORM_ATTACHMENT_UPLOAD_PENDING: Submit was pressed before the upload of ${unanswered} file(s) had an answer; the form is saved without them, as on the hosted site.`,
        );
      return postBack.apply(this, args);
    };
    reporting.__ppAttachReport = true;
    globalThis.__doPostBack = reporting;
  }
  globalThis.selectAttachment = function () {
    byId('AttachFile')?.click();
    byId('UploadButton')?.blur();
  };
  // Set when the server answers that the record takes no more files.
  let limitReached = false;
  const updateButton = () => {
    const button = byId('UploadButton');
    if (button) button.disabled = limitReached || retainedCount + chosen.length >= maxFiles();
  };
  const listFile = (file, info) => {
    const item = document.createElement('div');
    item.className = 'custom-button';
    const name = document.createElement('div');
    name.className = 'filename';
    name.tabIndex = 0;
    name.title = `${file.name} (${sizeText(file.size)})`;
    name.textContent = name.title;
    item.append(name);
    info.append(item);
    return item;
  };
  const limitOf = () => Number(value('_HiddenField_MaxFileSizeInKB'));
  // The accepted types as the hint of the control names them.
  const acceptedKinds = () =>
    [
      value('_HiddenField_SupportedMimeType')
        .replace(/\/\*$/, '')
        .replace(/^[^/]+\//, ''),
      value('_HiddenField_SupportedFileType'),
    ]
      .filter(Boolean)
      .join(', ') || '*';
  // A size and a type refusal open a dialog, where the form's own message replaces the text; both can be open. One text
  // names every file of the selection with that refusal (recorded 2026-12-24, two runs).
  const DIALOGS = {
    size: {
      modal: 'ModalToShowErrorForFileSize',
      body: 'file-size',
      own: 'data-file-size-error-message',
      text: (names) =>
        `${names} could not be uploaded as it's over the allowed size limit. Reduce each file to up to ${sizeText(limitOf())} and try again.`,
    },
    type: {
      modal: 'ModalToShowErrorForFileType',
      body: 'file-type',
      own: 'data-file-type-error-message',
      text: (names) => `${names} are not supported. You can upload ${acceptedKinds()}  files.`,
    },
    // The server's answer that the record takes no more files. The text names no file and has no full stop, and the Upload
    // button stays disabled (recorded 2026-12-24, two runs, on a record without files).
    limit: {
      modal: 'ModalToShowErrorForFileLimit',
      body: 'file-limit',
      text: () => `None of the files could be uploaded. You can upload a maximum of ${maxFiles()}`,
    },
  };
  // An invalid name (AU0009) shows the text of an empty file (recorded 2026-12-24, two runs).
  const REFUSALS = { AU0009: 'empty', AU00010: 'empty', AU00029: 'type', AU00038: 'size', AU00039: 'limit' };
  const refusalsOf = (failure) => {
    if (Array.isArray(failure)) return failure;
    try {
      return [REFUSALS[JSON.parse(failure.responseText).ErrorCode] ?? 'other'];
    } catch {
      return ['other'];
    }
  };
  // The red line names the files in the order of the answers. The second text was recorded for one refused block (AU00036),
  // one failed note (AU00016) and one missing permission (AU0005, whose own message is not shown). Not recorded: other
  // failures, which show it too, several files of it, and both texts.
  const LINES = {
    empty: (names) => `${names} could not be uploaded because it has null size.`,
    other: (names) => `${names} could not be uploaded because it doesn’t match the file storage configuration.`,
  };
  const namesOf = (failures, refusal) =>
    failures
      .filter(({ refusals }) => refusals.includes(refusal))
      .map(({ name }) => name)
      .join(' , ');
  const showFailures = (failures) => {
    for (const [refusal, dialog] of Object.entries(DIALOGS)) {
      const names = namesOf(failures, refusal);
      if (!names) continue;
      const body = byId(dialog.body);
      const own = dialog.own && byId('AttachFile')?.getAttribute?.(dialog.own)?.trim();
      if (body) body.textContent = own || dialog.text(names);
      const modal = byId(dialog.modal);
      if (modal) modal.style.display = 'block';
    }
    const lines = Object.entries(LINES)
      .map(([refusal, text]) => [namesOf(failures, refusal), text])
      .filter(([names]) => names)
      .map(([names, text]) => text(names));
    const error = lines.length ? document.querySelector('.errordiv.generic') : null;
    if (!error) return;
    const text = error.querySelector?.('.retrySpanforgeneric');
    if (text) text.textContent = lines.join(' ');
    error.style.display = '';
  };
  // Whether the form accepts the file's type or extension. The page asks this also without "Restrict files to accept", which
  // only the server heeds (recorded 2026-12-24, two runs).
  const accepts = ({ name, type }) => {
    const entries = value('_HiddenField_SupportedType')
      .split(',')
      .map((entry) => entry.trim().toLowerCase())
      .filter(Boolean);
    const matches = (entry) => {
      if (entry === '*/*') return true;
      if (entry.startsWith('.')) return name.toLowerCase().endsWith(entry);
      return entry.endsWith('/*') ? type.toLowerCase().startsWith(entry.slice(0, -1)) : type.toLowerCase() === entry;
    };
    return !entries.length || entries.some(matches);
  };
  // The rendered limit is in bytes, whatever its name says; 0 is no limit. A file that breaks both limits opens both
  // dialogs (recorded 2026-12-24, two runs).
  const checkedUpload = async (file) => {
    const limit = limitOf();
    const refusals = [];
    if (limit > 0 && file.size > limit) refusals.push('size');
    if (!accepts(file)) refusals.push('type');
    if (refusals.length) throw refusals; // NOSONAR: the refusals, read by refusalsOf
    unanswered += 1;
    return upload(file).finally(() => {
      unanswered -= 1;
    });
  };
  // The cancel icon of a file whose request failed silently. A file that the server has opened is deleted first, which
  // frees Submit; one that was never opened only leaves the list.
  const offerCancel = (file, item, noteId) => {
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'cancelIconDiv btn btn-default btn-without-border';
    cancel.setAttribute('aria-label', `Cancel ${file.name}`);
    cancel.textContent = '×';
    cancel.addEventListener('click', async () => {
      cancel.disabled = true;
      if (noteId) {
        try {
          await send('DELETE', `/_api/file/delete/note?noteId=${encodeURIComponent(noteId)}`, {
            __RequestVerificationToken: await token(),
            'X-Requested-With': 'XMLHttpRequest',
          });
        } catch {
          // Not recorded: a delete that fails. The file stays and can be cancelled again.
          cancel.disabled = false;
          return;
        }
        unfinished -= 1;
        holdSubmit();
      }
      chosen.splice(chosen.indexOf(file), 1);
      item.remove();
      updateButton();
    });
    item.append(cancel);
  };
  // Uploads the files of a selection; a refusal shows with its answer, so the red line grows. A silent failure gets its
  // cancel icon at once, without waiting for the other files.
  const uploadAll = (files, items, place) => {
    const failures = [];
    return Promise.allSettled(
      files.map(async (file, index) => {
        try {
          uploaded[place + index] = await checkedUpload(file);
          writeIds();
        } catch (error) {
          if (error.silent) {
            offerCancel(file, items[index], error.noteId);
            throw error;
          }
          const refusals = refusalsOf(error);
          if (refusals.includes('limit')) limitReached = true;
          failures.push({ name: file.name, refusals });
          showFailures(failures);
          throw error;
        }
      }),
    );
  };
  // Each file of a selection succeeds or fails for itself: a stored one is in the postback, a refused one leaves the list
  // and gives its place back.
  const settle = (files, items, results) => {
    let failed = false;
    for (const [index, result] of results.entries()) {
      if (result.status === 'fulfilled') continue;
      // A silently failed file stays listed with its cancel icon.
      if (result.reason?.silent) continue;
      failed = true;
      chosen.splice(chosen.indexOf(files[index]), 1);
      items[index].remove?.();
    }
    if (failed) updateButton();
  };
  globalThis.chooseAttachment = function () {
    restore();
    const input = byId('AttachFile');
    const info = byId('newdivforfileinfo');
    if (!input || !info) return;
    const max = maxFiles();
    // A selection is taken only as a whole: more files than the remaining count upload none (hosted session F2, attach
    // runs b/e, i/j and k/l, max2-admin:two-files: "None of the files could be uploaded. You can upload a maximum of N
    // files." and no upload request).
    const offered = [...(input.files ?? [])];
    if (retainedCount + chosen.length + offered.length > max) {
      const body = byId('file-limit');
      if (body) body.textContent = `None of the files could be uploaded. You can upload a maximum of ${max} files.`;
      const modal = byId('ModalToShowErrorForFileLimit');
      if (modal) modal.style.display = 'block';
      input.value = '';
      return;
    }
    const items = offered.map((file) => listFile(file, info));
    chosen.push(...offered);
    // The file input is emptied at once, so the postback carries the ids only and the same file can be chosen again. The
    // required validator reads the annotation ids the uploads return.
    input.value = '';
    updateButton();
    const place = uploaded.length;
    uploaded.push(...offered.map(() => ''));
    globalThis.__ppAttachUploads = Promise.all([globalThis.__ppAttachUploads, uploadAll(offered, items, place)]).then(
      ([, results]) => settle(offered, items, results),
    );
  };
  // Platform scripts can load before the form's controls exist.
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', restore, { once: true });
  else restore();
  const hide = (selector) => {
    const node = document.querySelector(selector);
    if (node) node.style.display = 'none';
  };
  globalThis.genericcloseAlert = () => hide('.errordiv.generic');
  globalThis.deletecloseAlert = () => hide('.errordiv.deletefail');
  globalThis.closeModalForFileSize = () => hide('#ModalToShowErrorForFileSize');
  globalThis.closeModalForFileLimit = () => hide('#ModalToShowErrorForFileLimit');
  globalThis.closeModalForFileType = () => hide('#ModalToShowErrorForFileType');
})();
