/*
 * Local equivalent of the platform's /xrm-adx/js/fileuploadcontrol.js (the attach-file control
 * of basic and multistep forms): the Upload button opens the file chooser and the chosen files
 * are listed in the control's file-info area. Each chosen file goes through the platform's file
 * API at once: POST /_api/file/InitializeFileUpload/note
 * (the token, the file's name, size and type, the control's instance id as form session) answers an
 * annotation id and a continuation token, then PUT /_api/file/UploadFileBlock/note sends the
 * bytes. The postback carries the ids in AttachFile_HiddenField_AnnotationIds (a JSON array) and
 * an empty file input; the form service saves the staged files as annotations.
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
  const uploaded = [];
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
  // A header value must be a ByteString, so a name outside printable ASCII is sent percent-encoded
  // (UTF-8) and marked; the server decodes a name only when the marker is present.
  const PRINTABLE_ASCII = /^[\x20-\x7e]*$/;
  const fileNameHeaders = (name) =>
    PRINTABLE_ASCII.test(name)
      ? { 'x-ms-file-name': name }
      : { 'x-ms-file-name': encodeURIComponent(name), 'x-ms-file-name-encoding': 'uri-component' };
  let opening = Promise.resolve();
  const upload = async (file) => {
    const verification = await token();
    const common = { formId: value('_HiddenField_FormID'), formType: value('_HiddenField_FormType') };
    const headers = {
      __RequestVerificationToken: verification,
      'Content-Type': file.type || 'application/octet-stream',
      ...fileNameHeaders(file.name),
      'x-ms-file-type': file.type,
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
    const started = await opening;
    const { AnnotationId, FileContinuationToken } = JSON.parse(started.responseText);
    try {
      await send(
        'PUT',
        `/_api/file/UploadFileBlock/note?${new URLSearchParams({ chunkSize: String(file.size), fileSize: String(file.size), ...common, noteId: AnnotationId, offset: '0' })}`,
        { ...headers, 'x-ms-file-continuation-token': FileContinuationToken },
        file,
      );
    } catch (error) {
      // The note of a file whose bytes did not arrive is not left behind; the upload's own failure is what is reported.
      await send(
        'DELETE',
        `/_api/file/delete/note?${new URLSearchParams({ noteId: AnnotationId })}`,
        { __RequestVerificationToken: verification, 'X-Requested-With': 'XMLHttpRequest' },
        null,
      ).catch(() => {});
      throw error;
    }
    return AnnotationId;
  };
  // Pending uploads; a postback started meanwhile waits for them (window.__ppAttachUploads).
  let pending = 0,
    failedSelections = 0;
  globalThis.__ppAttachUploads = Promise.resolve();
  for (const name of ['WebForm_DoPostBackWithOptions', '__doPostBack']) {
    const original = window[name];
    if (typeof original !== 'function' || original.__ppAttachWait) continue;
    /* NOSONAR: captures variables of the enclosing function */ const wrapped = function (...args) {
      if (!pending) return original.apply(this, args);
      const failedBefore = failedSelections;
      globalThis.__ppAttachUploads.finally(() => {
        // Another selection can start while this one is waited for, so the wait is checked again.
        if (failedSelections === failedBefore) return wrapped.apply(this, args);
        // A file that failed meanwhile is not left out silently: the visitor reads the message and submits again.
        globalThis.__ppRestoreButtons?.();
      });
    };
    wrapped.__ppAttachWait = true;
    window[name] = wrapped;
  }
  globalThis.selectAttachment = function () {
    byId('AttachFile')?.click();
    byId('UploadButton')?.blur();
  };
  const updateButton = () => {
    const button = byId('UploadButton');
    if (button) button.disabled = retainedCount + chosen.length >= maxFiles();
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
  // The dialogs of a file over the form's size or outside its accepted types; any other failure shows the control's own
  // error line. The form's error message of the setting comes first.
  const REFUSALS = {
    FormAttachmentTooLarge: ['ModalToShowErrorForFileSize', 'file-size', 'data-file-size-error-message'],
    FormAttachmentType: ['ModalToShowErrorForFileType', 'file-type', 'data-file-type-error-message'],
  };
  const refusalOf = (failure) => {
    if (failure?.code) return failure;
    try {
      const answer = JSON.parse(failure.responseText);
      return { code: answer.ErrorCode, message: answer.ErrorMessage };
    } catch {
      return {};
    }
  };
  const showFailures = (failures) => {
    const refusals = failures.map(refusalOf);
    for (const [code, [modalId, bodyId, attribute]] of Object.entries(REFUSALS)) {
      const messages = refusals.filter((refusal) => refusal.code === code).map((refusal) => refusal.message);
      if (!messages.length) continue;
      const body = byId(bodyId);
      if (body) body.textContent = byId('AttachFile')?.getAttribute?.(attribute)?.trim() || messages.join(' ');
      const modal = byId(modalId);
      if (modal) modal.style.display = 'block';
    }
    if (refusals.every((refusal) => Object.hasOwn(REFUSALS, refusal.code))) return;
    const error = document.querySelector('.errordiv.generic');
    if (!error) return;
    const text = error.querySelector?.('.retrySpanforgeneric');
    if (text) text.textContent = 'One or More files could not be uploaded. Retry uploading the files.';
    error.style.display = '';
  };
  // The rendered limit is in bytes, whatever its name says; 0 is no limit. The accepted types are checked by the server,
  // which knows whether the form restricts them.
  const checkedUpload = async (file) => {
    const limit = Number(value('_HiddenField_MaxFileSizeInKB'));
    if (limit > 0 && file.size > limit)
      throw Object.assign(new Error(`${file.name} exceeds the maximum file size.`), { code: 'FormAttachmentTooLarge' });
    return upload(file);
  };
  // Each file of a selection succeeds or fails for itself: a stored one is in the postback, a failed one leaves the list
  // and gives its place back.
  const settle = (files, items, results) => {
    const failures = [];
    for (const [index, result] of results.entries()) {
      if (result.status === 'fulfilled') {
        uploaded.push(result.value);
        continue;
      }
      failures.push(result.reason);
      chosen.splice(chosen.indexOf(files[index]), 1);
      items[index].remove?.();
    }
    const ids = byId('AttachFile_HiddenField_AnnotationIds');
    if (ids) ids.value = uploaded.length ? JSON.stringify(uploaded) : '';
    if (failures.length) {
      failedSelections += 1;
      updateButton();
      showFailures(failures);
    }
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
    pending += 1;
    globalThis.__ppAttachUploads = Promise.all([
      globalThis.__ppAttachUploads,
      Promise.allSettled(offered.map(checkedUpload)),
    ])
      .then(([, results]) => settle(offered, items, results))
      .finally(() => {
        pending -= 1;
      });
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
